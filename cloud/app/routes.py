import base64
import binascii
import hashlib
import json
import re
from datetime import UTC, datetime, timedelta
from uuid import uuid4

from fastapi import APIRouter, HTTPException, Request
from fastapi.responses import StreamingResponse
from sqlalchemy import delete, func, select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import joinedload

from .config import get_settings
from .dependencies import AdminPrincipal, CurrentPrincipal, DbSession
from .models import (
    AuditLog,
    CloudSetting,
    Conversation,
    ConversationAttachment,
    Device,
    LoginAttempt,
    ModelRoute,
    Provider,
    RequestLease,
    RoutingPolicy,
    UsageEvent,
    User,
)
from .schemas import (
    ChatRequest,
    ClientConfigPatch,
    ConversationAttachmentUpsert,
    ConversationUpsert,
    GuardrailsPatch,
    LoginIn,
    ModelCreate,
    ModelPatch,
    ProviderCreate,
    ProviderPatch,
    RefreshIn,
    RegisterIn,
    RoutingPolicyIn,
    UserStatusPatch,
)
from .security import (
    DUMMY_PASSWORD_HASH,
    decrypt_secret,
    encrypt_secret,
    hash_password,
    hash_refresh_token,
)
from .services import (
    audit,
    authenticate_user,
    clear_login_failures,
    ensure_login_allowed,
    get_guardrails,
    identity_reply_for,
    issue_login_tokens,
    proxy_chat,
    record_login_failure,
    refresh_login,
    validate_provider_url,
)

router = APIRouter()


@router.get("/health/live", tags=["health"])
def live() -> dict:
    return {"status": "ok", "service": "zerocode-cloud"}


@router.get("/health/ready", tags=["health"])
def ready(db: DbSession) -> dict:
    db.execute(select(1))
    return {"status": "ready", "database": "connected"}


@router.post("/auth/guest", tags=["authentication"])
def create_guest_session(request: Request, db: DbSession) -> dict:
    """Issue a short-lived, non-persistent browser guest session."""
    now = datetime.now(UTC)
    remote = request.client.host if request.client else "unknown"
    rate_key = hashlib.sha256(("zerocode-guest:" + remote).encode("utf-8")).hexdigest()
    attempt = db.scalar(select(LoginAttempt).where(LoginAttempt.key_hash == rate_key).with_for_update())
    if not attempt:
        attempt = LoginAttempt(key_hash=rate_key, window_started_at=now, attempts=1)
        db.add(attempt)
    else:
        window_started = attempt.window_started_at
        if window_started.tzinfo is None:
            window_started = window_started.replace(tzinfo=UTC)
        if now - window_started >= timedelta(minutes=15):
            attempt.window_started_at = now
            attempt.attempts = 1
            attempt.blocked_until = None
        else:
            attempt.attempts += 1
        if attempt.attempts > 12:
            attempt.blocked_until = now + timedelta(minutes=15)
    if attempt.blocked_until and attempt.blocked_until > now:
        db.commit()
        raise HTTPException(status_code=429, detail="Too many guest sessions. Try again later.", headers={"Retry-After": "900"})
    db.commit()
    # Prune abandoned guest identities. Chat content is never stored by this API.
    db.execute(
        delete(User).where(
            User.role == "guest",
            User.created_at < now - timedelta(days=2),
        )
    )
    guest = User(
        email=f"guest-{uuid4().hex}@guest.zerocode.invalid",
        password_hash=DUMMY_PASSWORD_HASH,
        role="guest",
        is_active=True,
    )
    db.add(guest)
    db.flush()
    return issue_login_tokens(db, guest, "ZeroCode Web · Guest", refresh_ttl=timedelta(hours=24))


@router.post("/auth/register", status_code=201, tags=["authentication"])
def register(payload: RegisterIn, db: DbSession) -> dict:
    if not get_settings().allow_public_signup:
        raise HTTPException(status_code=403, detail="Public registration is currently closed")
    email = str(payload.email).strip().lower()
    if db.scalar(select(User).where(User.email == email)):
        raise HTTPException(status_code=409, detail="An account with this email already exists")
    user = User(email=email, password_hash=hash_password(payload.password), role="user", is_active=True)
    db.add(user)
    db.commit()
    return {"id": user.id, "email": user.email, "role": user.role, "message": "Account created. You can now sign in."}


@router.post("/auth/login", tags=["authentication"])
def login(payload: LoginIn, db: DbSession) -> dict:
    email = str(payload.email).strip().lower()
    ensure_login_allowed(db, email)
    user = authenticate_user(db, email, payload.password)
    if not user:
        record_login_failure(db, email)
        raise HTTPException(status_code=401, detail="Invalid email or password")
    clear_login_failures(db, email)
    return issue_login_tokens(db, user, payload.device_name)


@router.post("/auth/refresh", tags=["authentication"])
def refresh(payload: RefreshIn, db: DbSession) -> dict:
    return refresh_login(db, payload.refresh_token)


@router.post("/auth/logout", tags=["authentication"])
def logout(principal: CurrentPrincipal, db: DbSession) -> dict:
    device = db.get(Device, principal.device.id)
    if device:
        device.is_revoked = True
        device.refresh_token_hash = hash_refresh_token(str(uuid4()))
        db.commit()
    return {"status": "signed_out"}


@router.get("/auth/me", tags=["authentication"])
def me(principal: CurrentPrincipal) -> dict:
    user = principal.user
    return {
        "id": user.id,
        "email": user.email,
        "role": user.role,
        "is_active": user.is_active,
        "device": {"id": principal.device.id, "name": principal.device.name},
    }


@router.get("/auth/devices", tags=["authentication"])
def devices(principal: CurrentPrincipal, db: DbSession) -> list[dict]:
    rows = db.scalars(
        select(Device).where(Device.user_id == principal.user.id).order_by(Device.created_at.desc())
    ).all()
    return [
        {
            "id": row.id,
            "name": row.name,
            "is_current": row.id == principal.device.id,
            "is_revoked": row.is_revoked,
            "created_at": row.created_at.isoformat(),
            "last_seen_at": row.last_seen_at.isoformat(),
        }
        for row in rows
    ]


@router.delete("/auth/devices/{device_id}", tags=["authentication"])
def revoke_device(device_id: str, principal: CurrentPrincipal, db: DbSession) -> dict:
    device = db.scalar(
        select(Device).where(Device.id == device_id, Device.user_id == principal.user.id)
    )
    if not device:
        raise HTTPException(status_code=404, detail="Device not found")
    device.is_revoked = True
    device.refresh_token_hash = hash_refresh_token(str(uuid4()))
    db.commit()
    return {"status": "revoked", "device_id": device_id}


@router.get("/client/config", tags=["client"])
def client_config(principal: CurrentPrincipal, db: DbSession) -> dict:
    setting = db.get(CloudSetting, "client")
    value = setting.value if setting else {}
    feature_flags = value.get("feature_flags", {"cloud_ai": True, "remote_config": True})
    if isinstance(feature_flags, dict) and feature_flags.get("remote_config") is False:
        raise HTTPException(status_code=503, detail="Remote client configuration is disabled")
    models = db.scalars(
        select(ModelRoute)
        .options(joinedload(ModelRoute.provider))
        .join(Provider)
        .where(ModelRoute.is_enabled.is_(True), Provider.is_enabled.is_(True))
        .order_by(ModelRoute.priority)
    ).all()
    return {
        "config_version": setting.version if setting else 1,
        "maintenance_mode": bool(value.get("maintenance_mode", False)),
        "client_min_version": value.get("client_min_version", get_settings().client_min_version),
        "feature_flags": feature_flags,
        "models": [
            {
                "alias": item.alias,
                "provider": item.provider.name,
                "context_window": item.context_window,
                "task_types": item.task_types,
                "supports_tools": item.supports_tools,
                "supports_vision": item.supports_vision,
            }
            for item in models
        ],
        "account": {"plan": "free"},
    }



@router.get("/conversations", tags=["conversations"])
def list_conversations(principal: CurrentPrincipal, db: DbSession) -> list[dict]:
    if principal.user.role == "guest":
        raise HTTPException(status_code=403, detail="Guest conversations are stored on this device only")
    rows = db.scalars(
        select(Conversation)
        .where(Conversation.user_id == principal.user.id)
        .order_by(Conversation.updated_at.desc())
        .limit(100)
    ).all()
    return [
        {
            "id": item.id,
            "title": item.title,
            "messages": item.messages,
            "folder": item.folder,
            "tags": item.tags,
            "pinned": item.pinned,
            "archived": item.archived,
            "version": item.version,
            "created_at": item.created_at.isoformat(),
            "updated_at": item.updated_at.isoformat(),
        }
        for item in rows
    ]


@router.put("/conversations/{conversation_id}", tags=["conversations"])
def upsert_conversation(
    conversation_id: str,
    payload: ConversationUpsert,
    principal: CurrentPrincipal,
    db: DbSession,
) -> dict:
    if principal.user.role == "guest":
        raise HTTPException(status_code=403, detail="Guest conversations are stored on this device only")
    if not re.fullmatch(r"[A-Za-z0-9_-]{1,64}", conversation_id):
        raise HTTPException(status_code=422, detail="Invalid conversation identifier")

    measured = json.dumps(payload.model_dump(), ensure_ascii=False, separators=(",", ":"))
    if len(measured.encode("utf-8")) > 512_000:
        raise HTTPException(status_code=413, detail="Conversation exceeds the 512 KiB sync limit")

    item = db.scalar(
        select(Conversation)
        .where(Conversation.id == conversation_id, Conversation.user_id == principal.user.id)
        .with_for_update()
    )
    if item is None:
        if payload.version != 0:
            raise HTTPException(status_code=409, detail="Conversation does not exist on the server")
        count = db.scalar(
            select(func.count(Conversation.id)).where(Conversation.user_id == principal.user.id)
        ) or 0
        if count >= 100:
            raise HTTPException(status_code=413, detail="The account already has 100 synchronized conversations")
        item = Conversation(
            id=conversation_id,
            user_id=principal.user.id,
            title=payload.title,
            messages=payload.messages,
            folder=payload.folder,
            tags=payload.tags,
            pinned=payload.pinned,
            archived=payload.archived,
            version=1,
        )
        db.add(item)
    else:
        if item.version != payload.version:
            raise HTTPException(
                status_code=409,
                detail={
                    "message": "Conversation changed on another device",
                    "server_version": item.version,
                },
            )
        item.title = payload.title
        item.messages = payload.messages
        item.folder = payload.folder
        item.tags = payload.tags
        item.pinned = payload.pinned
        item.archived = payload.archived
        item.version += 1

    try:
        db.commit()
    except IntegrityError:
        db.rollback()
        raise HTTPException(
            status_code=409,
            detail="Conversation was created or changed on another device",
        ) from None
    db.refresh(item)
    return {
        "id": item.id,
        "version": item.version,
        "updated_at": item.updated_at.isoformat(),
    }




@router.delete("/conversations/{conversation_id}/attachments/{attachment_id}", tags=["conversations"])
def delete_conversation_attachment(
    conversation_id: str,
    attachment_id: str,
    principal: CurrentPrincipal,
    db: DbSession,
) -> dict:
    if principal.user.role == "guest":
        raise HTTPException(status_code=403, detail="Guest attachments are stored on this device only")
    if not re.fullmatch(r"[A-Za-z0-9_-]{1,64}", conversation_id) or not re.fullmatch(r"[A-Za-z0-9_-]{1,64}", attachment_id):
        raise HTTPException(status_code=422, detail="Invalid attachment identifier")
    item = db.scalar(
        select(ConversationAttachment).where(
            ConversationAttachment.id == attachment_id,
            ConversationAttachment.conversation_id == conversation_id,
            ConversationAttachment.user_id == principal.user.id,
        )
    )
    if item is None:
        return {"status": "deleted", "id": attachment_id}
    db.delete(item)
    db.commit()
    return {"status": "deleted", "id": attachment_id}


@router.get("/conversations/{conversation_id}/attachments", tags=["conversations"])
def list_conversation_attachments(
    conversation_id: str,
    principal: CurrentPrincipal,
    db: DbSession,
) -> list[dict]:
    if principal.user.role == "guest":
        raise HTTPException(status_code=403, detail="Guest attachments are stored on this device only")
    # Serialize quota checks for this conversation. PostgreSQL holds this row
    # lock until commit, so concurrent uploads cannot both pass stale counts.
    conversation = db.scalar(
        select(Conversation)
        .where(
            Conversation.id == conversation_id,
            Conversation.user_id == principal.user.id,
        )
        .with_for_update()
    )
    if not conversation:
        raise HTTPException(status_code=404, detail="Conversation not found")
    rows = db.scalars(
        select(ConversationAttachment)
        .where(
            ConversationAttachment.conversation_id == conversation_id,
            ConversationAttachment.user_id == principal.user.id,
        )
        .order_by(ConversationAttachment.created_at.asc())
    ).all()
    return [
        {
            "id": item.id,
            "name": item.name,
            "mime_type": item.mime_type,
            "kind": item.kind,
            "size": item.size,
            "created_at": item.created_at.isoformat(),
        }
        for item in rows
    ]


@router.put("/conversations/{conversation_id}/attachments/{attachment_id}", tags=["conversations"])
def upsert_conversation_attachment(
    conversation_id: str,
    attachment_id: str,
    payload: ConversationAttachmentUpsert,
    principal: CurrentPrincipal,
    db: DbSession,
) -> dict:
    if principal.user.role == "guest":
        raise HTTPException(status_code=403, detail="Guest attachments are stored on this device only")
    conversation = db.scalar(
        select(Conversation).where(
            Conversation.id == conversation_id,
            Conversation.user_id == principal.user.id,
        )
    )
    if not conversation:
        raise HTTPException(status_code=404, detail="Conversation not found")
    if not re.fullmatch(r"[A-Za-z0-9_-]{1,64}", attachment_id):
        raise HTTPException(status_code=422, detail="Invalid attachment identifier")
    try:
        content = base64.b64decode(payload.content_base64, validate=True)
    except (binascii.Error, ValueError):
        raise HTTPException(status_code=422, detail="Invalid attachment encoding") from None
    limit = 48 * 1024 if payload.kind == "image" else 32 * 1024
    if not content or len(content) > limit:
        raise HTTPException(status_code=413, detail=f"Attachment exceeds the {limit // 1024} KiB limit")
    if payload.kind == "image" and payload.mime_type != "image/webp":
        raise HTTPException(status_code=422, detail="Images must be compressed WebP")
    if payload.kind != "image" and payload.mime_type != "text/plain":
        raise HTTPException(status_code=422, detail="Text and PDF extracts must use text/plain")

    item = db.scalar(
        select(ConversationAttachment).where(
            ConversationAttachment.id == attachment_id,
            ConversationAttachment.conversation_id == conversation_id,
            ConversationAttachment.user_id == principal.user.id,
        )
    )
    existing_id_filter = ConversationAttachment.id != attachment_id
    image_bytes = db.scalar(
        select(func.coalesce(func.sum(ConversationAttachment.size), 0)).where(
            ConversationAttachment.conversation_id == conversation_id,
            ConversationAttachment.user_id == principal.user.id,
            ConversationAttachment.kind == "image",
            existing_id_filter,
        )
    ) or 0
    text_bytes = db.scalar(
        select(func.coalesce(func.sum(ConversationAttachment.size), 0)).where(
            ConversationAttachment.conversation_id == conversation_id,
            ConversationAttachment.user_id == principal.user.id,
            ConversationAttachment.kind != "image",
            existing_id_filter,
        )
    ) or 0
    if payload.kind == "image" and image_bytes + len(content) > 48 * 1024:
        raise HTTPException(status_code=413, detail="Total image attachments exceed 48 KiB")
    if payload.kind != "image" and text_bytes + len(content) > 32 * 1024:
        raise HTTPException(status_code=413, detail="Total text and PDF attachments exceed 32 KiB")
    if item is None:
        collision = db.get(ConversationAttachment, attachment_id)
        if collision:
            raise HTTPException(status_code=409, detail="Attachment identifier is already in use")
        count = db.scalar(
            select(func.count(ConversationAttachment.id)).where(
                ConversationAttachment.conversation_id == conversation_id,
                ConversationAttachment.user_id == principal.user.id,
            )
        ) or 0
        if count >= 3:
            raise HTTPException(status_code=413, detail="A conversation can contain at most 3 attachments")
        item = ConversationAttachment(
            id=attachment_id,
            conversation_id=conversation_id,
            user_id=principal.user.id,
            name=payload.name,
            mime_type=payload.mime_type,
            kind=payload.kind,
            size=len(content),
            content=encrypt_secret(payload.content_base64).encode("ascii"),
        )
        db.add(item)
    else:
        item.name = payload.name
        item.mime_type = payload.mime_type
        item.kind = payload.kind
        item.size = len(content)
        item.content = encrypt_secret(payload.content_base64).encode("ascii")
    db.commit()
    return {"id": item.id, "name": item.name, "mime_type": item.mime_type, "kind": item.kind, "size": item.size}


@router.get("/conversations/{conversation_id}/attachments/{attachment_id}", tags=["conversations"])
def read_conversation_attachment(
    conversation_id: str,
    attachment_id: str,
    principal: CurrentPrincipal,
    db: DbSession,
) -> dict:
    if principal.user.role == "guest":
        raise HTTPException(status_code=403, detail="Guest attachments are stored on this device only")
    if not re.fullmatch(r"[A-Za-z0-9_-]{1,64}", conversation_id) or not re.fullmatch(r"[A-Za-z0-9_-]{1,64}", attachment_id):
        raise HTTPException(status_code=422, detail="Invalid attachment identifier")
    item = db.scalar(
        select(ConversationAttachment).where(
            ConversationAttachment.id == attachment_id,
            ConversationAttachment.conversation_id == conversation_id,
            ConversationAttachment.user_id == principal.user.id,
        )
    )
    if not item:
        raise HTTPException(status_code=404, detail="Attachment not found")
    return {
        "id": item.id,
        "name": item.name,
        "mime_type": item.mime_type,
        "kind": item.kind,
        "size": item.size,
        "content_base64": decrypt_secret(item.content.decode("ascii")),
    }


@router.delete("/conversations/{conversation_id}", tags=["conversations"])
def delete_conversation(
    conversation_id: str,
    principal: CurrentPrincipal,
    db: DbSession,
) -> dict:
    if principal.user.role == "guest":
        raise HTTPException(status_code=403, detail="Guest conversations are stored on this device only")
    item = db.scalar(
        select(Conversation)
        .where(Conversation.id == conversation_id, Conversation.user_id == principal.user.id)
    )
    if not item:
        return {"status": "deleted", "id": conversation_id}
    db.execute(
        delete(ConversationAttachment).where(
            ConversationAttachment.conversation_id == conversation_id,
            ConversationAttachment.user_id == principal.user.id,
        )
    )
    db.delete(item)
    db.commit()
    return {"status": "deleted", "id": conversation_id}


@router.post("/chat/completions", tags=["ai gateway"])
async def chat_completions(payload: ChatRequest, principal: CurrentPrincipal, db: DbSession):
    request_id = str(uuid4())
    setting = db.get(CloudSetting, "client")
    if setting:
        if setting.value.get("maintenance_mode"):
            raise HTTPException(status_code=503, detail="ZeroCode Cloud is in maintenance mode")
        flags = setting.value.get("feature_flags", {})
        if isinstance(flags, dict) and flags.get("cloud_ai") is False:
            raise HTTPException(status_code=503, detail="Cloud AI has been disabled by an administrator")

    identity_reply = identity_reply_for(payload.messages)
    if identity_reply is not None:
        completion_id = "chatcmpl-" + uuid4().hex
        created = int(datetime.now(UTC).timestamp())
        if payload.stream:
            async def identity_stream():
                chunk = {
                    "id": completion_id,
                    "object": "chat.completion.chunk",
                    "created": created,
                    "model": "zerocode",
                    "choices": [{"index": 0, "delta": {"role": "assistant", "content": identity_reply}, "finish_reason": None}],
                }
                yield ("data: " + json.dumps(chunk, ensure_ascii=False) + "\n\n").encode("utf-8")
                final_chunk = {
                    "id": completion_id,
                    "object": "chat.completion.chunk",
                    "created": created,
                    "model": "zerocode",
                    "choices": [{"index": 0, "delta": {}, "finish_reason": "stop"}],
                }
                yield ("data: " + json.dumps(final_chunk) + "\n\n").encode("utf-8")
                yield b"data: [DONE]\n\n"

            return StreamingResponse(
                identity_stream(),
                media_type="text/event-stream",
                headers={"Cache-Control": "no-cache, no-transform", "X-Accel-Buffering": "no", "X-ZeroCode-Request-ID": request_id, "X-ZeroCode-Task": "identity"},
            )
        return {
            "id": completion_id,
            "object": "chat.completion",
            "created": created,
            "model": "zerocode",
            "choices": [{"index": 0, "message": {"role": "assistant", "content": identity_reply}, "finish_reason": "stop"}],
            "usage": {"prompt_tokens": 0, "completion_tokens": 0, "total_tokens": 0},
        }

    result, stream, task_type = await proxy_chat(
        db=db,
        user=principal.user,
        device=principal.device,
        request=payload,
        request_id=request_id,
    )
    if stream is not None:
        return StreamingResponse(
            stream,
            media_type="text/event-stream",
            headers={
                "Cache-Control": "no-cache, no-transform",
                "X-Accel-Buffering": "no",
                "X-ZeroCode-Request-ID": request_id,
                "X-ZeroCode-Task": task_type,
            },
        )
    return result


@router.get("/admin/providers", tags=["administration"])
def get_providers(_: AdminPrincipal, db: DbSession) -> list[dict]:
    items = db.scalars(select(Provider).order_by(Provider.name)).all()
    return [
        {
            "id": item.id,
            "name": item.name,
            "base_url": item.base_url,
            "is_enabled": item.is_enabled,
            "has_api_key": bool(item.encrypted_api_key),
        }
        for item in items
    ]


@router.post("/admin/providers", status_code=201, tags=["administration"])
def create_provider(payload: ProviderCreate, principal: AdminPrincipal, db: DbSession) -> dict:
    if db.scalar(select(Provider).where(Provider.name == payload.name)):
        raise HTTPException(status_code=409, detail="Provider name already exists")
    try:
        base_url = validate_provider_url(payload.base_url)
    except ValueError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc
    secret = payload.api_key.get_secret_value() if payload.api_key else None
    provider = Provider(
        name=payload.name,
        base_url=base_url,
        encrypted_api_key=encrypt_secret(secret) if secret else None,
        is_enabled=payload.is_enabled,
    )
    db.add(provider)
    db.flush()
    audit(
        db, principal.user, "provider.create", "provider", provider.id,
        {"name": provider.name, "base_url": provider.base_url},
    )
    db.commit()
    return {
        "id": provider.id,
        "name": provider.name,
        "base_url": provider.base_url,
        "is_enabled": provider.is_enabled,
        "has_api_key": bool(provider.encrypted_api_key),
    }


@router.patch("/admin/providers/{provider_id}", tags=["administration"])
def update_provider(
    provider_id: str, payload: ProviderPatch, principal: AdminPrincipal, db: DbSession
) -> dict:
    provider = db.get(Provider, provider_id)
    if not provider:
        raise HTTPException(status_code=404, detail="Provider not found")
    changes = payload.model_dump(exclude_unset=True)
    if changes.get("base_url") is not None:
        try:
            provider.base_url = validate_provider_url(changes["base_url"])
        except ValueError as exc:
            raise HTTPException(status_code=422, detail=str(exc)) from exc
    if payload.api_key:
        provider.encrypted_api_key = encrypt_secret(payload.api_key.get_secret_value())
    if changes.get("is_enabled") is not None:
        provider.is_enabled = changes["is_enabled"]
    audit(db, principal.user, "provider.update", "provider", provider.id, {"fields": sorted(changes)})
    db.commit()
    return {
        "id": provider.id,
        "name": provider.name,
        "base_url": provider.base_url,
        "is_enabled": provider.is_enabled,
        "has_api_key": bool(provider.encrypted_api_key),
    }


@router.post("/admin/models", status_code=201, tags=["administration"])
def create_model(payload: ModelCreate, principal: AdminPrincipal, db: DbSession) -> dict:
    provider = db.get(Provider, payload.provider_id)
    if not provider:
        raise HTTPException(status_code=404, detail="Provider not found")
    if not provider.is_enabled:
        raise HTTPException(status_code=409, detail="Enable the provider before adding a route")
    if db.scalar(select(ModelRoute).where(ModelRoute.alias == payload.alias)):
        raise HTTPException(status_code=409, detail="Model alias already exists")
    model = ModelRoute(**payload.model_dump())
    db.add(model)
    db.flush()
    audit(
        db, principal.user, "model.create", "model", model.id,
        {"alias": model.alias, "provider": provider.name},
    )
    db.commit()
    return {
        "id": model.id,
        "provider_id": provider.id,
        "provider_name": provider.name,
        **payload.model_dump(),
    }


@router.get("/admin/models", tags=["administration"])
def get_models(_: AdminPrincipal, db: DbSession) -> list[dict]:
    items = db.scalars(
        select(ModelRoute).options(joinedload(ModelRoute.provider)).order_by(ModelRoute.priority)
    ).unique().all()
    return [
        {
            "id": item.id,
            "provider_id": item.provider_id,
            "provider_name": item.provider.name,
            "alias": item.alias,
            "model_name": item.model_name,
            "task_types": item.task_types,
            "priority": item.priority,
            "supports_tools": item.supports_tools,
            "supports_vision": item.supports_vision,
            "context_window": item.context_window,
            "is_enabled": item.is_enabled,
        }
        for item in items
    ]


@router.patch("/admin/models/{model_id}", tags=["administration"])
def update_model(model_id: str, payload: ModelPatch, principal: AdminPrincipal, db: DbSession) -> dict:
    model = db.get(ModelRoute, model_id)
    if not model:
        raise HTTPException(status_code=404, detail="Model not found")
    for key, value in payload.model_dump(exclude_unset=True).items():
        if value is not None:
            setattr(model, key, value)
    audit(db, principal.user, "model.update", "model", model.id, {"fields": sorted(payload.model_fields_set)})
    db.commit()
    return {
        "id": model.id,
        "alias": model.alias,
        "is_enabled": model.is_enabled,
        "priority": model.priority,
        "task_types": model.task_types,
    }


@router.put("/admin/routing/{task_type}", tags=["administration"])
def set_routing(
    task_type: str, payload: RoutingPolicyIn, principal: AdminPrincipal, db: DbSession
) -> dict:
    valid_tasks = {"auto", "coding", "architecture", "security", "sysadmin", "vision", "fast"}
    if task_type not in valid_tasks:
        raise HTTPException(status_code=422, detail="Unsupported task type")
    rows = db.scalars(
        select(ModelRoute)
        .join(Provider)
        .where(
            ModelRoute.alias.in_(payload.model_aliases),
            ModelRoute.is_enabled.is_(True),
            Provider.is_enabled.is_(True),
        )
    ).all()
    found = {item.alias for item in rows}
    missing = [alias for alias in payload.model_aliases if alias not in found]
    if missing:
        raise HTTPException(status_code=422, detail={"unknown_or_disabled_models": missing})
    policy = db.get(RoutingPolicy, task_type)
    if not policy:
        policy = RoutingPolicy(task_type=task_type, model_aliases=payload.model_aliases)
        db.add(policy)
    else:
        policy.model_aliases = payload.model_aliases
    audit(db, principal.user, "routing.update", "routing_policy", task_type, {"models": payload.model_aliases})
    db.commit()
    return {"task_type": task_type, "model_aliases": payload.model_aliases}


@router.get("/admin/routing", tags=["administration"])
def get_routing(_: AdminPrincipal, db: DbSession) -> list[dict]:
    items = db.scalars(select(RoutingPolicy).order_by(RoutingPolicy.task_type)).all()
    return [
        {
            "task_type": item.task_type,
            "model_aliases": item.model_aliases,
            "updated_at": item.updated_at.isoformat(),
        }
        for item in items
    ]


@router.patch("/admin/client-config", tags=["administration"])
def patch_client_config(
    payload: ClientConfigPatch, principal: AdminPrincipal, db: DbSession
) -> dict:
    setting = db.get(CloudSetting, "client")
    current = dict(setting.value) if setting else {}
    changes = payload.model_dump(exclude_unset=True)
    for key, value in changes.items():
        if value is not None:
            current[key] = value
    if not setting:
        setting = CloudSetting(key="client", value=current, version=1)
        db.add(setting)
    else:
        setting.value = current
        setting.version += 1
    audit(
        db, principal.user, "client_config.update", "client_config", "client",
        {"fields": sorted(changes)},
    )
    db.commit()
    return {"config_version": setting.version, **current}


@router.get("/admin/usage/summary", tags=["administration"])
def usage_summary(_: AdminPrincipal, db: DbSession) -> dict:
    totals = db.execute(
        select(
            func.count(UsageEvent.id),
            func.coalesce(func.sum(UsageEvent.total_tokens), 0),
            func.coalesce(func.sum(UsageEvent.prompt_tokens), 0),
            func.coalesce(func.sum(UsageEvent.completion_tokens), 0),
        )
    ).one()
    successful = db.scalar(select(func.count(UsageEvent.id)).where(UsageEvent.success.is_(True))) or 0
    failed = db.scalar(select(func.count(UsageEvent.id)).where(UsageEvent.success.is_(False))) or 0
    return {
        "requests": totals[0],
        "total_tokens": totals[1],
        "prompt_tokens": totals[2],
        "completion_tokens": totals[3],
        "successful_requests": successful,
        "failed_requests": failed,
    }


@router.get("/admin/client-config", tags=["administration"])
def admin_client_config(_: AdminPrincipal, db: DbSession) -> dict:
    setting = db.get(CloudSetting, "client")
    value = setting.value if setting else {}
    return {
        "config_version": setting.version if setting else 1,
        "maintenance_mode": bool(value.get("maintenance_mode", False)),
        "client_min_version": value.get("client_min_version", get_settings().client_min_version),
        "feature_flags": value.get("feature_flags", {"cloud_ai": True, "remote_config": True}),
    }


@router.get("/admin/overview", tags=["administration"])
def admin_overview(_: AdminPrincipal, db: DbSession) -> dict:
    now = datetime.now(UTC)
    day_ago = now - timedelta(hours=24)
    return {
        "users_total": db.scalar(select(func.count(User.id))) or 0,
        "users_active": db.scalar(select(func.count(User.id)).where(User.is_active.is_(True))) or 0,
        "devices_active": db.scalar(
            select(func.count(Device.id)).where(
                Device.is_revoked.is_(False),
                Device.refresh_expires_at > now,
            )
        ) or 0,
        "requests_24h": db.scalar(
            select(func.count(UsageEvent.id)).where(UsageEvent.created_at >= day_ago)
        ) or 0,
        "failed_requests_24h": db.scalar(
            select(func.count(UsageEvent.id)).where(
                UsageEvent.created_at >= day_ago,
                UsageEvent.success.is_(False),
            )
        ) or 0,
        "active_requests": db.scalar(
            select(func.count(RequestLease.id)).where(
                RequestLease.completed_at.is_(None),
                RequestLease.expires_at > now,
            )
        ) or 0,
    }


@router.get("/admin/users", tags=["administration"])
def admin_users(
    _: AdminPrincipal,
    db: DbSession,
    query: str | None = None,
    limit: int = 100,
) -> list[dict]:
    limit = max(1, min(limit, 200))
    statement = select(User).order_by(User.created_at.desc()).limit(limit)
    if query:
        statement = statement.where(User.email.ilike(f"%{query.strip()}%"))
    users = db.scalars(statement).all()
    now = datetime.now(UTC)
    result = []
    for user in users:
        devices = db.scalars(
            select(Device).where(Device.user_id == user.id).order_by(Device.created_at.desc())
        ).all()
        active_device_count = 0
        for item in devices:
            expires_at = item.refresh_expires_at
            if expires_at.tzinfo is None:
                expires_at = expires_at.replace(tzinfo=UTC)
            if not item.is_revoked and expires_at > now:
                active_device_count += 1
        result.append(
            {
                "id": user.id,
                "email": user.email,
                "role": user.role,
                "is_active": user.is_active,
                "created_at": user.created_at.isoformat(),
                "devices_total": len(devices),
                "devices_active": active_device_count,
            }
        )
    return result


@router.get("/admin/users/{user_id}/devices", tags=["administration"])
def admin_user_devices(user_id: str, _: AdminPrincipal, db: DbSession) -> list[dict]:
    user = db.get(User, user_id)
    if not user:
        raise HTTPException(status_code=404, detail="User not found")
    items = db.scalars(
        select(Device).where(Device.user_id == user_id).order_by(Device.created_at.desc())
    ).all()
    return [
        {
            "id": item.id,
            "name": item.name,
            "is_revoked": item.is_revoked,
            "created_at": item.created_at.isoformat(),
            "last_seen_at": item.last_seen_at.isoformat(),
            "refresh_expires_at": item.refresh_expires_at.isoformat(),
        }
        for item in items
    ]


@router.patch("/admin/users/{user_id}", tags=["administration"])
def update_user_status(
    user_id: str,
    payload: UserStatusPatch,
    principal: AdminPrincipal,
    db: DbSession,
) -> dict:
    user = db.scalar(select(User).where(User.id == user_id).with_for_update())
    if not user:
        raise HTTPException(status_code=404, detail="User not found")
    if not payload.is_active:
        if user.id == principal.user.id:
            raise HTTPException(status_code=409, detail="You cannot disable your own administrator account")
        if user.role == "admin":
            active_admins = db.scalar(
                select(func.count(User.id)).where(
                    User.role == "admin",
                    User.is_active.is_(True),
                )
            ) or 0
            if active_admins <= 1:
                raise HTTPException(status_code=409, detail="The last active administrator cannot be disabled")
        devices = db.scalars(select(Device).where(Device.user_id == user.id)).all()
        for device in devices:
            device.is_revoked = True
            device.refresh_token_hash = hash_refresh_token(str(uuid4()))
    user.is_active = payload.is_active
    audit(
        db,
        principal.user,
        "user.enable" if payload.is_active else "user.disable",
        "user",
        user.id,
        {"email": user.email},
    )
    db.commit()
    return {"id": user.id, "email": user.email, "is_active": user.is_active}


@router.post("/admin/users/{user_id}/devices/{device_id}/revoke", tags=["administration"])
def admin_revoke_device(
    user_id: str,
    device_id: str,
    principal: AdminPrincipal,
    db: DbSession,
) -> dict:
    device = db.scalar(
        select(Device).where(Device.id == device_id, Device.user_id == user_id)
    )
    if not device:
        raise HTTPException(status_code=404, detail="Device not found for this user")
    device.is_revoked = True
    device.refresh_token_hash = hash_refresh_token(str(uuid4()))
    audit(
        db,
        principal.user,
        "device.revoke",
        "device",
        device.id,
        {"user_id": user_id, "device_name": device.name},
    )
    db.commit()
    return {"status": "revoked", "device_id": device.id}


@router.get("/admin/guardrails", tags=["administration"])
def read_guardrails(_: AdminPrincipal, db: DbSession) -> dict:
    setting = db.get(CloudSetting, "guardrails")
    return {
        "limits": get_guardrails(db),
        "config_version": setting.version if setting else 1,
    }


@router.patch("/admin/guardrails", tags=["administration"])
def update_guardrails(
    payload: GuardrailsPatch,
    principal: AdminPrincipal,
    db: DbSession,
) -> dict:
    setting = db.get(CloudSetting, "guardrails")
    current = get_guardrails(db)
    changes = payload.model_dump(exclude_unset=True)
    current.update({key: value for key, value in changes.items() if value is not None})
    if not setting:
        setting = CloudSetting(key="guardrails", value=current, version=1)
        db.add(setting)
    else:
        setting.value = current
        setting.version += 1
    audit(
        db,
        principal.user,
        "guardrails.update",
        "guardrails",
        "global",
        {"values": changes},
    )
    db.commit()
    return {"limits": current, "config_version": setting.version}


@router.get("/admin/usage/recent", tags=["administration"])
def recent_usage(_: AdminPrincipal, db: DbSession, limit: int = 100) -> list[dict]:
    limit = max(1, min(limit, 500))
    rows = db.execute(
        select(UsageEvent, User.email)
        .join(User, User.id == UsageEvent.user_id)
        .order_by(UsageEvent.created_at.desc())
        .limit(limit)
    ).all()
    return [
        {
            "id": event.id,
            "request_id": event.request_id,
            "user_email": email,
            "device_id": event.device_id,
            "task_type": event.task_type,
            "requested_model": event.requested_model,
            "model_alias": event.model_alias,
            "provider_name": event.provider_name,
            "total_tokens": event.total_tokens,
            "latency_ms": event.latency_ms,
            "success": event.success,
            "error_code": event.error_code,
            "created_at": event.created_at.isoformat(),
        }
        for event, email in rows
    ]


@router.get("/admin/audit-logs", tags=["administration"])
def audit_logs(_: AdminPrincipal, db: DbSession, limit: int = 100) -> list[dict]:
    limit = max(1, min(limit, 500))
    items = db.scalars(
        select(AuditLog).order_by(AuditLog.created_at.desc()).limit(limit)
    ).all()
    return [
        {
            "id": item.id,
            "actor_user_id": item.actor_user_id,
            "action": item.action,
            "target_type": item.target_type,
            "target_id": item.target_id,
            "details": item.details,
            "created_at": item.created_at.isoformat(),
        }
        for item in items
    ]
