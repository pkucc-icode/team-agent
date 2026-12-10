from typing import Annotated
from uuid import uuid4

from fastapi import APIRouter, Depends, HTTPException, Query, Request, Response
from sqlalchemy import and_, or_, select

from app.identity import Principal, require
from app.identity.creator_names import usernames_by_id
from app.knowledge.models import Library
from app.local_connectors import configured_connectors, connector_catalog
from app.browser_extension.data import configured_data_connectors
from app.sharing import (
    DeleteMode, cancel_publication, check_delete_mode, lock_sharing, pending_for, pending_requests, permits,
    protect_pending_request, require_permission, submit, team_delete_mode, withdraw_approval_id,
)
from app.skills_domain.models import SkillRecord
from app.skills_domain.bindings import lock_selectable_skill_ids, sync_agent_skill_bindings

from .models import AgentRecord, TEMPLATE_VISIBILITIES, now
from .schemas import AgentList, Definition, Detail, EditFields, Instantiate, PublishTemplate, Summary, Version
from .secrets import seal

router = APIRouter(prefix="/agents", tags=["agents"])
Reader = Annotated[Principal, Depends(require("agents.read"))]
Writer = Annotated[Principal, Depends(require("agents.write"))]
SUMMARY_FIELDS = ("id", "name", "description", "visibility", "runtime", "tags", "status",
                  "version", "created_at", "updated_at")
CONFIG_FIELDS = ("model", "capabilities", "profiles")


def _db(request: Request):
    db = request.app.state.db
    if not db.available:
        raise HTTPException(503, "数据库未配置或不可用")
    return db


def _visible(principal: Principal):
    return (
        AgentRecord.tenant_id == principal.tenant_id,
        or_(
            AgentRecord.owner_id == principal.user_id,
            and_(AgentRecord.visibility == "template", AgentRecord.status.notin_(("pending", "rejected"))),
            and_(AgentRecord.visibility == "team", AgentRecord.status == "published"),
            AgentRecord.visibility.in_(("team", "template")) if permits(principal, "approvals.review") else False,
        ),
    )


def _record(session, principal: Principal, agent_id: str, *, lock: bool = False) -> AgentRecord:
    query = select(AgentRecord).where(AgentRecord.id == agent_id, *_visible(principal))
    row = session.scalar(query.with_for_update().execution_options(populate_existing=True) if lock else query)
    if row is None:
        raise HTTPException(404, "智能体或模板不存在")
    return row


def _can_edit(row: AgentRecord, principal: Principal) -> bool:
    if not principal.allows("agents.write"):
        return False
    if row.visibility == "template":
        return permits(principal, "agents.edit_template")
    if row.visibility == "team":
        return permits(principal, "agents.edit_team") and (row.owner_id == principal.user_id or row.status == "published" or permits(principal, "approvals.review"))
    return row.owner_id == principal.user_id


def _delete_mode(row: AgentRecord, principal: Principal) -> DeleteMode | None:
    if not principal.allows("agents.write"):
        return None
    if row.visibility == "template":
        return team_delete_mode(principal, "agents.delete_template", published=_published_template(row))
    if row.visibility == "team":
        published = row.status == "published"
        if published or row.owner_id == principal.user_id or permits(principal, "approvals.review"):
            return team_delete_mode(principal, "agents.delete_team", published=published)
        return None
    return "direct" if row.owner_id == principal.user_id else None


def _published_template(row):
    return row.visibility == "template" and row.status not in ("pending", "rejected")


def _conflict():
    return HTTPException(409, "配置已更新，请重新加载后再试")


def _summary(row: AgentRecord, principal: Principal, creator_username: str | None = None,
             pending_action=None) -> dict:
    if creator_username is None and row.owner_id == principal.user_id:
        creator_username = principal.username or None
    pending = pending_action is not None or row.status == "pending"
    delete_mode = None if pending else _delete_mode(row, principal)
    owns_personal_template = (row.visibility == "private_template" and row.owner_id == principal.user_id
                               and principal.allows("agents.write"))
    owns_personal_agent = (row.visibility == "private" and row.status == "published"
                           and row.owner_id == principal.user_id and principal.allows("agents.write"))
    return {
        **{key: getattr(row, key) for key in SUMMARY_FIELDS},
        "status": None if row.visibility == "private_template" or _published_template(row) else row.status,
        "can_request_team_template": owns_personal_template and permits(principal, "agents.request_team_template"),
        "can_create_team_template": owns_personal_template and permits(principal, "agents.create_team_template"),
        "can_edit": _can_edit(row, principal) and not pending,
        "can_delete": delete_mode is not None,
        "delete_mode": delete_mode,
        "can_share": owns_personal_agent and permits(principal, "agents.share"),
        "can_create_team": owns_personal_agent and permits(principal, "agents.create_team"),
        "pending_action": pending_action.action if pending_action else None,
        "withdraw_approval_id": withdraw_approval_id(pending_action, principal),
        "creator_username": creator_username,
    }


def _detail(row: AgentRecord, principal: Principal, creator_username: str | None = None,
            pending_action=None) -> Detail:
    return Detail(
        **_summary(row, principal, creator_username, pending_action),
        model={**row.model, "api_key_configured": bool(row.model_secret)},
        capabilities=row.capabilities,
        profiles={"agents": row.profiles.get("agents", "")},
    )


def _patch(row: AgentRecord, values: dict) -> dict:
    for field in CONFIG_FIELDS:
        if field in values:
            values[field] = {**getattr(row, field), **values[field]}
    return values


def _secret_update(row: AgentRecord, payload) -> dict:
    model = payload.model
    if model is None or "api_key" not in model.model_fields_set:
        return {}
    key = model.api_key
    return {"model_secret": seal(key.get_secret_value(), context=f"{row.tenant_id}:{row.id}") if key else None}


def _dump(payload, *, partial=False) -> dict:
    return payload.model_dump(mode="json", exclude={"model": {"api_key"}, "version": True, "direct": True}, exclude_unset=partial)


def _bound_model(session, tenant_id, model):
    from app.platform_domain import PlatformRecord

    provider_id = model["provider_id"]
    provider = session.get(PlatformRecord, (tenant_id, "provider", provider_id))
    if provider is None:
        raise HTTPException(422, "所选模型供应商不存在")
    return {
        "provider_id": provider_id, "provider": "", "name": "", "url": None, "multimodal": False,
        "long_term_memory": model.get("long_term_memory", False),
    }


@router.get("/local-connectors")
def agent_local_connectors(request: Request, principal: Reader):
    connectors = (*configured_connectors(request, principal.tenant_id),
                  *configured_data_connectors(request, principal.tenant_id))
    return {"items": connector_catalog(connectors)}


@router.get("/model-providers")
def agent_model_providers(request: Request, principal: Reader):
    from app.platform_domain import PlatformRecord, default_agent_model

    with _db(request).session() as session:
        providers = session.scalars(select(PlatformRecord).where(
            PlatformRecord.tenant_id == principal.tenant_id, PlatformRecord.kind == "provider",
        ).order_by(PlatformRecord.id))
        items = []
        for row in providers:
            model = default_agent_model(row)
            items.append({
                "id": row.id, "display_name": row.data["display_name"],
                "default_model": model["display_name"] if model else None,
            })
        return {"items": items}


@router.get("", response_model=AgentList)
def list_agents(request: Request, principal: Reader):
    with _db(request).session() as session:
        rows = session.scalars(select(AgentRecord).where(*_visible(principal)).order_by(
            AgentRecord.updated_at.desc(), AgentRecord.id
        )).all()
        creators = usernames_by_id(session, principal.tenant_id, (row.owner_id for row in rows))
        actions = pending_requests(session, principal.tenant_id, "agent", [row.id for row in rows])
        return AgentList(items=[
            Summary(**_summary(row, principal, creators.get(row.owner_id), actions.get(row.id))) for row in rows
        ])


def validate_shared_capabilities(session, tenant_id, capabilities):
    checks = (
        ("skills", SkillRecord, ("team",), "仅可绑定已共享的技能"),
        ("knowledge_bases", Library, ("shared", "tenant"), "仅可绑定已共享或租户可见的知识库"),
    )
    for key, model, visibilities, message in checks:
        ids = set(capabilities.get(key, []))
        if ids:
            found = set(session.scalars(select(model.id).where(
                model.tenant_id == tenant_id, model.id.in_(ids), model.visibility.in_(visibilities),
            )))
            if found != ids:
                raise HTTPException(422, message)


def _insert(session, principal, values, payload, *, direct=False):
    values["profiles"] = {"agents": values["profiles"].get("agents", "")}
    row = AgentRecord(id=uuid4().hex, tenant_id=principal.tenant_id, owner_id=principal.user_id, **values)
    sharing_permissions = {
        "template": ("agents.request_team_template", "agents.create_team_template"),
        "team": ("agents.share", "agents.create_team"),
    }
    if direct and row.visibility not in sharing_permissions:
        raise HTTPException(422, "直接创建权限只用于团队版")
    if row.visibility == "private_template":
        row.status = "draft"
    elif row.visibility in sharing_permissions:
        reviewed, immediate = sharing_permissions[row.visibility]
        require_permission(principal, immediate if direct else reviewed)
        validate_shared_capabilities(session, row.tenant_id, row.capabilities)
        row.status = "published" if direct else "pending"

    if row.model.get("provider_id"):
        row.model = _bound_model(session, row.tenant_id, row.model)
    else:
        for key, value in _secret_update(row, payload).items():
            setattr(row, key, value)
    skill_ids = lock_selectable_skill_ids(session, principal, row.capabilities.get("skills", []))
    session.add(row)
    session.flush()
    if skill_ids:
        sync_agent_skill_bindings(session, row, skill_ids)
    action = None
    if row.status == "pending":
        action = submit(session, principal, "agent", row.id, row.name, "publish")
    session.commit()
    return _detail(row, principal, pending_action=action)


@router.post("", response_model=Detail, status_code=201)
def create_agent(request: Request, payload: Definition, principal: Writer):
    with _db(request).session() as session:
        lock_sharing(session, principal.tenant_id)
        values = _dump(payload)
        if payload.visibility in TEMPLATE_VISIBILITIES:
            values["visibility"] = "private_template"
        if payload.visibility == "private" and "visibility" in payload.model_fields_set and "status" not in payload.model_fields_set:
            values["status"] = "published"
        return _insert(session, principal, values, payload, direct=payload.direct)


@router.get("/{agent_id}", response_model=Detail)
def read_agent(agent_id: str, request: Request, principal: Reader):
    with _db(request).session() as session:
        row = _record(session, principal, agent_id)
        creators = usernames_by_id(session, principal.tenant_id, [row.owner_id])
        actions = pending_requests(session, principal.tenant_id, "agent", [row.id])
        return _detail(row, principal, creators.get(row.owner_id), actions.get(row.id))


@router.put("/{agent_id}", response_model=Detail)
def edit_agent(agent_id: str, request: Request, payload: EditFields, principal: Writer):
    from app.expert_teams.references import reject_member_change

    with _db(request).session() as session:
        lock_sharing(session, principal.tenant_id)
        row = _record(session, principal, agent_id, lock=True)
        if not _can_edit(row, principal):
            raise HTTPException(403, "当前角色无权编辑此智能体")
        if row.version != payload.version:
            raise _conflict()
        protect_pending_request(session, principal, "agent", row.id)
        values = _patch(row, _dump(payload, partial=True))
        visibility = values.get("visibility", row.visibility)
        publishing_draft = row.visibility == "private" and row.status == "draft" and visibility == "team"
        if visibility != row.visibility and not publishing_draft:
            raise HTTPException(409, "请使用发布共享、删除或存为模板操作")
        status = values.get("status", row.status)
        action = None
        if visibility == "private_template":
            status = "draft"
        elif visibility == "template":
            validate_shared_capabilities(session, row.tenant_id, values.get("capabilities", row.capabilities))
            if _published_template(row):
                status = "published"
            else:
                require_permission(principal, "agents.request_team_template")
                status, action = "pending", "publish"
        elif visibility == "team":
            if row.status == "published" and status != "published":
                raise HTTPException(409, "请提交删除申请")
            validate_shared_capabilities(session, row.tenant_id, values.get("capabilities", row.capabilities))
            if row.status != "published":
                require_permission(principal, "agents.share")
                status, action = "pending", "publish"
        elif row.status == "published" and status == "draft":
            reject_member_change(session, row, principal)
        if status == "draft":
            cancel_publication(session, principal, "agent", row.id)
        if values.get("model", {}).get("provider_id"):
            values.update(model=_bound_model(session, row.tenant_id, values["model"]), model_secret=None)
        else:
            values.update(_secret_update(row, payload))
        values.update(status=status, version=row.version + 1, updated_at=now())
        for key, value in values.items():
            setattr(row, key, value)
        if payload.capabilities is not None and "skills" in payload.capabilities.model_fields_set:
            ids = lock_selectable_skill_ids(session, principal, payload.capabilities.skills)
            sync_agent_skill_bindings(session, row, ids)
        approval = submit(session, principal, "agent", row.id, row.name, action) if action else None
        creators = usernames_by_id(session, principal.tenant_id, [row.owner_id])
        session.commit()
        return _detail(row, principal, creators.get(row.owner_id), approval)


@router.delete("/{agent_id}", status_code=204, responses={202: {"description": "已提交删除申请"}})
def delete_agent(agent_id: str, request: Request, principal: Writer, version: Annotated[Version, Query()],
                 expected_mode: DeleteMode | None = None):
    from app.expert_teams.references import reject_member_change

    with _db(request).session() as session:
        lock_sharing(session, principal.tenant_id)
        row = _record(session, principal, agent_id, lock=True)
        approval = pending_for(session, principal.tenant_id, "agent", row.id)
        if approval is not None and approval.action == "publish":
            if not withdraw_approval_id(approval, principal):
                raise HTTPException(403, "当前账号无权撤消此申请")
            mode = "direct"
        else:
            mode = _delete_mode(row, principal)
            if mode is None:
                raise HTTPException(403, "当前角色无权删除此智能体")
            if approval is not None:
                raise HTTPException(409, "待审核期间仅可撤消申请")
        if row.version != version:
            raise _conflict()
        check_delete_mode(mode, expected_mode)
        reject_member_change(session, row, principal)
        if mode == "approval":
            submit(session, principal, "agent", row.id, row.name, "delete")
            status = 202
        else:
            cancel_publication(session, principal, "agent", row.id)
            session.delete(row)
            status = 204
        session.commit()
        return Response(status_code=status)


def _copy_agent(session, principal, source, payload, visibility, *, direct=False):
    protect_pending_request(session, principal, "agent", source.id)
    if source.version != payload.version:
        raise _conflict()
    values = _patch(source, _dump(payload, partial=True))
    defaults = {key: getattr(source, key) for key in ("name", "description", "runtime", "tags", *CONFIG_FIELDS)}
    return _insert(session, principal, defaults | values | {"visibility": visibility, "status": "published"},
                   payload, direct=direct)


@router.post("/{agent_id}/instantiate", response_model=Detail, status_code=201)
def instantiate_template(agent_id: str, request: Request, payload: Instantiate, principal: Writer):
    with _db(request).session() as session:
        lock_sharing(session, principal.tenant_id)
        source = _record(session, principal, agent_id, lock=True)
        if source.visibility not in TEMPLATE_VISIBILITIES or source.status in ("pending", "rejected"):
            raise HTTPException(409, "请选择可用的模板")
        return _copy_agent(session, principal, source, payload, payload.visibility or "private", direct=payload.direct)


@router.post("/{agent_id}/save-template", response_model=Detail, status_code=201)
def save_agent_template(agent_id: str, request: Request, payload: EditFields, principal: Writer):
    with _db(request).session() as session:
        lock_sharing(session, principal.tenant_id)
        source = _record(session, principal, agent_id, lock=True)
        if source.visibility in TEMPLATE_VISIBILITIES:
            raise HTTPException(409, "请选择智能体作为来源")
        return _copy_agent(session, principal, source, payload, "private_template")


@router.post("/{agent_id}/publish-template", response_model=Detail, status_code=201)
def publish_team_template(agent_id: str, request: Request, payload: PublishTemplate, principal: Writer):
    with _db(request).session() as session:
        lock_sharing(session, principal.tenant_id)
        source = _record(session, principal, agent_id, lock=True)
        if source.visibility != "private_template" or source.owner_id != principal.user_id:
            raise HTTPException(409, "只能从自己的个人模板创建团队版")
        return _copy_agent(session, principal, source, payload, "template", direct=payload.direct)


@router.post("/{agent_id}/share", response_model=Detail, status_code=201)
def share_agent(agent_id: str, request: Request, payload: Instantiate, principal: Writer):
    require_permission(principal, "agents.create_team" if payload.direct else "agents.share")
    with _db(request).session() as session:
        lock_sharing(session, principal.tenant_id)
        source = _record(session, principal, agent_id, lock=True)
        if source.owner_id != principal.user_id or source.visibility != "private" or source.status != "published":
            raise HTTPException(409, "只能共享自己已发布的个人智能体")
        return _copy_agent(session, principal, source, payload, "team", direct=payload.direct)


def apply_agent_decision(session, approval, approved):
    from app.expert_teams.references import reject_member_change

    row = session.get(AgentRecord, approval.target_id)
    if row is None or row.tenant_id != approval.tenant_id:
        raise HTTPException(409, "智能体已不存在")
    if approval.action == "publish":
        if row.status != "pending":
            raise HTTPException(409, "智能体当前不等待发布")
        if approved and row.visibility in ("team", "template"):
            validate_shared_capabilities(session, row.tenant_id, row.capabilities)
        row.status = "published" if approved else "rejected"
    elif approval.action == "delete":
        if approved:
            reject_member_change(session, row)
            session.delete(row)
        return
    else:
        raise HTTPException(409, "团队版取消共享已并入删除，请重新提交删除申请")
    row.version += 1
