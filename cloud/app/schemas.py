from typing import Any, Literal

from pydantic import BaseModel, ConfigDict, EmailStr, Field, SecretStr, field_validator


class RegisterIn(BaseModel):
    email: EmailStr
    password: str = Field(min_length=12, max_length=128)


class LoginIn(BaseModel):
    email: EmailStr
    password: str = Field(min_length=1, max_length=128)
    device_name: str = Field(default="ZeroCode device", min_length=1, max_length=120)


class RefreshIn(BaseModel):
    refresh_token: str = Field(min_length=32, max_length=256)


class ProviderCreate(BaseModel):
    name: str = Field(min_length=2, max_length=80, pattern=r"^[a-zA-Z0-9._-]+$")
    base_url: str = Field(min_length=12, max_length=500)
    api_key: SecretStr | None = None
    is_enabled: bool = True


class ProviderPatch(BaseModel):
    base_url: str | None = Field(default=None, min_length=12, max_length=500)
    api_key: SecretStr | None = None
    is_enabled: bool | None = None


class ModelCreate(BaseModel):
    provider_id: str
    alias: str = Field(min_length=2, max_length=120, pattern=r"^[a-zA-Z0-9._:-]+$")
    model_name: str = Field(min_length=1, max_length=200)
    task_types: list[str] = Field(default_factory=list, max_length=12)
    priority: int = Field(default=100, ge=1, le=10000)
    supports_tools: bool = True
    supports_vision: bool = False
    context_window: int | None = Field(default=None, ge=1024, le=2_000_000)

    @field_validator("task_types")
    @classmethod
    def validate_task_types(cls, values: list[str]) -> list[str]:
        allowed = {"coding", "architecture", "security", "sysadmin", "vision", "fast"}
        if any(value not in allowed for value in values):
            raise ValueError("Unsupported task type")
        return list(dict.fromkeys(values))


class ModelPatch(BaseModel):
    task_types: list[str] | None = None
    priority: int | None = Field(default=None, ge=1, le=10000)
    supports_tools: bool | None = None
    supports_vision: bool | None = None
    context_window: int | None = Field(default=None, ge=1024, le=2_000_000)
    is_enabled: bool | None = None

    @field_validator("task_types")
    @classmethod
    def validate_optional_task_types(cls, values: list[str] | None) -> list[str] | None:
        allowed = {"coding", "architecture", "security", "sysadmin", "vision", "fast"}
        if values is not None and any(value not in allowed for value in values):
            raise ValueError("Unsupported task type")
        return list(dict.fromkeys(values)) if values is not None else None


class RoutingPolicyIn(BaseModel):
    model_aliases: list[str] = Field(min_length=1, max_length=20)


class ClientConfigPatch(BaseModel):
    maintenance_mode: bool | None = None
    client_min_version: str | None = Field(default=None, max_length=30)
    feature_flags: dict[str, bool] | None = None


class GuardrailsPatch(BaseModel):
    requests_per_minute: int | None = Field(default=None, ge=1, le=120)
    max_concurrent_requests: int | None = Field(default=None, ge=1, le=20)
    global_requests_per_minute: int | None = Field(default=None, ge=1, le=5000)
    max_global_concurrent_requests: int | None = Field(default=None, ge=1, le=500)
    max_prompt_chars: int | None = Field(default=None, ge=1000, le=500000)
    max_output_tokens: int | None = Field(default=None, ge=256, le=32768)
    max_messages: int | None = Field(default=None, ge=1, le=200)
    max_active_devices: int | None = Field(default=None, ge=1, le=20)


class UserStatusPatch(BaseModel):
    is_active: bool


class ChatRequest(BaseModel):
    model_config = ConfigDict(extra="allow")
    model: str = Field(default="auto", min_length=1, max_length=120)
    messages: list[dict[str, Any]] = Field(min_length=1, max_length=200)
    stream: bool = False
    temperature: float | None = Field(default=0.2, ge=0, le=2)
    max_tokens: int = Field(default=8192, ge=1, le=32768)
    reasoning_effort: Literal["low", "medium", "high"] | None = None

    @field_validator("messages")
    @classmethod
    def validate_messages(cls, values: list[dict[str, Any]]) -> list[dict[str, Any]]:
        if not all(item.get("role") in {"system", "user", "assistant", "tool"} for item in values):
            raise ValueError("Unsupported message role")
        return values

    def upstream_payload(self, upstream_model: str) -> dict[str, Any]:
        payload = self.model_dump(exclude_none=True)
        extra = self.model_extra or {}
        payload.pop("max_completion_tokens", None)
        payload.pop("n", None)
        payload.pop("best_of", None)
        if "max_completion_tokens" in extra:
            payload["max_tokens"] = min(self.max_tokens, extra["max_completion_tokens"])
        payload["model"] = upstream_model
        for key, value in extra.items():
            if key not in {"user", "metadata", "max_completion_tokens", "n", "best_of"}:
                payload[key] = value
        return payload


class ConversationUpsert(BaseModel):
    title: str = Field(min_length=1, max_length=160)
    messages: list[dict[str, Any]] = Field(min_length=1, max_length=500)
    folder: str | None = Field(default=None, max_length=80)
    tags: list[str] = Field(default_factory=list, max_length=10)
    pinned: bool = False
    archived: bool = False
    version: int = Field(default=0, ge=0, le=2_000_000_000)

    @field_validator("folder")
    @classmethod
    def normalize_folder(cls, value: str | None) -> str | None:
        if value is None:
            return None
        normalized = " ".join(value.strip().split())
        return normalized or None

    @field_validator("tags")
    @classmethod
    def validate_tags(cls, values: list[str]) -> list[str]:
        normalized = [" ".join(value.strip().split()) for value in values]
        if any(not value or len(value) > 32 for value in normalized):
            raise ValueError("Tags must contain between 1 and 32 characters")
        if len({value.casefold() for value in normalized}) != len(normalized):
            raise ValueError("Tags must be unique")
        return normalized

    @field_validator("messages")
    @classmethod
    def validate_conversation_messages(cls, values: list[dict[str, Any]]) -> list[dict[str, Any]]:
        allowed_roles = {"user", "assistant"}
        for message in values:
            if not isinstance(message, dict) or message.get("role") not in allowed_roles:
                raise ValueError("Conversation messages must use user or assistant roles")
            if not isinstance(message.get("content"), str) or len(message["content"]) > 120_000:
                raise ValueError("Conversation message content is invalid or too large")
        return values


class ConversationAttachmentUpsert(BaseModel):
    name: str = Field(min_length=1, max_length=180)
    mime_type: Literal["text/plain", "image/webp"]
    kind: Literal["text", "pdf", "image"]
    content_base64: str = Field(min_length=1, max_length=90_000)

    @field_validator("name")
    @classmethod
    def validate_attachment_name(cls, value: str) -> str:
        normalized = value.strip()
        if (
            not normalized
            or "/" in normalized
            or "\\" in normalized
            or any(ord(character) < 32 or ord(character) == 127 for character in normalized)
            or normalized in {".", ".."}
        ):
            raise ValueError("Attachment name must be a plain filename")
        return normalized

    @field_validator("mime_type")
    @classmethod
    def validate_attachment_media_type(cls, value: str, info) -> str:
        kind = info.data.get("kind")
        if kind == "image" and value != "image/webp":
            raise ValueError("Images must use compressed WebP")
        if kind in {"text", "pdf"} and value != "text/plain":
            raise ValueError("Text and PDF extracts must use text/plain")
        return value
