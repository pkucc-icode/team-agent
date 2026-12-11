from contextlib import asynccontextmanager
import json
import os
from pathlib import Path
import re
from uuid import uuid4

from fastapi import APIRouter, FastAPI, HTTPException, Request
from fastapi.responses import JSONResponse
from fastapi.exceptions import RequestValidationError
from starlette.exceptions import HTTPException as StarletteHTTPException
import httpx

from .agents_domain import router as agents
from .automation.routes import router as automation
from .automation.runner import maintain_automation
from .browser_extension.jobs import router as browser_jobs
from .browser_extension.releases import router as browser_releases
from .chat import router as chat, shutdown_chat_tasks
from .chat_queue import maintain_chat_queue
from .collaboration import router as collaboration
from .collaboration_worker import maintain_collaboration
from .data_extension.releases import router as data_releases
from .db import Database
from .documents import router as document_routes
from .expert_teams import Team as _ExpertTeam, router as expert_teams  # Register its table before create_all.
from .identity import router as identity
from .identity.directory import router as user_directory
from .identity.roles import router as role_directory
from .evolution.routes import router as evolution
from .evolution.worker import maintain_learning
from .integrations import router as integrations
from .knowledge import agent_router as agent_knowledge, router as knowledge
from .knowledge.bm25 import maintain_index
from .overview import router as overview
from .providers import KnowledgeProvider, ModelProvider
from .personal_files.routes import router as personal_files
from .platform_domain import router as platform
from .skills_domain import router as skills
from .settings import Settings
from .sharing import router as approvals
from .storage import ObjectStore
from .uploads import router as uploads, sweep_expired_uploads

MODULES = json.loads(Path(__file__).with_name("catalog.json").read_text(encoding="utf-8"))
BY_ID = {item["id"]: item for item in MODULES}
core = APIRouter()


@core.get("/health")
def health():
    return {"status": "ok", "version": "0.1.0"}


@core.get("/modules")
def modules(request: Request):
    stored = request.app.state.db.list_modules()
    return stored if stored else MODULES


@core.get("/modules/{module_id}")
def module(module_id: str):
    if module_id not in BY_ID:
        raise HTTPException(404, "模块不存在")
    return BY_ID[module_id]


@core.get("/connectors/local")
def connectors():
    return {"enabled": False, "providers": ["browser-extension", "data-extension"], "capabilities": []}


@core.get("/integrations/status")
def integrations_status(request: Request):
    config = request.app.state.config
    return {"model_configured": bool(config.model_url), "knowledge_configured": request.app.state.db.available}


@core.get("/storage/status")
def storage_status(request: Request):
    return {
        "database": request.app.state.db.available,
        "object_store": request.app.state.store.available,
    }


def create_app(config=None, transport=None):
    config = config or Settings.from_env()

    @asynccontextmanager
    async def lifespan(app):
        async with httpx.AsyncClient(timeout=httpx.Timeout(30, connect=5), transport=transport,
                                     follow_redirects=False, trust_env=False) as client:
            app.state.model = ModelProvider(client, config.model_url, config.model_key)
            app.state.kb = KnowledgeProvider(client, config.kb_url, config.kb_key)
            app.state.skills_client = client
            app.state.db = Database(config.database_url)
            app.state.db.connect(
                initial_admin_tenant=config.tenant,
                initial_admin_username=config.initial_admin_username,
                initial_admin_password=config.initial_admin_password,
            )
            app.state.db.seed_modules(MODULES)
            app.state.store = ObjectStore(config.s3_endpoint, config.s3_access_key,
                                          config.s3_secret_key, config.s3_bucket, config.s3_secure)
            app.state.store.connect()
            if os.getenv("CHAT_PROCESS_ROLE") == "worker":
                async with maintain_chat_queue(app), maintain_collaboration(app):
                    yield
                return
            async with (maintain_chat_queue(app), sweep_expired_uploads(app.state.db, app.state.store),
                        maintain_index(app.state.db, app.state.store), maintain_automation(app), maintain_collaboration(app), maintain_learning(app)):
                try:
                    yield
                finally:
                    await shutdown_chat_tasks(app)

    app = FastAPI(title="智能体工作台 API", version="0.1.0", lifespan=lifespan,
                  docs_url=None, redoc_url=None, openapi_url="/api/v1/openapi.json")
    app.state.config = config
    app.state.db = Database(config.database_url)
    app.state.store = ObjectStore(config.s3_endpoint, config.s3_access_key,
                                  config.s3_secret_key, config.s3_bucket, config.s3_secure)

    @app.middleware("http")
    async def request_context(request, call_next):
        incoming = request.headers.get("x-request-id", "")
        request.state.request_id = incoming if re.fullmatch(r"[A-Za-z0-9_.-]{1,80}", incoming) else uuid4().hex
        response = await call_next(request)
        response.headers["X-Request-Id"] = request.state.request_id
        if request.url.path.startswith("/api/v1/"):
            response.headers.setdefault("Cache-Control", "no-store")
        return response

    @app.exception_handler(StarletteHTTPException)
    async def http_error(request, exc):
        return JSONResponse({"detail": exc.detail, "request_id": request.state.request_id},
                            status_code=exc.status_code, headers=exc.headers)

    @app.exception_handler(RequestValidationError)
    async def invalid(request, exc):
        return JSONResponse({"detail": "请求参数无效", "request_id": request.state.request_id}, status_code=422)

    for router in (core, integrations, identity, user_directory, role_directory, document_routes, uploads, agents, expert_teams, skills, knowledge, platform, chat, approvals, browser_releases, browser_jobs, data_releases, automation, collaboration, personal_files, evolution, overview):
        app.include_router(router, prefix="/api/v1")
    app.include_router(agent_knowledge, prefix="/api/v1")
    return app


app = create_app()
