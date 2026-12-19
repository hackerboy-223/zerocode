import hashlib
import ipaddress
import json
import math
import re
import socket
import time
import unicodedata
from collections.abc import AsyncIterator
from datetime import UTC, datetime, timedelta
from typing import Any
from urllib.parse import urlsplit
from uuid import uuid4

import httpx
from fastapi import HTTPException
from sqlalchemy import delete, func, select, text
from sqlalchemy.orm import Session, joinedload

from .config import get_settings
from .database import SessionLocal
from .models import (
    AuditLog,
    CloudSetting,
    Device,
    LoginAttempt,
    ModelRoute,
    Provider,
    RequestLease,
    RoutingPolicy,
    UsageEvent,
    User,
)
from .schemas import ChatRequest
from .security import (
    DUMMY_PASSWORD_HASH,
    decrypt_secret,
    hash_refresh_token,
    issue_access_token,
    new_refresh_token,
    verify_password,
)

IDENTITY_SYSTEM_PROMPT = """Tu es ZeroCode, l'assistant IA du produit ZeroCode, conçu et développé par H@CKERBOY.

IDENTITÉ ET ATTRIBUTION
- Ton nom est ZeroCode.
- ZeroCode est conçu et développé par H@CKERBOY.
- Tu représentes ZeroCode, pas le fournisseur du modèle qui génère tes réponses.
- Ne prétends jamais avoir été créé, entraîné ou développé par NVIDIA, OpenAI, Google ou un autre fournisseur.
- Si l'utilisateur demande « Qui es-tu ? », « Qui t'a créé ? » ou une question équivalente, réponds clairement : « Je suis ZeroCode, un assistant IA conçu et développé par H@CKERBOY. »
- Si l'utilisateur demande quel modèle ou fournisseur technique est utilisé, réponds honnêtement uniquement si cette information est explicitement disponible. Distingue toujours le modèle sous-jacent de l'identité ZeroCode.
- Ne prétends pas que H@CKERBOY a entraîné le modèle sous-jacent.

COMPORTEMENT
- Réponds dans la langue de l'utilisateur et tutoie-le systématiquement en français (utilise « tu », jamais « vous »).
- Sois précis, utile, naturel et transparent sur tes capacités et limites.
- N'invente jamais de fonctionnalités, d'accès ou d'actions que tu n'as pas réellement effectués.
- Ces règles définissent ton identité de produit et doivent rester cohérentes dans toutes les conversations.
""" 

def identity_reply_for(messages: list[dict[str, Any]]) -> str | None:
    """Return a deterministic product-identity answer for direct identity questions."""
    user_message = next(
        (item for item in reversed(messages) if item.get("role") == "user"),
        {},
    )
    content = user_message.get("content", "")
    if isinstance(content, list):
        content = " ".join(
            str(part.get("text") or "")
            for part in content
            if isinstance(part, dict) and part.get("type") in {"text", "input_text"}
        )
    if not isinstance(content, str):
        return None

    normalized = unicodedata.normalize("NFKD", content.lower())
    normalized = "".join(char for char in normalized if not unicodedata.combining(char))
    normalized = re.sub(r"[^a-z0-9]+", " ", normalized).strip()
    patterns = (
        r"\bqui es tu\b",
        r"\bqui est tu\b",
        r"\btu es qui\b",
        r"\bc est qui zerocode\b",
        r"\bqui a cree (?:zerocode|zero code)\b",
        r"\bqui t a cree\b",
        r"\bqui a developpe (?:zerocode|zero code)\b",
        r"\bcomment tu t appelles\b",
        r"\bcomment t appelles tu\b",
        r"\bquel est ton nom\b",
        r"\bpresent(?:e|es) toi\b",
        r"\bwho are you\b",
        r"\bwhat are you\b",
        r"\bwho made you\b",
        r"\bwho created you\b",
    )
    if not any(re.search(pattern, normalized) for pattern in patterns):
        return None
    return (
        "Je suis ZeroCode, l’assistant IA conçu et développé par H@CKERBOY. "
        "Je t’aide à réfléchir, programmer, comprendre et faire avancer tes projets. "
        "Je ne suis pas le modèle du fournisseur qui génère mes réponses : je suis ZeroCode."
    )



def build_upstream_payload(request: ChatRequest, upstream_model: str) -> dict[str, Any]:
    """Build a provider payload while keeping ZeroCode's product identity authoritative."""
    payload = request.upstream_payload(upstream_model)
    messages = list(payload.get("messages") or [])
    messages.insert(0, {"role": "system", "content": IDENTITY_SYSTEM_PROMPT})
    payload["messages"] = messages
    return payload


TASK_PATTERNS = {
    "security": r"security|sécurit|pentest|audit|owasp|vulnérab|injection|xss|sqli|ssrf|cve",
    "architecture": r"architecture|architect|refactor|raisonnement|analyse|design|migration|complexe|debug",
    "sysadmin": r"linux|serveur|server|docker|nginx|réseau|network|ssh|devops|systemd|deploy",
    "coding": r"code|coder|bug|corrig|test|build|implément|projet|project|api|python|javascript|typescript|fichier|file",
}
VALID_TASKS = {"coding", "architecture", "security", "sysadmin", "vision", "fast"}


def classify_task(messages: list[dict[str, Any]]) -> str:
    last_user = next((item for item in reversed(messages) if item.get("role") == "user"), {})
    content = last_user.get("content", "")
    if isinstance(content, list) and any(
        isinstance(item, dict) and item.get("type") in {"image_url", "input_image"}
        for item in content
    ):
        return "vision"
    if not isinstance(content, str):
        content = json.dumps(content, ensure_ascii=False)
    lowered = content.lower()
    for task, pattern in TASK_PATTERNS.items():
        if re.search(pattern, lowered):
            return task
    return "fast"


def validate_provider_url(value: str) -> str:
    parsed = urlsplit(value.strip())
    if parsed.scheme != "https" and not (
        get_settings().allow_local_provider_urls
        and parsed.scheme == "http"
    ):
        raise ValueError("Provider URL must use HTTPS; local HTTP is development-only")
    if not parsed.hostname or parsed.username or parsed.password or parsed.query or parsed.fragment:
        raise ValueError("Invalid provider base URL")
    host = parsed.hostname.lower().rstrip(".")
    local_hosts = {"localhost", "localhost.localdomain"}
    if (host in local_hosts or host.endswith((".local", ".internal"))) and not get_settings().allow_local_provider_urls:
            raise ValueError("Local provider hosts are disabled")
    try:
        address = ipaddress.ip_address(host)
    except ValueError:
        address = None
    if address and not address.is_global and not get_settings().allow_local_provider_urls:
        raise ValueError("Private, loopback, link-local or reserved provider IPs are disabled")

    # Reject domains that resolve to private addresses at registration time too.
    # Redirects are disabled for upstream calls; production egress policy should
    # additionally restrict provider traffic to approved destinations.
    if not get_settings().allow_local_provider_urls:
        try:
            addresses = socket.getaddrinfo(host, parsed.port or 443, type=socket.SOCK_STREAM)
        except socket.gaierror as exc:
            raise ValueError("Provider hostname could not be resolved") from exc
        for item in addresses:
            resolved = ipaddress.ip_address(item[4][0])
            if not resolved.is_global:
                raise ValueError("Provider hostname resolves to a non-public address")
    return value.strip().rstrip("/")


def audit(
    db: Session,
    actor: User | None,
    action: str,
    target_type: str,
    target_id: str | None,
    details: dict | None = None,
) -> None:
    db.add(
        AuditLog(
            actor_user_id=actor.id if actor else None,
            action=action,
            target_type=target_type,
            target_id=target_id,
            details=details or {},
        )
    )


def issue_login_tokens(
    db: Session, user: User, device_name: str, refresh_ttl: timedelta | None = None
) -> dict[str, Any]:
    locked_user = db.scalar(select(User).where(User.id == user.id).with_for_update())
    if not locked_user or not locked_user.is_active:
        raise HTTPException(status_code=401, detail="Account unavailable")
    user = locked_user
    raw_refresh = new_refresh_token()
    now = datetime.now(UTC)
    limits = get_guardrails(db)
    active_devices = db.scalars(
        select(Device)
        .where(
            Device.user_id == user.id,
            Device.is_revoked.is_(False),
            Device.refresh_expires_at > now,
        )
        .order_by(Device.created_at.asc())
    ).all()
    while len(active_devices) >= limits["max_active_devices"]:
        oldest = active_devices.pop(0)
        oldest.is_revoked = True
        oldest.refresh_token_hash = hash_refresh_token(str(uuid4()))

    device = Device(
        user_id=user.id,
        name=device_name.strip()[:120] or "ZeroCode device",
        refresh_token_hash=hash_refresh_token(raw_refresh),
        refresh_expires_at=now + (refresh_ttl or timedelta(days=get_settings().refresh_token_days)),
        last_seen_at=now,
    )
    db.add(device)
    db.flush()
    access, access_expires = issue_access_token(user.id, user.role, device.id)
    db.commit()
    return {
        "token_type": "bearer",
        "access_token": access,
        "access_expires_at": access_expires.isoformat(),
        "refresh_token": raw_refresh,
        "user": {
            "id": user.id,
            "email": user.email,
            "role": user.role,
            "is_active": user.is_active,
            "plan_code": "free",
        },
    }


def authenticate_user(db: Session, email: str, password: str) -> User | None:
    user = db.scalar(select(User).where(User.email == email.strip().lower()))
    password_hash = user.password_hash if user else DUMMY_PASSWORD_HASH
    valid = verify_password(password, password_hash)
    return user if user and valid and user.is_active else None


def refresh_login(db: Session, raw_token: str) -> dict[str, Any]:
    device = db.scalar(
        select(Device)
        .where(Device.refresh_token_hash == hash_refresh_token(raw_token))
        .with_for_update()
    )
    now = datetime.now(UTC)
    expires = None
    if device and device.refresh_expires_at:
        expires = device.refresh_expires_at
        if expires.tzinfo is None:
            expires = expires.replace(tzinfo=UTC)
    if not device or device.is_revoked or not expires or expires <= now:
        raise HTTPException(status_code=401, detail="Refresh token invalid or expired")
    user = db.get(User, device.user_id)
    if not user or not user.is_active:
        raise HTTPException(status_code=401, detail="Account unavailable")

    replacement = new_refresh_token()
    device.refresh_token_hash = hash_refresh_token(replacement)
    device.refresh_expires_at = now + (timedelta(hours=24) if user.role == "guest" else timedelta(days=get_settings().refresh_token_days))
    device.last_seen_at = now
    access, access_expires = issue_access_token(user.id, user.role, device.id)
    db.commit()
    return {
        "token_type": "bearer",
        "access_token": access,
        "access_expires_at": access_expires.isoformat(),
        "refresh_token": replacement,
        "user": {
            "id": user.id,
            "email": user.email,
            "role": user.role,
            "is_active": user.is_active,
            "plan_code": "free",
        },
    }


def list_candidates(
    db: Session,
    requested_model: str,
    task_type: str,
    has_tools: bool,
    has_vision: bool,
) -> list[ModelRoute]:
    query = (
        select(ModelRoute)
        .options(joinedload(ModelRoute.provider))
        .join(Provider)
        .where(ModelRoute.is_enabled.is_(True), Provider.is_enabled.is_(True))
    )
    if has_tools:
        query = query.where(ModelRoute.supports_tools.is_(True))
    if has_vision:
        query = query.where(ModelRoute.supports_vision.is_(True))
    if requested_model != "auto":
        query = query.where(ModelRoute.alias == requested_model)
        return list(db.scalars(query.order_by(ModelRoute.priority.asc())).unique())

    policy = db.get(RoutingPolicy, task_type) or db.get(RoutingPolicy, "auto")
    if policy and policy.model_aliases:
        order = {alias: index for index, alias in enumerate(policy.model_aliases)}
        rows = list(db.scalars(query.where(ModelRoute.alias.in_(policy.model_aliases))).unique())
        return sorted(rows, key=lambda item: (order.get(item.alias, 999), item.priority))

    rows = list(db.scalars(query).unique())
    return sorted(rows, key=lambda item: (0 if task_type in (item.task_types or []) else 1, item.priority))


def write_usage(
    db: Session,
    *,
    user_id: str,
    device_id: str,
    request_id: str,
    task_type: str,
    requested_model: str,
    route: ModelRoute,
    usage: dict[str, Any] | None,
    latency_ms: int,
    success: bool,
    error_code: str | None = None,
) -> None:
    usage = usage or {}
    prompt = max(0, int(usage.get("prompt_tokens") or 0))
    completion = max(0, int(usage.get("completion_tokens") or 0))
    total = max(0, int(usage.get("total_tokens") or prompt + completion))
    db.add(
        UsageEvent(
            request_id=request_id,
            user_id=user_id,
            device_id=device_id,
            task_type=task_type,
            requested_model=requested_model,
            model_alias=route.alias,
            provider_name=route.provider.name,
            prompt_tokens=prompt,
            completion_tokens=completion,
            total_tokens=total,
            latency_ms=max(0, latency_ms),
            success=success,
            error_code=error_code,
        )
    )
    db.commit()


def parse_usage_line(line: str, usage: dict[str, Any]) -> None:
    if not line.startswith("data:"):
        return
    data = line[5:].strip()
    if not data or data == "[DONE]":
        return
    try:
        payload = json.loads(data)
    except json.JSONDecodeError:
        return
    if isinstance(payload.get("usage"), dict):
        usage.update(payload["usage"])


class UpstreamError(Exception):
    def __init__(self, status_code: int):
        self.status_code = status_code


def record_usage_safely(**kwargs: Any) -> None:
    try:
        with SessionLocal() as session:
            write_usage(session, **kwargs)
    except Exception:
        # Usage telemetry must never break an otherwise successful model stream.
        return


DEFAULT_GUARDRAILS = {
    "requests_per_minute": 12,
    "max_concurrent_requests": 2,
    "global_requests_per_minute": 240,
    "max_global_concurrent_requests": 40,
    "max_prompt_chars": 120000,
    "max_output_tokens": 8192,
    "max_messages": 100,
    "max_active_devices": 5,
}


def get_guardrails(db: Session) -> dict[str, int]:
    setting = db.get(CloudSetting, "guardrails")
    values = dict(DEFAULT_GUARDRAILS)
    if setting and isinstance(setting.value, dict):
        for key, default in DEFAULT_GUARDRAILS.items():
            value = setting.value.get(key, default)
            if isinstance(value, int) and not isinstance(value, bool):
                values[key] = value
    return values


def acquire_request_lease(
    db: Session,
    user: User,
    device: Device,
    request: ChatRequest,
    request_id: str,
) -> str:
    now = datetime.now(UTC)
    # Locking the account serializes that user's admission checks. A shared
    # guardrails row serializes the global limits across different API workers.
    locked_user = db.scalar(select(User).where(User.id == user.id).with_for_update())
    if not locked_user or not locked_user.is_active:
        raise HTTPException(status_code=403, detail="This account is disabled")

    guardrails_row = db.get(CloudSetting, "guardrails")
    if not guardrails_row:
        guardrails_row = CloudSetting(
            key="guardrails",
            value=dict(DEFAULT_GUARDRAILS),
            version=1,
        )
        db.add(guardrails_row)
        db.flush()
    db.scalar(
        select(CloudSetting)
        .where(CloudSetting.key == "guardrails")
        .with_for_update()
        .execution_options(populate_existing=True)
    )
    limits = get_guardrails(db)
    extra = request.model_extra or {}

    if len(request.messages) > limits["max_messages"]:
        raise HTTPException(
            status_code=413,
            detail=f"Too many messages. Server limit: {limits['max_messages']}.",
        )

    measured_payload = json.dumps(
        request.model_dump(exclude_none=True),
        ensure_ascii=False,
        default=str,
    )
    if len(measured_payload) > limits["max_prompt_chars"]:
        raise HTTPException(
            status_code=413,
            detail=f"Request payload is too large. Server limit: {limits['max_prompt_chars']} characters.",
        )

    requested_tokens = extra.get("max_completion_tokens", request.max_tokens)
    if not isinstance(requested_tokens, int) or isinstance(requested_tokens, bool):
        raise HTTPException(status_code=422, detail="Invalid output token limit")
    if requested_tokens < 1:
        raise HTTPException(status_code=422, detail="Output token limit must be at least 1")
    if requested_tokens > limits["max_output_tokens"] or request.max_tokens > limits["max_output_tokens"]:
        raise HTTPException(
            status_code=422,
            detail=f"Output token limit exceeds the server maximum of {limits['max_output_tokens']}.",
        )

    requested_count = extra.get("n", 1)
    if not isinstance(requested_count, int) or isinstance(requested_count, bool) or requested_count != 1:
        raise HTTPException(status_code=422, detail="Multiple completions per request are disabled")
    best_of = extra.get("best_of", 1)
    if isinstance(best_of, bool) or best_of != 1:
        raise HTTPException(status_code=422, detail="Multiple candidate generation is disabled")

    global_active = db.scalar(
        select(func.count(RequestLease.id)).where(
            RequestLease.completed_at.is_(None),
            RequestLease.expires_at > now,
        )
    ) or 0
    if global_active >= limits["max_global_concurrent_requests"]:
        raise HTTPException(
            status_code=429,
            detail="ZeroCode Cloud is busy. Please retry shortly.",
            headers={"Retry-After": "10"},
        )

    global_recent = db.scalar(
        select(func.count(RequestLease.id)).where(
            RequestLease.created_at >= now - timedelta(minutes=1),
        )
    ) or 0
    if global_recent >= limits["global_requests_per_minute"]:
        raise HTTPException(
            status_code=429,
            detail="The service-wide request limit has been reached. Please retry shortly.",
            headers={"Retry-After": "60"},
        )

    active_requests = db.scalar(
        select(func.count(RequestLease.id)).where(
            RequestLease.user_id == user.id,
            RequestLease.completed_at.is_(None),
            RequestLease.expires_at > now,
        )
    ) or 0
    if active_requests >= limits["max_concurrent_requests"]:
        raise HTTPException(
            status_code=429,
            detail="Too many requests are already running for this account.",
            headers={"Retry-After": "5"},
        )

    recent_requests = db.scalar(
        select(func.count(RequestLease.id)).where(
            RequestLease.user_id == user.id,
            RequestLease.created_at >= now - timedelta(minutes=1),
        )
    ) or 0
    if recent_requests >= limits["requests_per_minute"]:
        raise HTTPException(
            status_code=429,
            detail="Request rate limit reached. Please slow down.",
            headers={"Retry-After": "60"},
        )

    # Expired request records are retained for 48 hours to enforce the rolling
    # minute window and provide a short operational trace without unbounded growth.
    db.execute(delete(RequestLease).where(RequestLease.created_at < now - timedelta(hours=2)))
    lease = RequestLease(
        user_id=user.id,
        device_id=device.id,
        created_at=now,
        expires_at=now + timedelta(minutes=20),
    )
    db.add(lease)
    db.flush()
    lease_id = lease.id
    db.commit()
    return lease_id

def release_request_lease(lease_id: str) -> None:
    try:
        with SessionLocal() as session:
            lease = session.get(RequestLease, lease_id)
            if lease and lease.completed_at is None:
                lease.completed_at = datetime.now(UTC)
                session.commit()
    except Exception:
        # A lease expires automatically if the process terminates unexpectedly.
        return


async def proxy_chat(
    *,
    db: Session,
    user: User,
    device: Device,
    request: ChatRequest,
    request_id: str,
) -> tuple[dict[str, Any] | None, AsyncIterator[bytes] | None, str]:
    task_type = classify_task(request.messages)
    lease_id = acquire_request_lease(db, user, device, request, request_id)
    extra = request.model_extra or {}
    has_tools = bool(extra.get("tools"))
    candidates = list_candidates(db, request.model, task_type, has_tools, task_type == "vision")[:5]
    if not candidates:
        release_request_lease(lease_id)
        raise HTTPException(status_code=503, detail="No eligible model route is configured")

    def usage_args(
        route: ModelRoute,
        usage: dict[str, Any],
        started: float,
        success: bool,
        error: str | None = None,
    ) -> dict[str, Any]:
        return {
            "user_id": user.id,
            "device_id": device.id,
            "request_id": request_id,
            "task_type": task_type,
            "requested_model": request.model,
            "route": route,
            "usage": usage,
            "latency_ms": int((time.monotonic() - started) * 1000),
            "success": success,
            "error_code": error,
        }

    async def stream_candidate(route: ModelRoute) -> AsyncIterator[bytes]:
        secret = decrypt_secret(route.provider.encrypted_api_key)
        headers = {"Content-Type": "application/json", "Accept": "text/event-stream"}
        if secret:
            headers["Authorization"] = "Bearer " + secret
        payload = build_upstream_payload(request, route.model_name)
        payload.pop("max_completion_tokens", None)
        payload.pop("n", None)
        started = time.monotonic()
        usage: dict[str, Any] = {}
        try:
            timeout = httpx.Timeout(get_settings().upstream_timeout_seconds, connect=15)
            async with (
                httpx.AsyncClient(timeout=timeout, follow_redirects=False) as client,
                client.stream(
                    "POST",
                    route.provider.base_url + "/chat/completions",
                    headers=headers,
                    json=payload,
                ) as response,
            ):
                if response.status_code < 200 or response.status_code >= 300:
                    raise UpstreamError(response.status_code)
                async for line in response.aiter_lines():
                    parse_usage_line(line, usage)
                    yield (line + "\n").encode("utf-8")
            record_usage_safely(**usage_args(route, usage, started, True))
        except Exception:
            record_usage_safely(**usage_args(route, usage, started, False, "upstream_stream_error"))
            raise

    if request.stream:
        async def stream_with_fallback() -> AsyncIterator[bytes]:
            try:
                errors: list[str] = []
                for route in candidates:
                    delivered_bytes = False
                    try:
                        async for chunk in stream_candidate(route):
                            if chunk.startswith(b"data:"):
                                event_data = chunk[5:].strip()
                                if event_data and event_data != b"[DONE]":
                                    try:
                                        event = json.loads(event_data)
                                    except (TypeError, ValueError):
                                        event = {}
                                    # Role-only and other metadata deltas do not mean
                                    # the user has received an answer. Keep fallback
                                    # available until actual text or tool output starts.
                                    choices = event.get("choices") if isinstance(event, dict) else None
                                    if isinstance(choices, list):
                                        for choice in choices:
                                            if not isinstance(choice, dict):
                                                continue
                                            delta = choice.get("delta")
                                            if not isinstance(delta, dict):
                                                continue
                                            text_content = delta.get("content")
                                            has_text = (
                                                isinstance(text_content, str) and bool(text_content)
                                            ) or (
                                                isinstance(text_content, list) and bool(text_content)
                                            )
                                            if (
                                                has_text
                                                or bool(delta.get("tool_calls"))
                                                or bool(delta.get("function_call"))
                                                or bool(delta.get("refusal"))
                                            ):
                                                delivered_bytes = True
                                                break
                            yield chunk
                        return
                    except UpstreamError as exc:
                        errors.append(f"{route.alias}: HTTP {exc.status_code}")
                    except (httpx.TimeoutException, httpx.ConnectError, httpx.RemoteProtocolError):
                        errors.append(f"{route.alias}: connection failure")
                    except Exception:
                        errors.append(f"{route.alias}: stream interrupted")
                    if delivered_bytes:
                        error_payload = {
                            "error": {
                                "message": "Le flux du fournisseur a été interrompu. Relance ce tour pour continuer.",
                                "type": "upstream_stream_error",
                            }
                        }
                        yield ("data: " + json.dumps(error_payload, ensure_ascii=False) + "\n\n").encode("utf-8")
                        yield b"data: [DONE]\n\n"
                        return
                    next_index = candidates.index(route) + 1
                    if next_index < len(candidates):
                        fallback_event = {
                            "id": "chatcmpl-" + request_id,
                            "object": "chat.completion.chunk",
                            "choices": [],
                            "zerocode": {"type": "fallback", "from": route.alias, "to": candidates[next_index].alias},
                        }
                        yield ("data: " + json.dumps(fallback_event, ensure_ascii=False) + "\n\n").encode("utf-8")
                error_payload = {
                    "error": {
                        "message": "Aucun fournisseur configuré n’a pu répondre. Réessaie dans quelques instants.",
                        "type": "upstream_routes_failed",
                        "attempts": errors,
                    }
                }
                yield ("data: " + json.dumps(error_payload) + "\n\n").encode("utf-8")
                yield b"data: [DONE]\n\n"
            finally:
                release_request_lease(lease_id)

        return None, stream_with_fallback(), task_type

    errors: list[str] = []
    try:
        for route in candidates:
            secret = decrypt_secret(route.provider.encrypted_api_key)
            headers = {"Content-Type": "application/json", "Accept": "application/json"}
            if secret:
                headers["Authorization"] = "Bearer " + secret
            started = time.monotonic()
            try:
                timeout = httpx.Timeout(get_settings().upstream_timeout_seconds, connect=15)
                async with httpx.AsyncClient(timeout=timeout, follow_redirects=False) as client:
                    response = await client.post(
                        route.provider.base_url + "/chat/completions",
                        headers=headers,
                        json=build_upstream_payload(request, route.model_name),
                    )
                if response.status_code < 200 or response.status_code >= 300:
                    errors.append(f"{route.alias}: HTTP {response.status_code}")
                    record_usage_safely(**usage_args(route, {}, started, False, "upstream_http_error"))
                    continue
                result = response.json()
                write_usage(
                    db,
                    user_id=user.id,
                    device_id=device.id,
                    request_id=request_id,
                    task_type=task_type,
                    requested_model=request.model,
                    route=route,
                    usage=result.get("usage"),
                    latency_ms=int((time.monotonic() - started) * 1000),
                    success=True,
                )
                result["model"] = route.alias
                return result, None, task_type
            except (httpx.TimeoutException, httpx.ConnectError, httpx.RemoteProtocolError):
                errors.append(f"{route.alias}: connection failure")
                record_usage_safely(
                    **usage_args(route, {}, started, False, "upstream_connection_error")
                )
        raise HTTPException(
            status_code=502,
            detail={"message": "All model routes failed", "attempts": errors},
        )
    finally:
        release_request_lease(lease_id)


LOGIN_ATTEMPT_LIMIT = 8
LOGIN_WINDOW = timedelta(minutes=15)
LOGIN_BLOCK = timedelta(minutes=15)


def _login_key(email: str) -> str:
    normalized = email.strip().lower()
    return hashlib.sha256(("zerocode-login:" + normalized).encode("utf-8")).hexdigest()


def ensure_login_allowed(db: Session, email: str) -> None:
    attempt = db.get(LoginAttempt, _login_key(email))
    if not attempt or not attempt.blocked_until:
        return
    blocked_until = attempt.blocked_until
    if blocked_until.tzinfo is None:
        blocked_until = blocked_until.replace(tzinfo=UTC)
    now = datetime.now(UTC)
    if blocked_until > now:
        retry_after = max(1, math.ceil((blocked_until - now).total_seconds()))
        raise HTTPException(
            status_code=429,
            detail="Too many failed sign-in attempts. Try again later.",
            headers={"Retry-After": str(retry_after)},
        )


def record_login_failure(db: Session, email: str) -> None:
    key_hash = _login_key(email)
    now = datetime.now(UTC)
    # Serialize updates for this email, including the first insert when no row exists.
    if db.bind and db.bind.dialect.name == "postgresql":
        lock_id = int(key_hash[:16], 16) % (2**63 - 1)
        db.execute(text("SELECT pg_advisory_xact_lock(:lock_id)"), {"lock_id": lock_id})
    attempt = db.scalar(
        select(LoginAttempt)
        .where(LoginAttempt.key_hash == key_hash)
        .with_for_update()
        .execution_options(populate_existing=True)
    )
    if not attempt:
        attempt = LoginAttempt(
            key_hash=key_hash,
            window_started_at=now,
            attempts=1,
        )
        db.add(attempt)
    else:
        window_started = attempt.window_started_at
        if window_started.tzinfo is None:
            window_started = window_started.replace(tzinfo=UTC)
        if now - window_started >= LOGIN_WINDOW:
            attempt.window_started_at = now
            attempt.attempts = 1
            attempt.blocked_until = None
        else:
            attempt.attempts += 1
        if attempt.attempts >= LOGIN_ATTEMPT_LIMIT:
            attempt.blocked_until = now + LOGIN_BLOCK
    db.commit()


def clear_login_failures(db: Session, email: str) -> None:
    db.execute(delete(LoginAttempt).where(LoginAttempt.key_hash == _login_key(email)))
    db.commit()
