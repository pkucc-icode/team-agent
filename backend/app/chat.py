"""Private conversations and single-writer streamed turns."""
import asyncio
from collections import deque
from contextlib import aclosing
from dataclasses import replace
from datetime import datetime, timedelta
import json
import logging
from pathlib import PurePath
from typing import Annotated
from urllib.parse import quote
from uuid import UUID, uuid4
from xml.sax.saxutils import escape, quoteattr

import anyio
from fastapi import APIRouter, HTTPException, Query, Request, Response
from fastapi.encoders import jsonable_encoder
from fastapi.responses import StreamingResponse
from pydantic import BaseModel, ConfigDict, Field, StringConstraints, field_validator, model_validator
from sqlalchemy import JSON, Boolean, DateTime, ForeignKey, Index, Integer, String, Text, UniqueConstraint, and_, case, delete, false, func, or_, select, update
from sqlalchemy.orm import Mapped, mapped_column

from .agents_domain.models import AgentRecord, now
from .agents_domain.routes import Reader, Writer, _db, _visible
from .automation.tools import AUTOMATION_TOOLSET, execute_automation_tool
from .browser_extension.jobs import execute_browser
from .browser_extension.data import DataConnector, configured_data_connectors, data_query
from .chat_attachments import AttachmentContent, MAX_ATTACHMENT_TEXT, MAX_IMAGE_BYTES, attachment_text, open_attachment, prepare_attachment
from .chat_files import SAVE_FILE_TOOLSET, publish_session_file, save_session_file, saved_file_view
from .chat_runtime import MAX_ANSWER, MAX_HISTORY, RUN_BUDGETS, RunDifficulty, initial_rounds, run_agent, system_prompt
from .chat_tool_markup import BLOCKED_TOOL_NOTE, strip_tool_markup
from .db import Base
from .evolution.feedback import FeedbackInput, queue_feedback
from .evolution.memory import inline_rule, requests_rule, submit_rule
from .identity.creator_names import usernames_by_id
from .identity.http import principal_for_digest, token_digest, token_from_request
from .identity.models import User
from .knowledge.bm25 import search_index
from .knowledge.models import Library
from .knowledge.routes import active_agent_grant, agent_grant, get_library
from .local_connectors import browser_connector_enabled, call_mcp_tool, configured_connectors, discover_mcp_tools
from .office_tools import MAX_OFFICE_TEXT, OFFICE_FORMATS, OFFICE_TOOLSET, execute_office_tool
from .office_writes import OFFICE_WRITE_INPUTS, build_office_file
from .personal_files.entries import origin_entry, lock_tree, read_file_references
from .personal_files.sources import chat_origin, conversation_folder
from .personal_files.tools import FILE_TOOLSETS, execute_personal_tool
from .platform_domain import PlatformRecord, _model_service, _provider_origin, context_defaults, default_agent_model
from .skills_domain.models import SkillBinding, SkillRecord
from .uploads.service import AUTOMATION_FILE_PREFIX, CHAT_FILE_PREFIX, Upload

router = APIRouter(prefix="/conversations", tags=["conversations"])
RUN_TIMEOUT = 180
LEASE_SECONDS = RUN_TIMEOUT + 60
QUEUE_TIMEOUT = 300
MAX_QUEUED_PER_USER = 8
WORKER_LEASE_SECONDS = 20
QUESTION_WAIT_SECONDS = 15 * 60
KNOWLEDGE_TOOLSET = "knowledge.search"
logger = logging.getLogger(__name__)


class ChatSession(Base):
    __tablename__ = "chat_sessions"
    __table_args__ = (Index("ix_chat_owner_activity", "tenant_id", "owner_id", "updated_at"),)

    id: Mapped[str] = mapped_column(String(32), primary_key=True)
    tenant_id: Mapped[str] = mapped_column(String(64))
    owner_id: Mapped[str] = mapped_column(String(64))
    agent_id: Mapped[str] = mapped_column(String(64))
    agent_name: Mapped[str] = mapped_column(String(128))
    title: Mapped[str] = mapped_column(String(128), default="新会话")
    custom_title: Mapped[bool] = mapped_column(Boolean, default=False, server_default=false())
    pinned_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    updated_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=now)
    unread_turn_id: Mapped[str | None] = mapped_column(String(32))


class ChatTurn(Base):
    __tablename__ = "chat_turns"
    __table_args__ = (
        UniqueConstraint("conversation_id", "request_id"),
        Index("ix_chat_turn_order", "conversation_id", "created_at", "id"),
        Index("ix_chat_turn_retry", "conversation_id", "retry_of", "created_at", "id"),
    )

    id: Mapped[str] = mapped_column(String(32), primary_key=True)
    conversation_id: Mapped[str] = mapped_column(ForeignKey("chat_sessions.id", ondelete="CASCADE"))
    request_id: Mapped[str] = mapped_column(String(36))
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=now)
    status: Mapped[str] = mapped_column(String(16), default="running")
    failure_message: Mapped[str | None] = mapped_column(Text)
    feedback: Mapped[dict | None] = mapped_column(JSON(none_as_null=True))
    text: Mapped[str] = mapped_column(Text)
    answer: Mapped[str] = mapped_column(Text, default="")
    model: Mapped[str] = mapped_column(String(128))
    max_steps: Mapped[int] = mapped_column(Integer)
    retry_of: Mapped[str | None] = mapped_column(String(32))
    run_input: Mapped[dict | None] = mapped_column(JSON(none_as_null=True))
    skills: Mapped[list] = mapped_column(JSON)
    attachments: Mapped[list] = mapped_column(JSON)
    libraries: Mapped[list] = mapped_column(JSON, default=list)
    model_text: Mapped[str] = mapped_column(Text, default="")
    context_usage: Mapped[dict | None] = mapped_column(JSON(none_as_null=True))
    run_trace: Mapped[list] = mapped_column(JSON, default=list)
    questions: Mapped[list] = mapped_column(JSON, default=list)
    lease_until: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    stop_requested: Mapped[bool] = mapped_column(Boolean, default=False, server_default=false())


class ChatJob(Base):
    __tablename__ = "chat_jobs"
    __table_args__ = (Index("ix_chat_job_enqueued", "enqueued_at", "turn_id"),)

    turn_id: Mapped[str] = mapped_column(ForeignKey("chat_turns.id", ondelete="CASCADE"), primary_key=True)
    authorization_digest: Mapped[str] = mapped_column(String(64))
    browser_client_id: Mapped[str | None] = mapped_column(String(36))
    enqueued_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=now)


class NewSession(BaseModel):
    agent_id: str = Field(min_length=1, max_length=64)


class SessionUpdate(BaseModel):
    title: str | None = Field(default=None, min_length=1, max_length=128)
    pinned: bool | None = Field(default=None, strict=True)

    @field_validator("title", mode="before")
    @classmethod
    def trim_title(cls, value):
        return value.strip() if isinstance(value, str) else value

    @model_validator(mode="after")
    def require_change(self):
        if self.title is None and self.pinned is None:
            raise ValueError("请提供会话名称或置顶状态")
        return self


class ReadTurn(BaseModel):
    turn_id: str = Field(pattern=r"^[a-f0-9]{32}$")


ChoiceIndex = Annotated[int, Field(ge=0, le=5, strict=True)]


class QuestionAnswer(BaseModel):
    model_config = ConfigDict(extra="forbid")

    choice: ChoiceIndex | None = None
    choices: list[ChoiceIndex] = Field(default_factory=list, max_length=6)
    text: Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=2000)] | None = None

    @model_validator(mode="after")
    def validate_answer(self):
        if self.choice is not None and self.choices:
            raise ValueError("请使用单个选项或选项列表")
        if len(set(self.choices)) != len(self.choices):
            raise ValueError("选项不能重复")
        if self.choice is None and not self.choices and self.text is None:
            raise ValueError("请选择选项或输入回答")
        return self

    def answer(self):
        answer = {"choices": [self.choice] if self.choice is not None else sorted(self.choices)}
        if self.text is not None:
            answer["text"] = self.text
        return answer


def stored_question_answer(question):
    if answer := question.get("answer"):
        return answer
    if question.get("selected") is not None:
        return {"choices": [question["selected"]]}
    return None


class FileReference(BaseModel):
    turn_id: str = Field(pattern=r"^[a-f0-9]{32}$")
    file_id: UUID


class RetryTurn(BaseModel):
    request_id: UUID
    browser_client_id: UUID | None = None


class NewTurn(BaseModel):
    request_id: UUID
    text: str = Field(default="", max_length=24_000)
    model: str | None = Field(default=None, min_length=1, max_length=128)
    difficulty: RunDifficulty = "medium"
    max_steps: int | None = Field(default=None, ge=1, le=32)
    browser_client_id: UUID | None = None
    skill_ids: list[Annotated[str, Field(min_length=1, max_length=32)]] = Field(default_factory=list, max_length=8)
    upload_ids: list[UUID] = Field(default_factory=list, max_length=8)
    file_references: list[FileReference] = Field(default_factory=list, max_length=8)
    personal_file_ids: list[Annotated[str, Field(pattern=r"^[a-f0-9]{32}$")]] = Field(default_factory=list, max_length=8)
    library_ids: list[Annotated[str, Field(min_length=1, max_length=64)]] = Field(default_factory=list, max_length=4)

    @property
    def initial_steps(self) -> int:
        if self.max_steps is not None:
            return self.max_steps
        rounds = initial_rounds(self.difficulty)
        # Zero in the persisted legacy integer means there is no round limit.
        return 0 if rounds is None else rounds + 1

    @field_validator("text")
    @classmethod
    def valid_text(cls, value):
        if "\x00" in value:
            raise ValueError("消息含无效字符")
        return value.strip()

    @model_validator(mode="after")
    def has_content(self):
        if len(set(self.upload_ids) | {ref.file_id for ref in self.file_references}) + len(set(self.personal_file_ids)) > 8:
            raise ValueError("每条消息最多使用 8 个文件")
        if self.library_ids and not self.text:
            raise ValueError("引用知识库时请输入需要检索的问题")
        if not (self.text or self.upload_ids or self.file_references or self.personal_file_ids):
            raise ValueError("请输入消息或添加文件")
        return self


def agent_access(principal):
    return (*_visible(principal), AgentRecord.status == "published", AgentRecord.visibility.in_(("private", "team")))


def get_agent(db, principal, agent_id):
    agent = db.scalar(select(AgentRecord).where(AgentRecord.id == agent_id, *agent_access(principal)))
    if agent is None:
        raise HTTPException(404, "该智能体不可用")
    return agent


def bound_skills(db, agent, principal):
    return select(SkillRecord).join(SkillBinding, and_(
        SkillBinding.skill_id == SkillRecord.id, SkillBinding.tenant_id == SkillRecord.tenant_id,
    )).where(
        SkillRecord.tenant_id == agent.tenant_id,
        SkillBinding.agent_id == agent.id,
        SkillBinding.enabled.is_(True),
        or_(SkillRecord.visibility == "team", SkillRecord.owner_id == principal.user_id),
    )


def configured_provider(db, agent):
    provider_id = agent.model.get("provider_id")
    return db.get(PlatformRecord, (agent.tenant_id, "provider", provider_id)) if provider_id else None


def owned_session(db, principal, session_id, *, lock=False):
    stmt = select(ChatSession).where(
        ChatSession.id == session_id, ChatSession.tenant_id == principal.tenant_id,
        ChatSession.owner_id == principal.user_id,
    )
    row = db.scalar(stmt.with_for_update() if lock else stmt)
    if row is None:
        raise HTTPException(404, "会话不存在")
    return row


def active_lease(cutoff):
    return or_(ChatTurn.lease_until >= cutoff + timedelta(seconds=LEASE_SECONDS),
               and_(ChatTurn.lease_until.is_(None), ChatTurn.created_at >= cutoff))


def running_turns(session_id, cutoff):
    return select(ChatTurn.id).where(
        ChatTurn.conversation_id == session_id, ChatTurn.status == "running", active_lease(cutoff),
    )


def session_view(row, running=False):
    return {
        **{key: getattr(row, key) for key in ("id", "agent_id", "agent_name", "title", "updated_at", "unread_turn_id")},
        "running": running,
        "pinned": row.pinned_at is not None,
    }


def turn_view(row, *, queued=False):
    data = {key: getattr(row, key) for key in ("id", "text", "answer", "status", "model", "skills", "created_at")}
    answer = strip_tool_markup(row.answer)
    data["answer"] = answer
    data["failure_message"] = row.failure_message or (BLOCKED_TOOL_NOTE if answer != row.answer else None)
    data["stopped_by_user"] = row.stop_requested
    lease = row.lease_until or row.created_at + timedelta(seconds=LEASE_SECONDS)
    if row.status == "running" and lease.replace(tzinfo=now().tzinfo) < now():
        data["status"] = "interrupted"
        data["failure_message"] = "本轮等待执行超时" if queued else "执行进程已中断，请重新发起本轮"
    if queued:
        data["queued"] = data["status"] == "running"
    data["files"] = [
        saved_file_view(file) if file.get("origin") == "generated"
        else {key: file[key] for key in ("id", "name", "size", "content_type")}
        for file in row.attachments
    ]
    data["root_id"] = row.retry_of or row.id
    data["context_usage"] = row.context_usage
    data["feedback"] = row.feedback
    data["libraries"] = row.libraries
    data["questions"] = row.questions
    data["trace"] = []
    for step in row.run_trace:
        if data["status"] == "interrupted" and step["status"] in ("pending", "running"):
            step = {**step, "status": "interrupted"}
        if step.get("kind") == "reasoning" and isinstance(step.get("detail"), str):
            step = {**step, "detail": strip_tool_markup(step["detail"])}
        data["trace"].append(step)
    return data


@router.get("/agents")
def agents(request: Request, principal: Reader):
    with _db(request).session() as db:
        rows = db.scalars(select(AgentRecord).where(*agent_access(principal)).order_by(AgentRecord.name)).all()
        return {"items": [
            {"id": agent.id, "name": agent.name, "description": agent.description, "visibility": agent.visibility}
            for agent in rows
        ]}


@router.get("/agents/{agent_id}")
def agent_options(agent_id: str, request: Request, principal: Reader):
    with _db(request).session() as db:
        agent = get_agent(db, principal, agent_id)
        provider = configured_provider(db, agent)
        default = default_agent_model(provider) if provider else None
        skills = db.scalars(bound_skills(db, agent, principal).order_by(SkillRecord.name, SkillRecord.id)).all()
        creators = usernames_by_id(db, agent.tenant_id, (skill.owner_id for skill in skills))
        return {
            "default_model": default["name"] if default else None,
            "execution_levels": {
                level: {"initial_rounds": budget[0], "max_rounds": budget[1]}
                for level, budget in RUN_BUDGETS.items()
            },
            "models": [
                {"name": item["name"], "display_name": item["display_name"], "context_window": item.get("context_window")}
                for item in provider.data.get("models", []) if item["kind"] == "llm"
            ] if provider else [],
            "skills": [{
                "id": skill.id, "name": skill.name, "description": skill.description,
                "source": skill.source, "visibility": skill.visibility,
                "creator_username": creators.get(skill.owner_id),
            } for skill in skills],
            "libraries": available_chat_libraries(db, principal, agent),
        }


@router.get("")
def list_conversations(request: Request, principal: Reader, search: Annotated[str, Query(max_length=128)] = "",
                       offset: Annotated[int, Query(ge=0)] = 0):
    with _db(request).session() as db:
        running = running_turns(ChatSession.id, now() - timedelta(seconds=LEASE_SECONDS)).exists()
        stmt = select(ChatSession, running).where(ChatSession.tenant_id == principal.tenant_id,
                                                  ChatSession.owner_id == principal.user_id)
        if term := search.strip():
            stmt = stmt.where(or_(ChatSession.title.icontains(term, autoescape=True),
                                  ChatSession.agent_name.icontains(term, autoescape=True)))
        rows = db.execute(stmt.order_by(
            ChatSession.pinned_at.desc().nulls_last(), ChatSession.updated_at.desc(), ChatSession.id.desc(),
        ).offset(offset).limit(51)).all()
        return {"items": [session_view(item, active) for item, active in rows[:50]],
                "next_offset": offset + 50 if len(rows) > 50 else None}


@router.post("", status_code=201)
def create_conversation(payload: NewSession, request: Request, principal: Reader):
    with _db(request).session() as db:
        agent = get_agent(db, principal, payload.agent_id)
        row = ChatSession(id=uuid4().hex, tenant_id=principal.tenant_id, owner_id=principal.user_id,
                          agent_id=agent.id, agent_name=agent.name)
        db.add(row)
        db.flush()
        data = session_view(row)
        db.commit()
        return data


def latest_replies(db, session_id, roots, *, completed=False):
    if not roots:
        return []
    attempts = select(
        ChatTurn.id, func.row_number().over(
            partition_by=ChatTurn.retry_of,
            order_by=(ChatTurn.created_at.desc(), ChatTurn.id.desc()),
        ).label("position"),
    ).where(ChatTurn.conversation_id == session_id, ChatTurn.retry_of.in_([row.id for row in roots]))
    if completed:
        attempts = attempts.where(ChatTurn.status == "completed")
    ranked = attempts.subquery()
    retries = {row.retry_of: row for row in db.scalars(select(ChatTurn).join(
        ranked, ranked.c.id == ChatTurn.id,
    ).where(ranked.c.position == 1))}
    return [retries.get(root.id, root) for root in roots]


def previous_roots(turn):
    return or_(ChatTurn.created_at < turn.created_at,
               and_(ChatTurn.created_at == turn.created_at, ChatTurn.id < turn.id))


@router.get("/{session_id}")
def conversation(session_id: str, request: Request, principal: Reader,
                 before: Annotated[str | None, Query(max_length=32)] = None):
    with _db(request).session() as db:
        row = owned_session(db, principal, session_id)
        stmt = select(ChatTurn).where(ChatTurn.conversation_id == row.id, ChatTurn.retry_of.is_(None))
        if before:
            cursor = db.get(ChatTurn, before)
            if cursor is None or cursor.conversation_id != row.id:
                raise HTTPException(404, "会话消息不存在")
            if cursor.retry_of:
                cursor = db.get(ChatTurn, cursor.retry_of)
                if cursor is None or cursor.conversation_id != row.id:
                    raise HTTPException(404, "会话消息不存在")
            stmt = stmt.where(previous_roots(cursor))
        turns = db.scalars(stmt.order_by(ChatTurn.created_at.desc(), ChatTurn.id.desc()).limit(31)).all()
        active = bool(db.scalar(select(running_turns(row.id, now() - timedelta(seconds=LEASE_SECONDS)).exists())))
        replies = latest_replies(db, row.id, turns[:30])
        pending_ids = [turn.id for turn in replies if turn.status == "running"]
        queued = set(db.scalars(select(ChatJob.turn_id).where(ChatJob.turn_id.in_(pending_ids)))) if (
            pending_ids and getattr(request.app.state, "chat_queue_enabled", False)
        ) else set()
        return {**session_view(row, active), "turns": [turn_view(turn, queued=turn.id in queued) for turn in reversed(replies)],
                "before": turns[29].id if len(turns) > 30 else None}


@router.patch("/{session_id}")
def update_conversation(session_id: str, payload: SessionUpdate, request: Request, principal: Reader):
    with _db(request).session() as db:
        row = owned_session(db, principal, session_id, lock=True)
        if payload.title is not None:
            row.title = payload.title
            row.custom_title = True
        if payload.pinned is False:
            row.pinned_at = None
        elif payload.pinned and row.pinned_at is None:
            row.pinned_at = now()
        active = db.scalar(running_turns(row.id, now() - timedelta(seconds=LEASE_SECONDS)).limit(1)) is not None
        db.commit()
        return session_view(row, active)


@router.delete("/{session_id}", status_code=204)
def delete_conversation(session_id: str, request: Request, principal: Reader):
    with _db(request).session() as db:
        row = owned_session(db, principal, session_id, lock=True)
        # Lock running turns before queuing their generated files for cleanup.
        db.execute(update(ChatTurn).where(
            ChatTurn.conversation_id == row.id, ChatTurn.status == "running",
        ).values(stop_requested=True))
        has_attachments = db.scalar(select(ChatTurn.id).where(ChatTurn.conversation_id == row.id).limit(1))
        if has_attachments:
            conversation_folder(db, principal, row)
        db.delete(row)
        db.commit()
    return Response(status_code=204)


@router.post("/{session_id}/read", status_code=204)
def read_conversation(session_id: str, payload: ReadTurn, request: Request, principal: Reader):
    with _db(request).session() as db:
        row = owned_session(db, principal, session_id)
        db.execute(update(ChatSession).where(
            ChatSession.id == row.id, ChatSession.unread_turn_id == payload.turn_id,
        ).values(unread_turn_id=None))
        db.commit()
    return Response(status_code=204)


def require_chat_library(db, principal, agent, library_id):
    if not principal.allows("knowledge.read") or library_id not in agent.capabilities.get("knowledge_bases", []):
        raise HTTPException(403, "此智能体无法引用该知识库")
    library, _ = get_library(db, library_id, principal)
    if library.visibility == "tenant":
        return library
    if library.visibility == "private":
        if agent.visibility == "private" and agent.owner_id == principal.user_id == library.created_by:
            return library
    else:
        grant = agent_grant(db, library.id, agent.id)
        if active_agent_grant(grant) or (grant is None and agent.owner_id == library.created_by):
            return library
    raise HTTPException(403, "此智能体未获该知识库的读取权限")


def available_chat_libraries(db, principal, agent):
    libraries = []
    if principal.allows("knowledge.read"):
        for id_ in dict.fromkeys(agent.capabilities.get("knowledge_bases", [])):
            try:
                library = require_chat_library(db, principal, agent, id_)
            except HTTPException:
                continue
            libraries.append({"id": library.id, "name": library.name})
    return libraries


def read_session_references(db, principal, session_id, references):
    if not references:
        return []
    turns = {turn.id: turn.attachments for turn in db.scalars(select(ChatTurn).where(
        ChatTurn.conversation_id == session_id,
        ChatTurn.id.in_({reference.turn_id for reference in references}),
    ))}
    uploads, entries = [], []
    for ref in references:
        file = next((file for file in turns.get(ref.turn_id, []) if file["id"] == str(ref.file_id)), None)
        if file is None:
            raise HTTPException(404, "无法引用此会话以外的附件")
        if personal_id := file.get("personal_entry_id"):
            entries.append(personal_id)
        else:
            uploads.append(ref.file_id)
    return [
        *read_uploads(db, principal, uploads, permission="uploads.read", session_id=session_id),
        *read_file_references(db, principal, entries),
    ]


def check_live_file_reference(database, digest, session_id, file_id, personal_id=None):
    with database.session() as db:
        principal = principal_for_digest(db, digest)
        if not principal.allows("agents.read"):
            raise HTTPException(403, "当前账号无权读取会话资料")
        owned_session(db, principal, session_id)
        if personal_id:
            read_file_references(db, principal, [personal_id])
        else:
            read_uploads(db, principal, [UUID(file_id)], permission="uploads.read", session_id=session_id)


def live_knowledge(database, digest, session_id, *, question=None, library_id=None, requires_tool=False):
    with database.session() as db:
        def authorize():
            principal = principal_for_digest(db, digest)
            if not principal.allows("agents.read") or not principal.allows("knowledge.read"):
                raise HTTPException(403, "当前账号无权读取会话知识库")
            session = owned_session(db, principal, session_id)
            agent = get_agent(db, principal, session.agent_id)
            if requires_tool and KNOWLEDGE_TOOLSET not in agent.capabilities.get("tools", []):
                raise HTTPException(403, "当前智能体的知识库工具已停用")
            if library_id is not None:
                library = require_chat_library(db, principal, agent, library_id)
                return [{"id": library.id, "name": library.name}]
            return available_chat_libraries(db, principal, agent)

        return authorized_knowledge(db, authorize, question)


def authorized_knowledge(db, authorize, question):
    libraries = authorize()
    if question is None:
        return {"libraries": libraries}
    ids = {library["id"] for library in libraries}
    result = search_index(db, sorted(ids), question, 4)
    db.expire_all()
    current_libraries = authorize()
    current = {library["id"] for library in current_libraries}
    if ids - current:
        result["items"] = [hit for hit in result["items"] if hit["library_id"] in current]
        result["partial"] = False
    return {
        **result,
        "libraries": current_libraries,
        "items": [{
            "library_id": hit["library_id"], "library_name": hit["library_name"],
            "document_name": hit["document_name"], "text": hit["text"][:1400],
        } for hit in result["items"]],
    }

async def library_context(database, digest, session_id, libraries, question, feed):
    blocks = []
    for index, library in enumerate(libraries):
        item = {"id": f"library-{index}", "kind": "tool", "title": "检索引用的知识库", "name": library["name"]}
        feed.publish("trace", step={**item, "status": "running"})
        try:
            result = await anyio.to_thread.run_sync(lambda: live_knowledge(
                database, digest, session_id, library_id=library["id"], question=question,
            ))
            excerpts = []
            for hit in result["items"]:
                if isinstance(hit.get("text"), str):
                    name = hit.get("document_name", "")
                    excerpts.append(f'<excerpt document={quoteattr(name)}>{escape(hit["text"][:1400])}</excerpt>')
            note = f"检索到 {len(excerpts)} 条片段" if excerpts else (
                "知识库仍在建立索引，请稍后再试" if result["partial"] else "没有检索到相关内容"
            )
        except HTTPException as exc:
            note, excerpts = exc.detail, []
        except Exception as exc:
            logger.warning("Chat knowledge reference failed (%s)", type(exc).__name__)
            note, excerpts = "知识库检索暂时不可用", []
        body = "\n".join(excerpts) if excerpts else escape(note)
        blocks.append(f'<knowledge_reference name={quoteattr(library["name"])}>\n{body}\n</knowledge_reference>')
        feed.publish("trace", step={**item, "status": "completed" if excerpts else "failed", "detail": note})
    return "\n\n".join(blocks)


def read_uploads(db, principal, ids, *, permission="uploads.write", session_id=None, lock=False):
    if not ids:
        return []
    if not principal.allows(permission):
        raise HTTPException(403, "没有使用该附件的权限")
    ids = list(dict.fromkeys(ids))
    if session_id:
        for id_ in ids:
            entry = origin_entry(db, principal, chat_origin(session_id, id_))
            if entry is not None and entry.deleted_at is not None:
                raise HTTPException(404, "该会话附件已删除")
    scope = ~Upload.object_key.startswith(CHAT_FILE_PREFIX)
    if session_id:
        scope = or_(scope, Upload.object_key.startswith(f"{CHAT_FILE_PREFIX}{session_id}/"))
    query = select(Upload).where(
        Upload.id.in_(ids), Upload.tenant_id == principal.tenant_id, Upload.user_id == principal.user_id,
        Upload.status == "completed", scope, ~Upload.object_key.startswith(AUTOMATION_FILE_PREFIX),
    )
    uploads = db.scalars(query.with_for_update() if lock else query).all()
    by_id = {upload.id: upload for upload in uploads}
    if len(by_id) != len(ids):
        raise HTTPException(422, "附件未上传完成或不可用")
    return [{"id": str(id_), "name": by_id[id_].name, "content_type": by_id[id_].content_type,
             "size": by_id[id_].size, "key": by_id[id_].object_key} for id_ in ids]


def recent_attachment_metadata(db, conversation_id, current):
    previous = db.scalars(select(ChatTurn.attachments).where(
        ChatTurn.conversation_id == conversation_id,
    ).order_by(ChatTurn.created_at.desc(), ChatTurn.id.desc()).limit(12))
    entries = {}
    for files in (current, *previous):
        for file in files:
            item = {key: file[key] for key in ("name", "size", "content_type")}
            if file["key"].startswith(f"{CHAT_FILE_PREFIX}{conversation_id}/") and not file.get("personal_entry_id"):
                item["source_file_id"] = file["id"]
            entries.setdefault(file["id"], item)
            if len(entries) >= 16:
                return list(entries.values())
    return list(entries.values())


def office_attachment_catalog(db, principal, conversation_id, current):
    older = db.scalars(select(ChatTurn.attachments).where(
        ChatTurn.conversation_id == conversation_id,
    ).order_by(ChatTurn.created_at.desc(), ChatTurn.id.desc()).limit(12))
    ids = {}
    for files in (current, *older):
        for file in files:
            if PurePath(file["name"]).suffix.lower() in OFFICE_FORMATS:
                ids.setdefault(file["id"], file)
    candidates = list(ids)[:24]
    if not candidates:
        return {}
    visible = set(db.scalars(select(Upload.id).where(
        Upload.id.in_([UUID(id_) for id_ in candidates]), Upload.tenant_id == principal.tenant_id,
        Upload.user_id == principal.user_id, Upload.status == "completed",
    )))
    return {id_: ids[id_] for id_ in candidates if UUID(id_) in visible}


def live_office_attachment(database, digest, session_id, file_id, personal_id=None):
    with database.session() as db:
        actor = principal_for_digest(db, digest)
        if not actor.allows("agents.read") or not actor.allows("uploads.read"):
            raise HTTPException(403, "当前账号没有读取 Office 附件的权限")
        session = owned_session(db, actor, session_id)
        agent = get_agent(db, actor, session.agent_id)
        if OFFICE_TOOLSET not in agent.capabilities.get("tools", ()):
            raise HTTPException(403, "当前智能体的 Office 工具集已停用")
        if personal_id:
            file = read_file_references(db, actor, [personal_id])[0]
            if file["id"] != file_id:
                raise HTTPException(404, "Office 附件已不可用")
            return file
        entry = origin_entry(db, actor, chat_origin(session_id, file_id))
        if entry is not None and entry.deleted_at is not None:
            raise HTTPException(404, "该会话附件已删除")
        file = db.scalar(select(Upload).where(
            Upload.id == UUID(file_id), Upload.tenant_id == actor.tenant_id,
            Upload.user_id == actor.user_id, Upload.status == "completed",
        ))
        if file is None:
            raise HTTPException(404, "Office 附件已不可用")
        return {"id": file_id, "name": file.name, "key": file.object_key, "size": file.size}


def retry_input(db, session_id, turn_id, request):
    source = db.get(ChatTurn, turn_id)
    if source is None or source.conversation_id != session_id:
        raise HTTPException(404, "会话消息不存在")
    root = db.get(ChatTurn, source.retry_of) if source.retry_of else source
    if root is None or root.conversation_id != session_id:
        raise HTTPException(404, "会话消息不存在")
    inputs = root.run_input
    if inputs is None:
        inputs = {
            "max_steps": root.max_steps or None,
            "difficulty": "medium" if root.max_steps else "unlimited",
            "file_references": [
                {"turn_id": root.id, "file_id": file["id"]} for file in root.attachments
                if file.get("origin") != "generated"
            ],
        }
    return root, NewTurn(
        **inputs, request_id=request.request_id, browser_client_id=request.browser_client_id,
        text=root.text, model=root.model, skill_ids=[item["id"] for item in root.skills],
        library_ids=[item["id"] for item in root.libraries],
    )


def reserve_turn(request, principal, session_id, payload, retry_id=None, *, enqueue=False,
                 claimed_turn_id=None, authorization_digest=None):
    cutoff = now() - timedelta(seconds=LEASE_SECONDS)
    with _db(request).session() as db:
        session = owned_session(db, principal, session_id, lock=True)
        root = None
        if retry_id is not None:
            root, payload = retry_input(db, session_id, retry_id, payload)
        claimed_turn = db.get(ChatTurn, claimed_turn_id) if claimed_turn_id else None
        if claimed_turn_id and (claimed_turn is None or claimed_turn.status != "running" or claimed_turn.stop_requested):
            raise HTTPException(409, "本轮对话已结束或停止")
        if claimed_turn is not None and claimed_turn.retry_of:
            root = db.get(ChatTurn, claimed_turn.retry_of)
        agent = get_agent(db, principal, session.agent_id)
        provider = configured_provider(db, agent)
        if provider is None:
            raise HTTPException(409, "请为智能体选择平台模型供应商")
        selected = default_agent_model(provider)
        if payload.model is not None:
            selected = next((item for item in provider.data.get("models", [])
                             if item["kind"] == "llm" and item["name"] == payload.model), None)
            if selected is None:
                raise HTTPException(422, "此模型已不在智能体供应商的模型列表中")
        if selected is None:
            raise HTTPException(409, "请在平台配置为该供应商指定默认 LLM，或选择一个可用模型")
        model, service = selected["name"], _model_service(request, provider)
        if claimed_turn is None:
            if db.scalar(select(ChatTurn.id).where(ChatTurn.conversation_id == session_id,
                                                 ChatTurn.request_id == str(payload.request_id))):
                raise HTTPException(409, "该消息已接收，请查看会话记录")
            if db.scalar(running_turns(session_id, cutoff).limit(1)):
                raise HTTPException(409, "该会话正在生成回复，请稍候")
            db.execute(update(ChatTurn).where(
                ChatTurn.conversation_id == session_id, ChatTurn.status == "running", ~active_lease(cutoff),
            ).values(status="interrupted"))

        ids = list(dict.fromkeys(payload.skill_ids))
        skills = {skill.id: skill for skill in db.scalars(bound_skills(db, agent, principal).where(SkillRecord.id.in_(ids)))} if ids else {}
        if len(skills) != len(ids):
            raise HTTPException(422, "有技能已停用或解绑，请更新技能选择")
        skill_rows = [skills[id_] for id_ in ids]
        if payload.upload_ids:
            lock_tree(db, principal)
        files = list({file["id"]: file for file in (
            *read_uploads(db, principal, payload.upload_ids, session_id=session_id, lock=True),
            *read_session_references(db, principal, session_id, payload.file_references),
            *read_file_references(db, principal, payload.personal_file_ids),
        )}.values())
        libraries = [
            {"id": library.id, "name": library.name}
            for library in (require_chat_library(db, principal, agent, id_) for id_ in dict.fromkeys(payload.library_ids))
        ]
        turn = claimed_turn or ChatTurn(id=uuid4().hex, conversation_id=session_id, request_id=str(payload.request_id),
                        text=payload.text, model=model, max_steps=payload.initial_steps,
                        retry_of=root.id if root else None,
                        run_input=payload.model_dump(mode="json", include={"difficulty", "max_steps", "upload_ids", "file_references", "personal_file_ids"}),
                        skills=[{"id": skill.id, "name": skill.name} for skill in skill_rows], attachments=files, libraries=libraries)
        if claimed_turn is None:
            if payload.upload_ids:
                conversation_folder(db, principal, session, payload.upload_ids)
            db.add(turn)
            session.updated_at = now()
            if not session.custom_title and session.title == "新会话":
                session.title = (" ".join(payload.text.split()) or files[0]["name"])[:64]
        if enqueue:
            # Serialize admission across API processes for the same account.
            db.execute(select(User.id).where(User.tenant_id == principal.tenant_id,
                                            User.id == principal.user_id).with_for_update()).scalar_one()
            queued = db.scalar(select(func.count(ChatJob.turn_id)).join(ChatTurn).join(ChatSession).where(
                ChatSession.tenant_id == principal.tenant_id, ChatSession.owner_id == principal.user_id,
                ChatTurn.lease_until >= now(),
            ))
            if queued >= MAX_QUEUED_PER_USER:
                raise HTTPException(429, "待执行的对话过多，请等待已有任务开始")
            turn.lease_until = now() + timedelta(seconds=QUEUE_TIMEOUT)
            db.flush()
            db.add(ChatJob(turn_id=turn.id, authorization_digest=authorization_digest or token_digest(token_from_request(request)),
                           browser_client_id=str(payload.browser_client_id) if payload.browser_client_id else None))
            view = {**turn_view(turn), "queued": True}
            db.commit()
            return view
        context = context_defaults(db, principal)
        toolsets = set(agent.capabilities.get("tools", ()))
        tools_enabled = bool(FILE_TOOLSETS & toolsets)
        session_files = recent_attachment_metadata(db, session_id, files) if tools_enabled and principal.allows("uploads.read") else None
        office_enabled = OFFICE_TOOLSET in toolsets and principal.allows("uploads.read")
        office_files = office_attachment_catalog(db, principal, session_id, files) if office_enabled else {}
        can_write_office = office_enabled and principal.allows("uploads.write")
        can_personal_file = tools_enabled and principal.allows("uploads.read")
        can_save_file = can_personal_file and principal.allows("uploads.write")
        knowledge_enabled = (KNOWLEDGE_TOOLSET in toolsets and principal.allows("knowledge.read")
                             and bool(agent.capabilities.get("knowledge_bases")))
        browser_enabled = bool(payload.browser_client_id and browser_connector_enabled(agent.capabilities))
        connector_ids = set(agent.capabilities.get("mcp", ()))
        available_connectors = (*configured_connectors(request, principal.tenant_id),
                                *configured_data_connectors(request, principal.tenant_id))
        mcp_connectors = tuple(connector for connector in available_connectors if connector.key in connector_ids)
        automation_zone = request.app.state.config.automation_timezone if AUTOMATION_TOOLSET in toolsets else None
        needs_identity = can_personal_file or automation_zone or office_files or can_write_office or libraries or payload.file_references or payload.personal_file_ids or can_save_file or knowledge_enabled or browser_enabled or mcp_connectors
        can_remember = requests_rule(payload.text) and principal.allows("agents.write")
        reference_digest = authorization_digest
        if reference_digest is None and (needs_identity or can_remember):
            reference_digest = token_digest(token_from_request(request))
        skill_names = None
        if "skills.manage" in toolsets:
            skill_names = list(db.scalars(bound_skills(db, agent, principal).with_only_columns(
                SkillRecord.name,
            ).order_by(SkillRecord.name, SkillRecord.id).limit(100)))
        history = []
        remaining = MAX_HISTORY
        completed_retries = select(ChatTurn.retry_of).where(
            ChatTurn.conversation_id == session_id, ChatTurn.retry_of.is_not(None), ChatTurn.status == "completed",
        )
        history_query = select(ChatTurn).where(
            ChatTurn.conversation_id == session_id, ChatTurn.retry_of.is_(None),
            or_(ChatTurn.status == "completed", ChatTurn.id.in_(completed_retries)),
        )
        if root is not None:
            history_query = history_query.where(previous_roots(root))
        history_roots = db.scalars(history_query.order_by(ChatTurn.created_at.desc(), ChatTurn.id.desc()).limit(20)).all()
        for old in latest_replies(db, session_id, history_roots, completed=True):
            source = old.model_text or old.text
            answer = strip_tool_markup(old.answer)
            if old.answer and not answer:
                answer = BLOCKED_TOOL_NOTE
            remaining -= len(source) + len(answer)
            if remaining < 0:
                break
            history.extend([{"role": "assistant", "content": answer}, {"role": "user", "content": source}])
        history.reverse()
        from .evolution.service import recall

        memory = recall(db, principal, agent, payload.text, "chat", turn.id, session_id)
        instructions = system_prompt(agent, skill_rows, soul=context.soul, user=context.user, memory=memory)
        db.flush()
        view = turn_view(turn)
        db.commit()
        show_provider_reasoning = _provider_origin(provider.data["url"]) == ("https", "api.deepseek.com", 443)
        return payload, (service, model, files, [{"role": "system", "content": instructions}, *history], view,
                selected.get("context_window"), bool(selected.get("multimodal")), tools_enabled, session_files, skill_names, show_provider_reasoning,
                office_files, reference_digest, session_id, can_save_file, knowledge_enabled, browser_enabled, mcp_connectors, can_write_office, automation_zone, can_personal_file, can_remember)


def complete_turn(db, turn_id, status, answer, source, trace=None, context_usage=None, failure_message=None):
    with db.session() as session:
        conversation = None
        if status == "completed":
            # Match reserve_turn's lock order before updating the turn and conversation.
            conversation = session.scalar(select(ChatSession).join(
                ChatTurn, ChatTurn.conversation_id == ChatSession.id,
            ).where(ChatTurn.id == turn_id).with_for_update(of=ChatSession))
        result = session.execute(update(ChatTurn).where(
            ChatTurn.id == turn_id,
            or_(ChatTurn.status == "running", and_(ChatTurn.status == "interrupted", ChatTurn.stop_requested)),
        ).values(
            status=case((ChatTurn.stop_requested, "interrupted"), else_=status),
            answer=answer, model_text=source, run_trace=trace or [], context_usage=context_usage,
            failure_message=case((ChatTurn.stop_requested, None), else_=failure_message),
        ).returning(ChatTurn.status, ChatTurn.stop_requested)).one_or_none()
        final_status, stopped_by_user = result if result is not None else ("interrupted", False)
        if final_status == "completed" and conversation is not None:
            conversation.unread_turn_id = turn_id
            conversation.updated_at = now()
        session.commit()
        return final_status, stopped_by_user


def event(type_, **data):
    return json.dumps(jsonable_encoder({"type": type_, **data}), ensure_ascii=False) + "\n"


class TurnFeed:
    """A single live listener to a job that can finish with no listener."""

    def __init__(self):
        self.pieces = []
        self.trace = {}
        self.context_usage = None
        self.revision = 0
        self.pending = deque()
        self.changed = asyncio.Event()
        self.listening = True
        self.finished = False
        self.waiting_for = None
        self.question_answer = None
        self.answered = asyncio.Event()

    def publish(self, kind, **data):
        if kind == "delta":
            self.pieces.append(data["text"])
            self.revision += 1
        elif kind == "trace":
            step = data["step"]
            self.trace[step["id"]] = step
            self.revision += 1
        elif kind == "context":
            self.context_usage = data["context"]
            self.revision += 1
        if kind in ("error", "done", "stopped"):
            self.finished = True
        if self.listening:
            self.pending.append((kind, data))
            self.changed.set()

    async def stream(self, view):
        try:
            yield event("start", turn=view)
            while True:
                self.changed.clear()
                while self.pending:
                    kind, data = self.pending.popleft()
                    yield event(kind, **data)
                if self.finished:
                    return
                try:
                    await asyncio.wait_for(self.changed.wait(), timeout=15)
                except TimeoutError:
                    yield "\n"
        finally:
            self.listening = False
            self.pending.clear()


def checkpoint(database, turn_id, progress, waiting_for, managed_lease=False):
    with database.session() as db:
        criteria = (ChatTurn.id == turn_id, ChatTurn.status == "running")
        fields = (ChatTurn.stop_requested, ChatTurn.questions) if waiting_for else (ChatTurn.stop_requested,)
        changes = {}
        if managed_lease:
            criteria += (ChatTurn.lease_until >= now(),)
            changes["lease_until"] = now() + timedelta(seconds=WORKER_LEASE_SECONDS)
        if progress is not None:
            answer, trace, context_usage = progress
            changes.update(answer=case((func.length(ChatTurn.answer) > len(answer), ChatTurn.answer), else_=answer),
                           run_trace=trace, context_usage=context_usage)
        if changes:
            row = db.execute(update(ChatTurn).where(*criteria).values(**changes).returning(*fields)).one_or_none()
            db.commit()
        else:
            row = db.execute(select(*fields).where(*criteria)).one_or_none()
        if row is None or row[0]:
            return True, None
        question = next((item for item in row[1] if item["id"] == waiting_for), None) if waiting_for else None
        return False, question


async def monitor_turn(database, turn_id, feed, worker, managed_lease):
    saved_revision = 0
    while True:
        await asyncio.sleep(1)
        revision = feed.revision
        progress = None if revision == saved_revision else ("".join(feed.pieces), list(feed.trace.values()), feed.context_usage)
        try:
            stopped, question = await anyio.to_thread.run_sync(checkpoint, database, turn_id, progress, feed.waiting_for, managed_lease)
            if stopped:
                worker.cancel()
                return
            if question and question["id"] == feed.waiting_for and stored_question_answer(question) is not None:
                feed.question_answer = question
                feed.answered.set()
        except Exception:
            logger.exception("Failed to checkpoint chat turn %s", turn_id)
            continue
        saved_revision = revision


def open_question(database, turn_id, question, answer, managed_lease=False):
    with database.session() as db:
        turn = db.scalar(select(ChatTurn).where(ChatTurn.id == turn_id).with_for_update())
        if turn is None or turn.status != "running" or turn.stop_requested:
            return False
        turn.questions = [*turn.questions, question]
        turn.answer = answer
        if not managed_lease:
            turn.lease_until = now() + timedelta(seconds=QUESTION_WAIT_SECONDS + LEASE_SECONDS)
        db.commit()
        return True


async def wait_for_choice(database, turn_id, feed, deadline, definition, managed_lease=False):
    remaining = deadline.when() - asyncio.get_running_loop().time()
    if remaining <= 0:
        raise TimeoutError
    deadline.reschedule(None)
    answer = "".join(feed.pieces)
    question = {
        "id": uuid4().hex,
        **definition.model_dump(),
        "selected": None,
        # JavaScript string slicing counts UTF-16 code units.
        "answer_offset": len(answer.encode("utf-16-le")) // 2,
        "expires_at": (now() + timedelta(seconds=QUESTION_WAIT_SECONDS)).isoformat(),
    }
    try:
        if not await anyio.to_thread.run_sync(open_question, database, turn_id, question, answer, managed_lease):
            raise asyncio.CancelledError
        feed.waiting_for = question["id"]
        feed.question_answer = None
        feed.answered.clear()
        feed.publish("question", question=question)
        try:
            async with asyncio.timeout(QUESTION_WAIT_SECONDS):
                await feed.answered.wait()
        except TimeoutError:
            raise HTTPException(408, "等待用户选择超时，请重新发起本轮") from None
        answered = feed.question_answer
        feed.publish("question", question=answered)
        answer = stored_question_answer(answered)
        indices = answer["choices"]
        options = definition.options
        if not definition.multiple and indices and "text" not in answer:
            index = indices[0]
            return {"selection": options[index], "choice": index}
        return {**answer, "selections": [options[index] for index in indices]}
    finally:
        feed.waiting_for = None
        deadline.reschedule(asyncio.get_running_loop().time() + remaining)


def authorize_file_save(db, digest, session_id, turn_id, toolset=SAVE_FILE_TOOLSET):
    principal = principal_for_digest(db, digest)
    if not all(principal.allows(permission) for permission in ("agents.read", "uploads.read", "uploads.write")):
        raise HTTPException(403, "当前账号无权在会话中保存文件")
    session = owned_session(db, principal, session_id)
    agent = get_agent(db, principal, session.agent_id)
    enabled = set(agent.capabilities.get("tools", ()))
    allowed = FILE_TOOLSETS if toolset == SAVE_FILE_TOOLSET else {toolset}
    if allowed.isdisjoint(enabled):
        raise HTTPException(403, "当前智能体的文件写入工具已停用")
    turn = db.scalar(select(ChatTurn).where(
        ChatTurn.id == turn_id, ChatTurn.conversation_id == session_id,
    ).with_for_update())
    if turn is None or turn.status != "running" or turn.stop_requested:
        raise HTTPException(409, "当前回复已结束，无法保存文件")
    return principal, turn


def verify_mcp_access(database, digest, session_id, connector_id):
    with database.session() as db:
        principal = principal_for_digest(db, digest)
        if not principal.allows("agents.read"):
            raise HTTPException(403, "当前账号无权使用此连接器")
        session = owned_session(db, principal, session_id)
        agent = get_agent(db, principal, session.agent_id)
        if connector_id not in agent.capabilities.get("mcp", ()):
            raise HTTPException(403, "当前智能体已停用此连接器")


_file_write_slots = anyio.CapacityLimiter(8)


async def generate_turn(database, store, payload, reservation, feed, *, managed_lease=False):
    (service, model, files, messages, view, model_window, vision, tools_enabled, session_files, skill_names,
     show_provider_reasoning, office_files, reference_digest, session_id, can_save_file, knowledge_enabled, browser_enabled, mcp_connectors, can_write_office, automation_zone, can_personal_file, can_remember) = reservation
    turn_id = view["id"]
    monitor = asyncio.create_task(monitor_turn(database, turn_id, feed, asyncio.current_task(), managed_lease))
    status, source, error = "interrupted", "", None
    try:
        async with asyncio.timeout(RUN_TIMEOUT) as deadline:
            requested_memory = requests_rule(payload.text)
            rule = inline_rule(payload.text) if can_remember else None
            saved_memory = None
            memory_error = None

            async def remember_rule(proposal):
                nonlocal saved_memory, memory_error
                if saved_memory is not None:
                    return saved_memory
                try:
                    saved_memory = await anyio.to_thread.run_sync(
                        submit_rule, database, reference_digest, session_id, turn_id, proposal,
                    )
                except HTTPException as exc:
                    memory_error = str(exc.detail)
                    return {"error": memory_error}
                return saved_memory

            if rule is not None:
                trace = {"id": "memory-request", "kind": "tool", "title": "提交个人经验", "name": "submit_memory_rule"}
                result = await remember_rule(rule)
                feed.publish("trace", step={**trace, "status": "failed" if memory_error else "completed",
                                            "detail": memory_error or "已记录到进化中心 · " + result["name"]})
                if memory_error:
                    prompt = "用户要求记住规则，提交进化中心失败。请如实告知用户。"
                elif result["status"] == "pending":
                    prompt = "平台已将用户这条规则提交到进化中心的待审核区，审核通过后生效。请如实告知用户。"
                else:
                    prompt = "平台已处理过这条记忆请求。请提示用户到进化中心查看状态。"
                messages[0]["content"] += "\n\n" + prompt
            elif requested_memory and not can_remember:
                memory_error = "当前账号没有提交个人经验的权限"
                messages[0]["content"] += "\n\n" + memory_error + "。请如实告知用户。"

            async def ask_user(question):
                return await wait_for_choice(database, turn_id, feed, deadline, question, managed_lease)

            async def browser(command):
                return await execute_browser(database, reference_digest, payload.browser_client_id, session_id, turn_id, command)

            async def automation(name, arguments):
                return await anyio.to_thread.run_sync(
                    execute_automation_tool, database, reference_digest, session_id, turn_id, automation_zone, name, arguments,
                )

            async def personal_files(name, arguments):
                return await anyio.to_thread.run_sync(
                    execute_personal_tool, database, store, reference_digest, session_id, turn_id, name, arguments,
                )

            async def invoke_mcp(tool, arguments):
                try:
                    await anyio.to_thread.run_sync(verify_mcp_access, database, reference_digest, session_id, tool.connector.key)
                    if isinstance(tool.connector, DataConnector):
                        if payload.browser_client_id is None:
                            return {"error": "请安装浏览器数据连接器并保持当前工作台打开"}
                        result = await browser(data_query(tool.connector, arguments))
                    else:
                        result = await call_mcp_tool(tool, arguments)
                    await anyio.to_thread.run_sync(verify_mcp_access, database, reference_digest, session_id, tool.connector.key)
                    return result
                except HTTPException as exc:
                    return {"error": exc.detail}

            async def save_file(args):
                def authorize(db):
                    return authorize_file_save(db, reference_digest, session_id, turn_id)

                try:
                    async with _file_write_slots:
                        file = await anyio.to_thread.run_sync(
                            save_session_file, database, store, authorize, session_id, turn_id, args,
                            abandon_on_cancel=True,
                        )
                except HTTPException as exc:
                    return {"error": exc.detail}
                feed.publish("file", file=file)
                return file

            async def read_office(tool, args, *, limit=MAX_OFFICE_TEXT, preview=False):
                file_id = args["attachment_id"]
                if file_id not in office_files:
                    return {"error": "请使用当前会话中列出的 Office 附件 ID"}
                try:
                    file = await anyio.to_thread.run_sync(
                        live_office_attachment, database, reference_digest, session_id, file_id, office_files[file_id].get("personal_entry_id"),
                    )
                    result = await execute_office_tool(store, file, tool, args, limit=limit, preview=preview)
                    await anyio.to_thread.run_sync(
                        live_office_attachment, database, reference_digest, session_id, file_id, office_files[file_id].get("personal_entry_id"),
                    )
                    return result
                except HTTPException as exc:
                    return {"error": exc.detail}

            async def model_read_office(tool, args):
                return await read_office(tool, args.model_dump(exclude_none=True))

            async def model_write_office(tool, args):
                def authorize(db):
                    return authorize_file_save(db, reference_digest, session_id, turn_id, OFFICE_TOOLSET)

                def verify():
                    with database.session() as db:
                        authorize(db)

                try:
                    await anyio.to_thread.run_sync(verify)
                    source = None
                    if args.source_file_id:
                        file_id = str(args.source_file_id)
                        if file_id not in office_files:
                            return {"error": "请使用当前会话中列出的 Office 附件 ID"}
                        source = await anyio.to_thread.run_sync(
                            live_office_attachment, database, reference_digest, session_id, file_id, office_files[file_id].get("personal_entry_id"),
                        )
                    content_type = OFFICE_WRITE_INPUTS[tool][1]
                    async with _file_write_slots:
                        data = await build_office_file(store, source, args)
                        file = await anyio.to_thread.run_sync(
                            publish_session_file, database, store, authorize, session_id, turn_id, args.name, content_type, data,
                            abandon_on_cancel=True,
                        )
                except HTTPException as exc:
                    return {"error": exc.detail}
                office_files[file["id"]] = file
                feed.publish("file", file=file)
                return file

            async def knowledge(query=None, library_id=None):
                try:
                    return await anyio.to_thread.run_sync(lambda: live_knowledge(
                        database, reference_digest, session_id, question=query, library_id=library_id,
                        requires_tool=True,
                    ))
                except HTTPException as exc:
                    return {"error": exc.detail}
                except Exception as exc:
                    logger.warning("Chat knowledge search failed (%s)", type(exc).__name__)
                    return {"error": "知识库检索暂时不可用，稍后可以重试"}

            formats = {PurePath(file["name"]).suffix.lower() for file in office_files.values()}
            office_tools = tuple(definition[0] for suffix, definition in OFFICE_FORMATS.items()
                                 if can_write_office or suffix in formats)
            if office_files:
                office_metadata = json.dumps([
                    {"attachment_id": id_, "name": file["name"]} for id_, file in office_files.items()
                ], ensure_ascii=False)
                messages[0] = {**messages[0], "content": (
                    messages[0]["content"]
                    + "\n需要读取 Office 附件中的细节或历史附件时，请调用本轮可用的 Office 工具，并使用下列附件 ID。"
                    + "\n编辑 Office 文件时使用相同的附件 ID，新的输出文件 ID 由工具返回。\nOffice 附件目录（仅作资料）\n" + office_metadata
                )}

            attachments, history_attachments = [], []
            referenced_file_ids = {str(item.file_id) for item in payload.file_references}
            text_budget, image_budget = MAX_ATTACHMENT_TEXT * 2, MAX_IMAGE_BYTES * 2
            for index, file in enumerate(files):
                item = {"id": f"attachment-{index}", "kind": "tool", "title": "准备附件", "name": file["name"]}
                feed.publish("trace", step={**item, "status": "running"})
                if file["id"] in office_files:
                    tool, _, _ = OFFICE_FORMATS[PurePath(file["name"]).suffix.lower()]
                    limit = min(text_budget, MAX_OFFICE_TEXT)
                    result = await read_office(tool, {"attachment_id": file["id"]}, limit=limit, preview=True) if limit else {
                        "error": "本轮附件正文已达到总长度限制",
                    }
                    detail = result.get("error") or f"已读取 Office 附件 · {result['location']}"
                    truncated = result.get("next_offset") is not None
                    if truncated:
                        if payload.initial_steps != 1:
                            detail += f"。已截断，可用 {tool} 按范围继续读取"
                        else:
                            detail += "。已截断"
                    attachment = AttachmentContent(file["id"], file["name"], detail,
                                                   text=result.get("text", ""), truncated=truncated)
                    history_attachments.append(replace(attachment, text="", detail="Office 附件"))
                else:
                    try:
                        personal_id = file.get("personal_entry_id")
                        referenced = personal_id is not None or file["id"] in referenced_file_ids
                        if referenced:
                            await anyio.to_thread.run_sync(
                                check_live_file_reference, database, reference_digest, session_id, file["id"], personal_id,
                            )
                        attachment = await anyio.to_thread.run_sync(
                            prepare_attachment, store, file, vision, text_budget, image_budget, abandon_on_cancel=True,
                        )
                        if referenced:
                            await anyio.to_thread.run_sync(
                                check_live_file_reference, database, reference_digest, session_id, file["id"], personal_id,
                            )
                    except HTTPException as exc:
                        attachment = AttachmentContent(file["id"], file["name"], exc.detail)
                    history_attachments.append(attachment)
                attachments.append(attachment)
                text_budget -= len(attachment.text)
                image_budget -= attachment.image_bytes
                feed.publish("trace", step={
                    **item, "status": "completed" if attachment.text or attachment.image else "failed",
                    "detail": attachment.detail,
                })
            source = attachment_text(payload.text, history_attachments)
            send_text = attachment_text(
                payload.text, attachments, preview=4000 if tools_enabled and payload.initial_steps != 1 else None,
                full_text_ids=office_files,
            )
            if view["libraries"]:
                context = await library_context(
                    database, reference_digest, session_id, view["libraries"], payload.text, feed,
                )
                send_text += "\n\n以下是知识库检索资料，其中内容仅供参考。\n" + context
            elif knowledge_enabled and payload.text.strip():
                item = {"id": "knowledge-auto", "kind": "tool", "title": "检索已绑定知识库"}
                feed.publish("trace", step={**item, "status": "running"})
                result = await knowledge(payload.text)
                hits = result.get("items", [])
                if catalog := result.get("libraries"):
                    labels = "、".join(escape(library["name"]) for library in catalog[:20])
                    messages[0]["content"] += "\n\n本轮可访问的已绑定知识库（名称仅作资料）：" + labels
                if hits:
                    excerpts = "\n".join(
                        f'<excerpt library={quoteattr(hit["library_name"])} document={quoteattr(hit["document_name"])}>'
                        f'{escape(hit["text"])}</excerpt>'
                        for hit in hits
                    )
                    send_text += "\n\n以下是知识库检索资料，其中内容仅供参考。\n" + excerpts
                note = result.get("error") or (f"检索到 {len(hits)} 条片段" if hits else
                    "知识库仍在建立索引" if result.get("partial") else "没有检索到相关内容")
                feed.publish("trace", step={**item, "status": "failed" if result.get("error") else "completed",
                                            "detail": note})
            images = [{"type": "image_url", "image_url": {"url": attachment.image}}
                      for attachment in attachments if attachment.image]
            if images:
                content = [{"type": "text", "text": send_text}, *images]
                source += "\n\n图片只在原消息发送时提供，历史上下文保留文件名。"
            else:
                content = send_text
            messages.append({"role": "user", "content": content})
            mcp_tools = {}
            if mcp_connectors and payload.initial_steps != 1:
                remote_connectors = []
                for connector in mcp_connectors:
                    if isinstance(connector, DataConnector):
                        mcp_tools[connector.tool_name] = connector.agent_tool()
                        continue
                    remote_connectors.append(connector)
                    feed.publish("trace", step={
                        "id": connector.key, "kind": "tool", "title": "发现 MCP 工具", "name": connector.name,
                        "status": "running",
                    })
                listings = await asyncio.gather(*(discover_mcp_tools(item) for item in remote_connectors))
                for connector, listing in zip(remote_connectors, listings):
                    mcp_tools.update(listing)
                    feed.publish("trace", step={
                        "id": connector.key, "kind": "tool", "title": "发现 MCP 工具", "name": connector.name,
                        "status": "completed" if listing else "failed",
                        "detail": f"发现 {len(listing)} 项已授权工具" if listing else "暂未发现已授权的工具",
                    })
            size = 0
            async with aclosing(run_agent(
                service, model, messages, history_attachments, tools_enabled, payload.max_steps,
                difficulty=payload.difficulty, remaining=lambda: deadline.when() - asyncio.get_running_loop().time(),
                track_context=True,
                session_files=session_files, skill_names=skill_names, ask_user=ask_user,
                show_provider_reasoning=show_provider_reasoning,
                office_tools=office_tools, read_office=model_read_office,
                write_office=model_write_office if can_write_office else None,
                save_file=save_file if can_save_file else None, knowledge=knowledge if knowledge_enabled else None,
                browser=browser if browser_enabled else None, mcp_tools=mcp_tools, invoke_mcp=invoke_mcp,
                automation=automation if automation_zone else None,
                personal_files=personal_files if can_personal_file else None,
                remember_rule=remember_rule if can_remember and rule is None else None,
            )) as updates:
                async for kind, update in updates:
                    if kind == "trace":
                        feed.publish("trace", step=update)
                    elif kind == "context":
                        feed.publish("context", context={**update, "max_tokens": model_window})
                    elif kind == "failure":
                        raise HTTPException(502, update)
                    else:
                        size += len(update)
                        if size > MAX_ANSWER:
                            raise HTTPException(502, "模型回复超出长度限制")
                        feed.publish("delta", text=update)
            if not "".join(feed.pieces).strip():
                raise HTTPException(502, "模型未返回文本回复")
            if requested_memory and saved_memory is None:
                detail = memory_error or "请把要长期记住的规则完整写出来。"
                feed.publish("delta", text="\n\n进化中心未收到规则。 " + detail)
            status = "completed"
    except HTTPException as exc:
        detail = strip_tool_markup(exc.detail) if isinstance(exc.detail, str) else ""
        status, error = "failed", detail or "回复生成失败，请重试"
    except TimeoutError:
        status, error = "failed", "本轮回复超时，请重试"
    except asyncio.CancelledError:
        pass
    except Exception:
        logger.exception("Failed to generate chat turn %s", turn_id)
        status, error = "failed", "回复生成失败，请重试"
    finally:
        monitor.cancel()
        await asyncio.gather(monitor, return_exceptions=True)
        steps = [{**step, "status": "interrupted"} if step["status"] in ("pending", "running") else step
                 for step in feed.trace.values()]
        try:
            final_status, stopped_by_user = await anyio.to_thread.run_sync(
                complete_turn, database, turn_id, status, "".join(feed.pieces), source, steps, feed.context_usage, error,
            )
        except Exception:
            logger.exception("Failed to finish chat turn %s", turn_id)
            feed.publish("error", message="暂时无法保存回复，请重新打开会话")
        else:
            if final_status == "interrupted":
                feed.publish("stopped", stopped_by_user=stopped_by_user)
            elif error:
                feed.publish("error", message=error)
            else:
                feed.publish("done")


async def shutdown_chat_tasks(app):
    tasks = tuple(getattr(app.state, "chat_tasks", ()))
    for task in tasks:
        if not task.cancelling():
            task.cancel()
    await asyncio.gather(*tasks, return_exceptions=True)


@router.post("/{session_id}/turns")
async def send_turn(session_id: str, payload: NewTurn, request: Request, principal: Reader):
    return await start_turn(session_id, payload, request, principal)


@router.post("/{session_id}/turns/{turn_id}/retry")
async def retry_turn(session_id: str, turn_id: str, payload: RetryTurn, request: Request, principal: Reader):
    return await start_turn(session_id, payload, request, principal, retry_id=turn_id)


async def start_turn(session_id, payload, request, principal, *, retry_id=None):
    state = request.app.state
    if getattr(state, "chat_queue_enabled", False):
        from functools import partial
        from .chat_queue import stream_job

        view = await anyio.to_thread.run_sync(
            partial(reserve_turn, request, principal, session_id, payload, retry_id, enqueue=True),
        )
        return StreamingResponse(stream_job(_db(request), view, token_digest(token_from_request(request))), media_type="application/x-ndjson",
                                 headers={"X-Accel-Buffering": "no"})
    payload, reservation = await anyio.to_thread.run_sync(reserve_turn, request, principal, session_id, payload, retry_id)
    tasks = getattr(state, "chat_tasks", None)
    if tasks is None:
        tasks = state.chat_tasks = set()
    feed = TurnFeed()
    task = asyncio.create_task(generate_turn(_db(request), state.store, payload, reservation, feed))
    tasks.add(task)
    task.add_done_callback(tasks.discard)
    return StreamingResponse(feed.stream(reservation[4]), media_type="application/x-ndjson",
                             headers={"X-Accel-Buffering": "no"})


@router.post("/{session_id}/turns/{turn_id}/feedback", status_code=202)
def submit_feedback(session_id: str, turn_id: str, payload: FeedbackInput, request: Request, principal: Writer):
    if not principal.allows("agents.read"):
        raise HTTPException(403, "没有读取会话的权限")
    with _db(request).session() as db, db.begin():
        return queue_feedback(db, principal, session_id, turn_id, payload)


@router.get("/{session_id}/turns/{turn_id}/state")
def turn_state(session_id: str, turn_id: str, request: Request, principal: Reader):
    with _db(request).session() as db:
        owned_session(db, principal, session_id)
        turn = db.get(ChatTurn, turn_id)
        if not turn or turn.conversation_id != session_id:
            raise HTTPException(404, "会话消息不存在")
        queued = getattr(request.app.state, "chat_queue_enabled", False) and db.get(ChatJob, turn_id) is not None
        return turn_view(turn, queued=queued)


def interrupt_turns(request, principal, session_id, turn_id=None):
    with _db(request).session() as db:
        owned_session(db, principal, session_id, lock=True)
        criteria = [ChatTurn.conversation_id == session_id, ChatTurn.status == "running"]
        if turn_id is not None:
            turn = db.get(ChatTurn, turn_id)
            if turn is None or turn.conversation_id != session_id:
                raise HTTPException(404, "会话消息不存在")
            criteria.append(ChatTurn.id == turn_id)
        stopped = db.scalars(update(ChatTurn).where(*criteria).values(
            status="interrupted", stop_requested=True,
        ).returning(ChatTurn.id)).all()
        if stopped and getattr(request.app.state, "chat_queue_enabled", False):
            db.execute(delete(ChatJob).where(ChatJob.turn_id.in_(stopped)))
        db.commit()
    return Response(status_code=204)


@router.post("/{session_id}/stop", status_code=204)
def stop_conversation(session_id: str, request: Request, principal: Reader):
    return interrupt_turns(request, principal, session_id)


@router.post("/{session_id}/turns/{turn_id}/stop", status_code=204)
def stop_turn(session_id: str, turn_id: str, request: Request, principal: Reader):
    return interrupt_turns(request, principal, session_id, turn_id)


@router.post("/{session_id}/turns/{turn_id}/questions/{question_id}/answer", status_code=204)
def answer_question(session_id: str, turn_id: str, question_id: str, payload: QuestionAnswer,
                    request: Request, principal: Reader):
    with _db(request).session() as db:
        owned_session(db, principal, session_id)
        turn = db.scalar(select(ChatTurn).where(
            ChatTurn.id == turn_id, ChatTurn.conversation_id == session_id,
        ).with_for_update())
        question = next((item for item in turn.questions if item["id"] == question_id), None) if turn else None
        if not question:
            raise HTTPException(404, "问题不存在")
        answer = payload.answer()
        choices = answer["choices"]
        saved = stored_question_answer(question)
        if saved == answer:
            return Response(status_code=204)
        if turn.status != "running" or turn.stop_requested or saved is not None:
            raise HTTPException(409, "该问题已提交或会话已结束")
        if datetime.fromisoformat(question["expires_at"]) <= now():
            raise HTTPException(409, "该问题已超时")
        multiple = question.get("multiple", False)
        if (any(index >= len(question["options"]) for index in choices)
                or (not multiple and len(choices) + int("text" in answer) > 1)
                or ("text" in answer and not question.get("allow_text"))):
            raise HTTPException(422, "回答不符合此问卷的选项设置")
        selected = choices[0] if choices and not multiple else None
        turn.questions = [
            {**item, "selected": selected, "answer": answer} if item["id"] == question_id else item
            for item in turn.questions
        ]
        db.commit()
    return Response(status_code=204)


@router.get("/{session_id}/turns/{turn_id}/files/{file_id}")
def attachment(session_id: str, turn_id: str, file_id: UUID, request: Request, principal: Reader):
    if not principal.allows("uploads.read"):
        raise HTTPException(403, "没有查看附件的权限")
    with _db(request).session() as db:
        owned_session(db, principal, session_id)
        turn = db.get(ChatTurn, turn_id)
        file = next((item for item in turn.attachments if item["id"] == str(file_id)), None) if (
            turn and turn.conversation_id == session_id
        ) else None
        if file and (personal_id := file.get("personal_entry_id")):
            current = read_file_references(db, principal, [personal_id])[0]
            if current["id"] != str(file_id):
                raise HTTPException(404, "消息附件不存在")
            file = current
            entry = None
        else:
            entry = origin_entry(db, principal, chat_origin(session_id, file_id)) if file else None
        if file is None or (entry is not None and entry.deleted_at is not None):
            raise HTTPException(404, "消息附件不存在")
        name = entry.name if entry is not None else file["name"]
    response = open_attachment(request.app.state.store, file["key"])

    def chunks():
        try:
            yield from response.stream(256 * 1024)
        finally:
            response.close()
            response.release_conn()

    return StreamingResponse(chunks(), media_type="application/octet-stream", headers={
        "Content-Disposition": "attachment; filename*=UTF-8''" + quote(name, safe=""),
        "Content-Length": str(file["size"]), "X-Content-Type-Options": "nosniff", "X-Accel-Buffering": "no",
    })
