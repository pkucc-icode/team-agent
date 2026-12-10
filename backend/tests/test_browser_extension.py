from io import BytesIO
import json
from tempfile import TemporaryFile
from zipfile import ZipFile

from fastapi import HTTPException
import pytest

from app.browser_extension.releases import bundled_archive, inspect_archive


def test_builtin_extension_is_a_chrome_109_package():
    with ZipFile(BytesIO(bundled_archive())) as package:
        manifest = json.loads(package.read("manifest.json"))
        assert manifest["manifest_version"] == 3
        assert manifest["version"] == "1.0.6"
        assert manifest["host_permissions"] == ["http://*/*", "https://*/*"]
        assert "optional_host_permissions" not in manifest
        assert b"permissions.request" not in package.read("popup.js")
        assert manifest["minimum_chrome_version"] == "109"
        assert "alarms" in manifest["permissions"]
        assert manifest["background"]["service_worker"] in package.namelist()


def test_data_extension_package_and_query_are_scoped_to_current_tenant(tmp_path):
    from fastapi.testclient import TestClient

    from app.browser_extension.data import DataConnector, router
    from test_platform_providers import make_client

    app, _, engine = make_client(tmp_path)
    app.include_router(router, prefix="/api/v1")
    connector = DataConnector(id="assets", name="Assets", description="Search assets",
                              tool="search", parameters=("keyword",), revision="a" * 64)
    base = "/api/v1/connectors/browser-data"
    query = {"tool": connector.tool_name, "revision": connector.revision, "arguments": {"keyword": "nginx"}}
    outsider = {"x-test-user": "outsider"}
    try:
        with TestClient(app) as api:
            download = base + "/download?origin=http://192.168.31.14:5173"
            host = {"host": "192.168.31.14:5173"}
            assert api.get(download).status_code == 422
            response = api.get(download, headers=host)
            assert response.status_code == 200, response.text
            with ZipFile(BytesIO(response.content)) as archive:
                manifest = json.loads(archive.read("manifest.json"))
                assert manifest["minimum_chrome_version"] == "109"
                assert manifest["optional_host_permissions"] == ["http://*/*", "https://*/*"]
                assert "host_permissions" not in manifest
                assert "storage" in manifest["permissions"]
                assert "scripting" not in manifest["permissions"]
                assert manifest["action"]["default_popup"] == "popup.html"
                assert manifest["options_page"] == "options.html"
                assert {"popup.html", "popup.js", "options.html", "options.js", "settings.css"} <= set(archive.namelist())
                assert b'href="settings.css"' in archive.read("popup.html")
                assert b'href="settings.css"' in archive.read("options.html")
                assert manifest["action"]["default_icon"] == {"16": "data-16.png", "32": "data-32.png"}
                for icon in manifest["icons"].values():
                    assert archive.read(icon).startswith(b"\x89PNG\r\n\x1a\n")
                assert json.loads(archive.read("policy.json")) == {"workbench": "http://192.168.31.14:5173"}

            assert api.get(base).json()["items"] == []
            scope = api.get(base).json()["scope"]
            publication = {**connector.model_dump(mode="json"), "scope": scope}
            assert api.post(base + "/publish", json=publication, headers=outsider).status_code == 403
            assert api.post(base + "/publish", json={**publication, "url": "https://assets.test/api"}).status_code == 422
            assert api.post(base + "/publish", json=publication).status_code == 200
            assert api.get(base, headers=outsider).json()["items"] == []
            assert api.get(base, headers={"x-test-user": "peer"}).json()["items"] == []
            assert api.post(base + "/resolve", json=query, headers=outsider).status_code == 404
            assert api.post(base + "/resolve", json={**query, "arguments": {"url": "https://other.test"}}).status_code == 422
            assert api.post(base + "/resolve", json={**query, "revision": "0" * 64}).status_code == 404
            command = api.post(base + "/resolve", json=query)
            assert command.status_code == 200, command.text
            assert command.json() == {
                **query, "action": "data-query", "connector": "local.browser-data.assets", "scope": scope,
            }
            assert api.delete(base + "/assets", headers=outsider).status_code == 204
            assert api.post(base + "/resolve", json=query).status_code == 200
            updated = {**publication, "revision": "b" * 64, "expected_revision": connector.revision}
            assert api.post(base + "/publish", json={**updated, "expected_revision": "c" * 64}).status_code == 409
            assert api.post(base + "/publish", json=updated).status_code == 200
            assert api.post(base + "/resolve", json=query).status_code == 404
            assert api.post(base + "/resolve", json={**query, "revision": updated["revision"]}).status_code == 200
            assert api.delete(base + "/assets").status_code == 204
            assert api.post(base + "/resolve", json=query).status_code == 404
    finally:
        engine.dispose()


def test_upload_requires_manifest_and_rejects_path_traversal():
    with TemporaryFile() as target:
        with ZipFile(target, "w") as package:
            package.writestr("manifest.json", json.dumps({"manifest_version": 3, "version": "1.0.1"}))
            package.writestr("../unsafe.js", "ignored")
        target.seek(0)
        with pytest.raises(HTTPException) as error:
            inspect_archive(target)
        assert error.value.status_code == 422


def test_new_versions_are_assigned_by_tenant_and_require_permission(tmp_path):
    from datetime import datetime, timedelta, timezone
    from types import SimpleNamespace
    from uuid import uuid4

    from fastapi.testclient import TestClient
    from app.browser_extension.releases import BrowserRelease, router
    from app.identity import get_principal
    from app.identity.models import Tenant
    from app.uploads.service import Upload
    from test_platform_providers import make_client

    app, _, engine = make_client(tmp_path)
    app.include_router(router, prefix="/api/v1")
    BrowserRelease.__table__.create(engine)
    Upload.__table__.create(engine)

    def package(version):
        file = BytesIO()
        with ZipFile(file, "w") as archive:
            archive.writestr("manifest.json", json.dumps({"manifest_version": 3, "version": version}))
        return file.getvalue()

    data = {"fixture/1": package("1.0.7"), "fixture/2": package("1.0.0")}

    class Body(BytesIO):
        def stream(self, size):
            while chunk := self.read(size):
                yield chunk

        def release_conn(self):
            pass

    def put_object(bucket, key, file, size, **options):
        data[key] = file.read()
        assert len(data[key]) == size

    app.state.store = SimpleNamespace(available=True, bucket="test", _client=SimpleNamespace(
        get_object=lambda bucket, key: Body(data[key]), put_object=put_object,
        remove_object=lambda bucket, key: data.pop(key, None),
    ))
    base_principal = app.dependency_overrides[get_principal]

    from dataclasses import replace
    from fastapi import Request

    def authorized(request: Request):
        actor = base_principal(request)
        return replace(actor, permissions=actor.permissions | {"connectors.browser.publish", "uploads.write"}) if actor.user_id == "owner" else actor

    app.dependency_overrides[get_principal] = authorized
    upload_ids = [uuid4(), uuid4()]
    with app.state.db.session() as db:
        db.add(Tenant(id="tenant-a", name="A"))
        db.flush()
        db.add(BrowserRelease(tenant_id="tenant-a", patch=5, upload_id=uuid4(), object_key="old-release",
                              size=1, description="", published_at=datetime.now(timezone.utc)))
        for upload_id, key in zip(upload_ids, data):
            db.add(Upload(id=upload_id, tenant_id="tenant-a", user_id="owner", request_id=uuid4(),
                          name="browser.zip", size=len(data[key]), status="completed", content_type="application/zip",
                          object_key=key, expires_at=datetime.now(timezone.utc) + timedelta(hours=1)))
        db.commit()
    path = "/api/v1/connectors/browser-extension"
    try:
        with TestClient(app) as api:
            assert api.get(path).json()["version"] == "1.0.6"
            assert api.get(path).json()["next_version"] == "1.0.7"
            assert api.get(path, headers={"x-test-user": "reader"}).json()["can_publish"] is False
            first = {"upload_id": str(upload_ids[0]), "version": "1.0.7", "description": "第一版更新"}
            assert api.post(path + "/releases", json=first, headers={"x-test-user": "reader"}).status_code == 403
            response = api.post(path + "/releases", json=first)
            assert response.status_code == 201, response.text
            assert response.json()["next_version"] == "1.0.8"
            assert api.post(path + "/releases", json=first).json()["version"] == "1.0.7"
            second = {"upload_id": str(upload_ids[1]), "version": "1.0.7"}
            assert api.post(path + "/releases", json=second).status_code == 409
            assert api.post(path + "/releases", json={**second, "version": "1.0.8"}).json()["version"] == "1.0.8"
            with ZipFile(BytesIO(api.get(path + "/download").content)) as archive:
                assert json.loads(archive.read("manifest.json"))["version"] == "1.0.8"
            with ZipFile(BytesIO(data["fixture/2"])) as uploaded:
                assert json.loads(uploaded.read("manifest.json"))["version"] == "1.0.0"
            assert api.get(path, headers={"x-test-user": "outsider"}).json()["version"] == "1.0.6"
    finally:
        engine.dispose()


def test_browser_jobs_can_only_be_claimed_once_by_the_owning_client(tmp_path):
    from datetime import timedelta
    from uuid import uuid4

    from fastapi.testclient import TestClient
    from app.browser_extension.jobs import BrowserJob, now, router
    from app.automation.tasks import AutomationRun, AutomationTask
    from app.chat import ChatSession, ChatTurn
    from test_platform_providers import make_client

    app, _, engine = make_client(tmp_path)
    app.include_router(router, prefix="/api/v1")
    for table in (AutomationTask.__table__, AutomationRun.__table__, ChatSession.__table__, ChatTurn.__table__, BrowserJob.__table__):
        table.create(engine)
    endpoint = "/api/v1/connectors/browser-extension/jobs"
    client = str(uuid4())
    turn_id = uuid4().hex
    scope = {"turn_ids": [turn_id]}
    try:
        with TestClient(app) as api:
            payload = api.post("/api/v1/agents", json={
                "name": "Web", "status": "published", "capabilities": {"tools": ["browser.control"]},
            }).json()
            with app.state.db.session() as db:
                db.add(ChatSession(id="conversation", tenant_id="tenant-a", owner_id="owner",
                                   agent_id=payload["id"], agent_name="Web"))
                db.add(ChatTurn(id=turn_id, conversation_id="conversation", request_id=str(uuid4()),
                                text="test", model="default", max_steps=8, skills=[], attachments=[]))
                db.add(BrowserJob(id="job", tenant_id="tenant-a", user_id="owner", session_id="conversation",
                                  turn_id=turn_id, client_id=client, status="queued", expires_at=now() + timedelta(seconds=25),
                                  command={"action": "list"}))
                db.commit()
            assert api.post(endpoint + "/claim", json={"client_id": str(uuid4())}).status_code == 204
            assert api.post(endpoint + "/claim", json={"client_id": client}, headers={"x-test-user": "reader"}).status_code == 204
            grouped = {"client_id": str(uuid4()), "other_client_ids": [client]}
            assert api.post(endpoint + "/claim", json={**grouped, "scope": ["tenant-a", "reader"]}).status_code == 403
            grouped["scope"] = ["tenant-a", "owner"]
            assert api.post(endpoint + "/claim", json={**grouped, "scope": ["tenant-a", "reader"]},
                            headers={"x-test-user": "reader"}).status_code == 204
            job = api.post(endpoint + "/claim", json=grouped).json()
            assert job["id"] == "job"
            assert job["client_id"] == client
            assert job["turn_id"] == turn_id
            activity = endpoint + "/active-turns"
            assert api.post(activity, json=scope).json() == [turn_id]
            assert api.post(activity, json=scope, headers={"x-test-user": "reader"}).json() == []
            with app.state.db.session() as db:
                db.get(ChatTurn, turn_id).stop_requested = True
                db.commit()
            assert api.post(activity, json=scope).json() == []
            assert api.post(endpoint + "/claim", json={"client_id": client}).status_code == 204
            result = {"client_id": client, "result": {"tabs": []}}
            assert api.post(endpoint + "/job/finish", json=result, headers={"x-test-user": "reader"}).status_code == 404
            assert api.post(endpoint + "/job/finish", json=result).status_code == 204
            assert api.post(endpoint + "/job/finish", json=result).status_code == 404
    finally:
        engine.dispose()


def test_open_browser_action_accepts_http_addresses_without_credentials():
    from pydantic import ValidationError
    from app.browser_extension.jobs import BrowserAction

    address = "http://192.168.200.181:5173/"
    assert BrowserAction(action="open", url=address).model_dump(mode="json", exclude_none=True) == {
        "action": "open", "url": address,
    }
    for command in (
        {"action": "open"},
        {"action": "open", "url": "file:///tmp/test"},
        {"action": "open", "url": "https://user:password@example.test/"},
        {"action": "open", "url": address, "tab_id": 1},
        {"action": "list", "url": address},
    ):
        with pytest.raises(ValidationError):
            BrowserAction.model_validate(command)


def test_browser_tool_round_trip_through_running_chat(tmp_path, monkeypatch):
    from concurrent.futures import ThreadPoolExecutor
    from time import monotonic, sleep
    from types import SimpleNamespace
    from uuid import uuid4

    import httpx
    from fastapi.testclient import TestClient
    from app.browser_extension import jobs
    from app.automation.tasks import AutomationRun, AutomationTask
    from app.chat import ChatSession, ChatTurn, router as chat_router
    from app.identity import Principal
    from test_platform_providers import make_client

    app, _, engine = make_client(tmp_path)
    for table in (AutomationTask.__table__, AutomationRun.__table__, ChatSession.__table__, ChatTurn.__table__, jobs.BrowserJob.__table__):
        table.create(engine)
    app.include_router(chat_router, prefix="/api/v1")
    app.include_router(jobs.router, prefix="/api/v1")
    app.state.store = SimpleNamespace()
    principal = Principal(tenant_id="tenant-a", user_id="owner", permissions=frozenset({"agents.read"}),
                          role="owner", display_name="owner", session_id="fixture")
    monkeypatch.setattr(jobs, "principal_for_digest", lambda session, digest: principal)

    commands = [{"action": "open", "url": "http://192.168.200.181:5173/?test=private"},
                {"action": "list"}]

    def model(request):
        payload = json.loads(request.content)
        if payload["messages"][-1]["role"] == "tool":
            tabs = json.loads(payload["messages"][-1]["content"])["tabs"]
            assert tabs[0]["title"] == "Approved"
            delta = {"content": "已读取授权网页列表"}
        else:
            assert any(tool["function"]["name"] == "browser_action" for tool in payload["tools"])
            delta = {"tool_calls": [
                {"index": index, "id": f"call_browser_{index}", "type": "function",
                 "function": {"name": "browser_action", "arguments": json.dumps(command)}}
                for index, command in enumerate(commands)
            ]}
        return httpx.Response(200, text="data: " + json.dumps({"choices": [{"delta": delta}]}) + "\n\ndata: [DONE]\n\n",
                              headers={"content-type": "text/event-stream"})

    app.state.platform_http = httpx.AsyncClient(transport=httpx.MockTransport(model))
    try:
        with TestClient(app, headers={"Authorization": "Bearer " + "x" * 43}) as api:
            provider = api.post("/api/v1/platform/providers", json={
                "provider": "compatible", "display_name": "Provider", "url": "https://models.example/v1",
                "models": [{"name": "chat", "display_name": "Chat", "kind": "llm", "enabled_by_default": True}],
            }).json()
            agent = api.post("/api/v1/agents", json={
                "name": "Web", "status": "published", "model": {"provider_id": provider["id"]},
                "capabilities": {"mcp": ["local.browser"]},
            }).json()
            session = api.post("/api/v1/conversations", json={"agent_id": agent["id"]}).json()["id"]
            client_id = str(uuid4())
            body = {"request_id": str(uuid4()), "text": "在浏览器打开 http://192.168.200.181:5173/?test=private", "browser_client_id": client_id}
            path = "/api/v1/connectors/browser-extension/jobs"
            with ThreadPoolExecutor(max_workers=1) as pool:
                turn = pool.submit(api.post, f"/api/v1/conversations/{session}/turns", json=body)
                for command in commands:
                    deadline = monotonic() + 4
                    while monotonic() < deadline:
                        response = api.post(path + "/claim", json={"client_id": client_id})
                        if response.status_code == 200:
                            break
                        assert response.status_code == 204, response.text
                        sleep(0.08)
                    else:
                        pytest.fail("未收到模型请求的浏览器任务")
                    job = response.json()
                    assert job["command"] == command
                    assert api.post(path + f"/{job['id']}/finish", json={
                        "client_id": client_id, "result": {"tabs": [{"id": 3, "title": "Approved", "origin": "https://example.com"}]},
                    }).status_code == 204
                events = [json.loads(line) for line in turn.result(5).iter_lines()]
                assert events[-1]["type"] == "done"
                assert api.post(path + "/active-turns", json={"turn_ids": [job["turn_id"]]}).json() == []
                assert any(event.get("text") == "已读取授权网页列表" for event in events)
                step = next(event["step"] for event in events if event["type"] == "trace"
                            and event["step"].get("input") == {"action": "list"} and event["step"]["status"] == "completed")
                assert any(event.get("step", {}).get("input") == {"action": "open", "tab_id": 3} for event in events)
                assert "test=private" not in json.dumps([event for event in events if event["type"] == "trace"])
                assert step["detail"] == "找到 1 个网页"
                assert step["duration_ms"] >= 0
                queued = [event["step"] for event in events if event["type"] == "trace"
                          and event["step"]["status"] == "pending"]
                assert len(queued) == 2 and {entry["batch"] for entry in queued} == {step["batch"]}
    finally:
        engine.dispose()


def test_scheduled_browser_runs_use_only_the_owning_workspace(tmp_path, monkeypatch):
    import asyncio
    from concurrent.futures import ThreadPoolExecutor
    from time import monotonic, sleep
    from uuid import uuid4

    import httpx
    from fastapi.testclient import TestClient
    from app.automation import runner
    from app.automation.tasks import AutomationRun, AutomationTask
    from app.browser_extension import jobs
    from app.chat import ChatSession, ChatTurn
    from app.identity.models import Role, Tenant, User
    from test_platform_providers import make_client

    app, _, engine = make_client(tmp_path)
    app.include_router(jobs.router, prefix="/api/v1")
    for table in (AutomationTask.__table__, AutomationRun.__table__, ChatSession.__table__,
                  ChatTurn.__table__, jobs.BrowserJob.__table__):
        table.create(engine)
    with app.state.db.session() as db, db.begin():
        db.add(Tenant(id="tenant-a", name="A"))
        db.add(Role(tenant_id="tenant-a", slug="owner", permissions=["agents.read", "agents.write"]))
        db.add(User(id="owner", tenant_id="tenant-a", username="owner", password_hash="unused",
                    display_name="Owner", role="owner"))

    def model(request):
        body = json.loads(request.content)
        spec = next(tool["function"] for tool in body["tools"] if tool["function"]["name"] == "browser_action")
        assert spec["parameters"]["properties"]["action"]["enum"] == ["open", "list", "read"]
        messages = body["messages"]
        if messages[-1]["role"] != "tool":
            action = {"action": "open", "url": "https://example.test/"}
        else:
            result = json.loads(messages[-1]["content"])
            if "page" in result:
                assert result["page"]["text"] == "网页正文"
                action = None
            else:
                action = {"action": "read", "tab_id": result["tabs"][0]["id"]}
        delta = {"content": "读到网页正文"} if action is None else {"tool_calls": [
            {"index": 0, "id": "browser-" + action["action"], "type": "function",
             "function": {"name": "browser_action", "arguments": json.dumps(action)}},
        ]}
        return httpx.Response(200, text="data: " + json.dumps({"choices": [{"delta": delta}]}) + "\n\ndata: [DONE]\n\n",
                              headers={"content-type": "text/event-stream"})

    app.state.platform_http = httpx.AsyncClient(transport=httpx.MockTransport(model))
    path = "/api/v1/connectors/browser-extension/jobs"
    owner, other_client = str(uuid4()), str(uuid4())
    from app.identity import Principal
    actor = Principal("tenant-a", "owner", frozenset({"agents.read", "agents.write"}), "owner", "Owner", "fixture")
    monkeypatch.setattr(jobs, "principal_for_digest", lambda db, digest: actor)
    try:
        with TestClient(app, headers={"Authorization": "Bearer " + "x" * 43}) as api:
            provider = api.post("/api/v1/platform/providers", json={
                "provider": "compatible", "display_name": "Models", "url": "https://models.example/v1",
                "models": [{"name": "model", "display_name": "Model", "kind": "llm", "enabled_by_default": True}],
            }).json()
            agent = api.post("/api/v1/agents", json={
                "name": "Automated Reader", "status": "published", "model": {"provider_id": provider["id"]},
                "capabilities": {"mcp": ["local.browser"]},
            }).json()
            with app.state.db.session() as db, db.begin():
                db.add(AutomationTask(
                    id=uuid4().hex, tenant_id="tenant-a", owner_id="owner", agent_id=agent["id"], agent_name="Reader",
                    name="Read", description="Read the specified webpage", skill_ids=[], timezone="Asia/Shanghai",
                    schedule={"kind": "interval", "every": 1, "unit": "hour"}, requested_at=jobs.now(),
                ))
            job = runner.claim_run(app.state.db)
            scope = {"turn_ids": [job.run_id]}
            tab = {"id": 7, "title": "Example", "origin": "https://example.test"}
            results = [
                {"tabs": [tab]},
                {"page": {**tab, "viewport": {"width": 100, "height": 100}, "text": "网页正文", "targets": []}},
            ]
            with ThreadPoolExecutor(max_workers=1) as pool:
                execution = pool.submit(asyncio.run, runner.execute_run(app.state, job))
                for action, result in zip(("open", "read"), results):
                    deadline = monotonic() + 5
                    while monotonic() < deadline:
                        assert api.post(path + "/claim", json={"client_id": owner}, headers={"x-test-user": "reader"}).status_code == 204
                        if action == "read":
                            assert api.post(path + "/claim", json={"client_id": other_client}).status_code == 204
                        response = api.post(path + "/claim?wait_seconds=1", json={"client_id": owner})
                        if response.status_code == 200:
                            break
                        assert response.status_code == 204, response.text
                        sleep(0.05)
                    else:
                        pytest.fail("scheduled browser command was not queued")
                    delivered = response.json()
                    assert delivered["command"]["action"] == action
                    assert delivered["turn_id"] == job.run_id
                    assert api.post(path + "/active-turns", json=scope).json() == [job.run_id]
                    assert api.post(path + "/active-turns", json=scope, headers={"x-test-user": "reader"}).json() == []
                    assert api.post(path + f"/{delivered['id']}/finish", json={"client_id": other_client, "result": result}).status_code == 404
                    assert api.post(path + f"/{delivered['id']}/finish", json={"client_id": owner, "result": result}).status_code == 204
                execution.result(5)
            with app.state.db.session() as db:
                run = db.get(AutomationRun, job.run_id)
                assert run.status == "completed" and run.output == "读到网页正文"
            assert api.post(path + "/active-turns", json=scope).json() == []
    finally:
        asyncio.run(app.state.platform_http.aclose())
        engine.dispose()
