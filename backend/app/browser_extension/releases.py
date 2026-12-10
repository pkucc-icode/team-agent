"""Tenant-specific published browser extension packages backed by completed uploads."""

from contextlib import suppress
from copy import copy
from datetime import datetime, timezone
from functools import lru_cache
from io import BytesIO
import json
from pathlib import Path, PurePosixPath
import re
from shutil import copyfileobj
from tempfile import TemporaryFile
from uuid import UUID, uuid4
from zipfile import BadZipFile, ZIP_DEFLATED, ZipFile

from fastapi import APIRouter, Depends, HTTPException, Request, Response
from fastapi.responses import StreamingResponse
from pydantic import BaseModel, ConfigDict, Field
from sqlalchemy import DateTime, ForeignKey, Integer, String, Uuid, select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Mapped, mapped_column

from app.db import Base
from app.identity import Principal, require
from app.identity.models import Tenant
from app.uploads.service import MAX_SIZE, owned_upload

PUBLISH_PERMISSION = "connectors.browser.publish"
ASSETS = Path(__file__).with_name("assets")
BUILTIN_VERSION = json.loads((ASSETS / "manifest.json").read_text(encoding="utf-8"))["version"]
BUILTIN_PATCH = int(BUILTIN_VERSION.rsplit(".", 1)[1])
router = APIRouter(prefix="/connectors/browser-extension", tags=["browser extension"])


class BrowserRelease(Base):
    __tablename__ = "browser_extension_releases"

    tenant_id: Mapped[str] = mapped_column(ForeignKey("identity_tenants.id"), primary_key=True)
    patch: Mapped[int] = mapped_column(Integer, primary_key=True)
    upload_id: Mapped[UUID] = mapped_column(Uuid, unique=True)
    object_key: Mapped[str] = mapped_column(String(256))
    size: Mapped[int] = mapped_column(Integer)
    description: Mapped[str] = mapped_column(String(2000))
    published_at: Mapped[datetime] = mapped_column(DateTime(timezone=True))


class PublishRelease(BaseModel):
    model_config = ConfigDict(extra="forbid")
    upload_id: UUID
    version: str = Field(pattern=r"^1\.0\.(0|[1-9][0-9]{0,4})$")
    description: str = Field(default="", max_length=2000)


def database(request):
    db = request.app.state.db
    if not db.available:
        raise HTTPException(503, "连接器数据库暂时不可用")
    return db


def object_store(request):
    store = request.app.state.store
    if not store.available:
        raise HTTPException(503, "扩展包存储暂时不可用")
    return store


@lru_cache(maxsize=1)
def bundled_archive():
    output = BytesIO()
    with ZipFile(output, "w", ZIP_DEFLATED) as archive:
        for file in sorted(ASSETS.iterdir()):
            if file.is_file():
                archive.write(file, file.name)
    return output.getvalue()


def inspect_archive(file):
    try:
        with ZipFile(file) as archive:
            if sum(info.file_size for info in archive.infolist()) > MAX_SIZE:
                raise ValueError
            if any(PurePosixPath(info.filename).is_absolute() or ".." in PurePosixPath(info.filename).parts
                   or "\\" in info.filename or info.flag_bits & 1 for info in archive.infolist()):
                raise ValueError
            info = archive.getinfo("manifest.json")
            if info.file_size > 256 * 1024:
                raise ValueError
            manifest = json.loads(archive.read(info))
            if (not isinstance(manifest, dict) or manifest.get("manifest_version") != 3
                    or not isinstance(manifest.get("version"), str)
                    or not re.fullmatch(r"[0-9]+(?:\.[0-9]+){0,3}", manifest["version"])):
                raise ValueError
            return manifest["version"]
    except (BadZipFile, KeyError, ValueError, UnicodeError, RuntimeError, NotImplementedError):
        raise HTTPException(422, "请上传根目录包含有效 Manifest V3 manifest.json 的 ZIP 扩展包") from None


def put_release_archive(store, source, target_key, version):
    try:
        with TemporaryFile() as output, ZipFile(source) as original:
            with ZipFile(output, "w") as archive:
                for info in original.infolist():
                    if info.filename == "manifest.json":
                        manifest = json.loads(original.read(info))
                        manifest["version"] = version
                        archive.writestr(copy(info), json.dumps(manifest, ensure_ascii=False))
                    elif info.is_dir():
                        archive.writestr(copy(info), b"")
                    else:
                        with original.open(info) as content, archive.open(copy(info), "w") as dest:
                            copyfileobj(content, dest, 1024 * 1024)
            size = output.tell()
            output.seek(0)
            store._client.put_object(store.bucket, target_key, output, size, content_type="application/zip")
            return size
    except (BadZipFile, NotImplementedError, RuntimeError):
        raise HTTPException(422, "扩展包内有成员损坏或使用了不支持的压缩格式") from None


def latest(db, tenant_id):
    return db.scalar(select(BrowserRelease).where(BrowserRelease.tenant_id == tenant_id, BrowserRelease.patch >= BUILTIN_PATCH)
                     .order_by(BrowserRelease.patch.desc()).limit(1))


def version_of(row):
    return f"1.0.{row.patch}" if row else BUILTIN_VERSION


def metadata(row, principal):
    patch = max(row.patch, BUILTIN_PATCH) if row else BUILTIN_PATCH
    return {
        "version": version_of(row),
        "next_version": f"1.0.{patch + 1}" if patch < 65535 else None,
        "description": row.description if row else "内置浏览器扩展",
        "published_at": row.published_at.isoformat() if row else None,
        "can_publish": principal.allows(PUBLISH_PERMISSION) and principal.allows("uploads.write"),
    }


@router.get("")
def release_status(request: Request, principal: Principal = Depends(require())):
    with database(request).session() as db:
        return metadata(latest(db, principal.tenant_id), principal)


@router.get("/download")
def download_release(request: Request, principal: Principal = Depends(require())):
    with database(request).session() as db:
        row = latest(db, principal.tenant_id)
        version = version_of(row)
        headers = {"Content-Disposition": f'attachment; filename="team-agent-browser-{version}.zip"',
                   "X-Content-Type-Options": "nosniff"}
        if row is None:
            return Response(bundled_archive(), media_type="application/zip", headers=headers)
        key = row.object_key
        headers["Content-Length"] = str(row.size)
    store = object_store(request)
    response = store._client.get_object(store.bucket, key)

    def body():
        try:
            yield from response.stream(1024 * 1024)
        finally:
            response.close()
            response.release_conn()

    return StreamingResponse(body(), media_type="application/zip", headers=headers)


@router.post("/releases", status_code=201)
def publish_release(request: Request, payload: PublishRelease, principal: Principal = Depends(require(PUBLISH_PERMISSION))):
    if not principal.allows("uploads.write"):
        raise HTTPException(403, "当前账号无上传文件权限")
    store = object_store(request)
    db = database(request)
    with db.session() as session:
        upload = owned_upload(session, payload.upload_id, principal, shared_only=True)
        if upload.status != "completed" or not upload.name.lower().endswith(".zip"):
            raise HTTPException(422, "请选择已上传完成的 ZIP 扩展包")
        key, size = upload.object_key, upload.size
        existing = release_for_upload(session, principal.tenant_id, payload.upload_id)
        current = latest(session, principal.tenant_id)
        if existing is not None:
            return metadata(current, principal)
        expected_patch(current, payload.version)

    staged_key = None
    try:
        with TemporaryFile() as file:
            response = store._client.get_object(store.bucket, key)
            try:
                for chunk in response.stream(1024 * 1024):
                    file.write(chunk)
            finally:
                response.close()
                response.release_conn()
            actual_version = inspect_archive(file)
            if actual_version != payload.version:
                candidate_key = f"browser-releases/{uuid4().hex}.zip"
                size = put_release_archive(store, file, candidate_key, payload.version)
                staged_key = candidate_key

        with db.session() as session, session.begin():
            session.scalar(select(Tenant.id).where(Tenant.id == principal.tenant_id).with_for_update())
            upload = owned_upload(session, payload.upload_id, principal, lock=True, shared_only=True)
            if upload.status != "completed" or upload.object_key != key:
                raise HTTPException(409, "上传记录已变更，请重新选择")
            current = latest(session, principal.tenant_id)
            if release_for_upload(session, principal.tenant_id, payload.upload_id) is not None:
                if staged_key:
                    with suppress(Exception):
                        store._client.remove_object(store.bucket, staged_key)
                return metadata(current, principal)
            patch = expected_patch(current, payload.version)
            row = BrowserRelease(tenant_id=principal.tenant_id, patch=patch, upload_id=payload.upload_id,
                                 object_key=staged_key or key, size=size, description=payload.description.strip(),
                                 published_at=datetime.now(timezone.utc))
            session.add(row)
            return metadata(row, principal)
    except (HTTPException, IntegrityError):
        if staged_key:
            with suppress(Exception):
                store._client.remove_object(store.bucket, staged_key)
        raise


def release_for_upload(session, tenant_id, upload_id):
    return session.scalar(select(BrowserRelease).where(
        BrowserRelease.tenant_id == tenant_id, BrowserRelease.upload_id == upload_id,
    ))


def expected_patch(current, version):
    patch = (max(current.patch, BUILTIN_PATCH) if current else BUILTIN_PATCH) + 1
    if patch > 65535:
        raise HTTPException(409, "当前扩展版本已到达 Chrome 支持的上限")
    if version != f"1.0.{patch}":
        raise HTTPException(409, f"版本已变更，请刷新后上传 1.0.{patch}")
    return patch
