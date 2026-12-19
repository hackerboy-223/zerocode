def test_health_endpoints(client):
    assert client.get("/v1/health/live").json()["status"] == "ok"
    assert client.get("/v1/health/ready").json()["database"] == "connected"


def test_signup_login_refresh_and_revoke(client):
    created = client.post(
        "/v1/auth/register",
        json={"email": "dev@example.com", "password": "correct-horse-battery-99"},
    )
    assert created.status_code == 201

    logged = client.post(
        "/v1/auth/login",
        json={
            "email": "dev@example.com",
            "password": "correct-horse-battery-99",
            "device_name": "Linux laptop",
        },
    )
    assert logged.status_code == 200
    tokens = logged.json()
    headers = {"Authorization": f"Bearer {tokens['access_token']}"}
    assert client.get("/v1/auth/me", headers=headers).status_code == 200

    refreshed = client.post(
        "/v1/auth/refresh", json={"refresh_token": tokens["refresh_token"]}
    )
    assert refreshed.status_code == 200
    assert refreshed.json()["refresh_token"] != tokens["refresh_token"]
    assert client.post(
        "/v1/auth/refresh", json={"refresh_token": tokens["refresh_token"]}
    ).status_code == 401

    fresh_headers = {"Authorization": f"Bearer {refreshed.json()['access_token']}"}
    assert client.post("/v1/auth/logout", headers=fresh_headers).status_code == 200
    assert client.get("/v1/auth/me", headers=fresh_headers).status_code == 401


def test_admin_can_configure_provider_model_and_routing(client, admin_headers, monkeypatch):
    import app.services

    monkeypatch.setattr(
        app.services.socket,
        "getaddrinfo",
        lambda *args, **kwargs: [(None, None, None, None, ("1.1.1.1", 443))],
    )
    blocked = client.post(
        "/v1/admin/providers",
        headers=admin_headers,
        json={
            "name": "private-test",
            "base_url": "http://127.0.0.1:11434/v1",
            "is_enabled": True,
        },
    )
    assert blocked.status_code == 422

    provider = client.post(
        "/v1/admin/providers",
        headers=admin_headers,
        json={
            "name": "kilo",
            "base_url": "https://ai-gateway.kilo.ai/api/v1",
            "api_key": "test-key",
            "is_enabled": True,
        },
    )
    assert provider.status_code == 201
    assert provider.json()["has_api_key"] is True
    assert "api_key" not in provider.json()

    model = client.post(
        "/v1/admin/models",
        headers=admin_headers,
        json={
            "provider_id": provider.json()["id"],
            "alias": "coding-fast",
            "model_name": "kilo-auto/free",
            "task_types": ["coding", "fast"],
            "priority": 10,
            "supports_tools": True,
            "context_window": 131072,
        },
    )
    assert model.status_code == 201

    public_config = client.get("/v1/client/config", headers=admin_headers)
    assert public_config.status_code == 200
    selected = next(item for item in public_config.json()["models"] if item["alias"] == "coding-fast")
    assert selected["provider"] == "kilo"
    assert selected["context_window"] == 131072
    assert "api_key" not in selected

    policy = client.put(
        "/v1/admin/routing/coding",
        headers=admin_headers,
        json={"model_aliases": ["coding-fast"]},
    )
    assert policy.status_code == 200
    assert client.get("/v1/admin/models", headers=admin_headers).json()[0]["alias"] == "coding-fast"


def test_non_admin_cannot_access_control_plane(client):
    client.post(
        "/v1/auth/register",
        json={"email": "user@example.com", "password": "correct-horse-battery-99"},
    )
    logged = client.post(
        "/v1/auth/login",
        json={"email": "user@example.com", "password": "correct-horse-battery-99"},
    ).json()
    headers = {"Authorization": f"Bearer {logged['access_token']}"}
    assert client.get("/v1/admin/providers", headers=headers).status_code == 403


def test_wrong_password_is_rejected_without_server_error(client):
    client.post(
        "/v1/auth/register",
        json={"email": "wrong-pass@example.com", "password": "correct-horse-battery-99"},
    )
    response = client.post(
        "/v1/auth/login",
        json={"email": "wrong-pass@example.com", "password": "incorrect-password"},
    )
    assert response.status_code == 401


def test_device_revocation_blocks_existing_access_token(client):
    client.post(
        "/v1/auth/register",
        json={"email": "revoke@example.com", "password": "correct-horse-battery-99"},
    )
    logged = client.post(
        "/v1/auth/login",
        json={"email": "revoke@example.com", "password": "correct-horse-battery-99"},
    ).json()
    headers = {"Authorization": f"Bearer {logged['access_token']}"}
    devices = client.get("/v1/auth/devices", headers=headers).json()
    assert len(devices) == 1
    assert client.delete(f"/v1/auth/devices/{devices[0]['id']}", headers=headers).status_code == 200
    assert client.get("/v1/auth/me", headers=headers).status_code == 401


def test_admin_can_suspend_user_and_revoke_all_sessions(client, admin_headers):
    client.post(
        "/v1/auth/register",
        json={"email": "suspend-me@example.com", "password": "correct-horse-battery-99"},
    )
    login = client.post(
        "/v1/auth/login",
        json={"email": "suspend-me@example.com", "password": "correct-horse-battery-99"},
    ).json()
    user_headers = {"Authorization": f"Bearer {login['access_token']}"}
    user_id = login["user"]["id"]

    suspended = client.patch(
        f"/v1/admin/users/{user_id}",
        headers=admin_headers,
        json={"is_active": False},
    )
    assert suspended.status_code == 200
    assert suspended.json()["is_active"] is False
    assert client.get("/v1/auth/me", headers=user_headers).status_code == 401
    assert client.post(
        "/v1/auth/login",
        json={"email": "suspend-me@example.com", "password": "correct-horse-battery-99"},
    ).status_code == 401


def test_admin_guardrails_enforce_request_rate_and_output_size(client, admin_headers):
    client.post(
        "/v1/auth/register",
        json={"email": "limited@example.com", "password": "correct-horse-battery-99"},
    )
    login = client.post(
        "/v1/auth/login",
        json={"email": "limited@example.com", "password": "correct-horse-battery-99"},
    ).json()
    headers = {"Authorization": f"Bearer {login['access_token']}"}

    configured = client.patch(
        "/v1/admin/guardrails",
        headers=admin_headers,
        json={"requests_per_minute": 1, "max_output_tokens": 256},
    )
    assert configured.status_code == 200
    assert configured.json()["limits"]["requests_per_minute"] == 1

    oversized = client.post(
        "/v1/chat/completions",
        headers=headers,
        json={
            "model": "auto",
            "messages": [{"role": "user", "content": "test"}],
            "max_tokens": 512,
        },
    )
    assert oversized.status_code == 422

    first = client.post(
        "/v1/chat/completions",
        headers=headers,
        json={
            "model": "auto",
            "messages": [{"role": "user", "content": "hello"}],
            "max_tokens": 128,
        },
    )
    assert first.status_code == 503  # No provider is configured in the isolated test DB.

    second = client.post(
        "/v1/chat/completions",
        headers=headers,
        json={
            "model": "auto",
            "messages": [{"role": "user", "content": "hello again"}],
            "max_tokens": 128,
        },
    )
    assert second.status_code == 429
    assert second.headers["retry-after"] == "60"


def test_login_rotates_oldest_session_when_device_limit_is_reached(client):
    client.post(
        "/v1/auth/register",
        json={"email": "many-devices@example.com", "password": "correct-horse-battery-99"},
    )
    latest = None
    for index in range(6):
        response = client.post(
            "/v1/auth/login",
            json={
                "email": "many-devices@example.com",
                "password": "correct-horse-battery-99",
                "device_name": f"Device {index + 1}",
            },
        )
        assert response.status_code == 200
        latest = response.json()

    headers = {"Authorization": f"Bearer {latest['access_token']}"}
    devices = client.get("/v1/auth/devices", headers=headers).json()
    assert len(devices) == 6
    assert sum(1 for device in devices if not device["is_revoked"]) == 5
    assert any(device["is_revoked"] for device in devices)


def test_server_enforces_cloud_ai_kill_switch(client, admin_headers):
    client.post(
        "/v1/auth/register",
        json={"email": "kill-switch@example.com", "password": "correct-horse-battery-99"},
    )
    login = client.post(
        "/v1/auth/login",
        json={"email": "kill-switch@example.com", "password": "correct-horse-battery-99"},
    ).json()
    user_headers = {"Authorization": f"Bearer {login['access_token']}"}

    changed = client.patch(
        "/v1/admin/client-config",
        headers=admin_headers,
        json={"feature_flags": {"cloud_ai": False, "remote_config": True}},
    )
    assert changed.status_code == 200
    blocked = client.post(
        "/v1/chat/completions",
        headers=user_headers,
        json={"messages": [{"role": "user", "content": "try the gateway"}]},
    )
    assert blocked.status_code == 503
    assert "disabled" in blocked.json()["detail"].lower()


def test_admin_console_is_served_with_security_headers(client):
    page = client.get("/admin")
    assert page.status_code == 200
    assert "Centre de contrôle" in page.text
    assert page.headers["x-frame-options"] == "DENY"
    assert "frame-ancestors 'none'" in page.headers["content-security-policy"]
    asset = client.get("/admin/assets/admin.js")
    assert asset.status_code == 200
    assert "async function boot" in asset.text


def test_cloud_rejects_oversized_http_body(client):
    response = client.post(
        "/v1/auth/login",
        content=b"x" * (1_048_577),
        headers={"Content-Type": "application/json"},
    )
    assert response.status_code == 413


def test_admin_can_disable_remote_config_but_keep_admin_control(client, admin_headers):
    client.post(
        "/v1/auth/register",
        json={"email": "remote-config@example.com", "password": "correct-horse-battery-99"},
    )
    login = client.post(
        "/v1/auth/login",
        json={"email": "remote-config@example.com", "password": "correct-horse-battery-99"},
    ).json()
    user_headers = {"Authorization": f"Bearer {login['access_token']}"}

    changed = client.patch(
        "/v1/admin/client-config",
        headers=admin_headers,
        json={"feature_flags": {"cloud_ai": True, "remote_config": False}},
    )
    assert changed.status_code == 200
    assert client.get("/v1/client/config", headers=user_headers).status_code == 503
    admin_config = client.get("/v1/admin/client-config", headers=admin_headers)
    assert admin_config.status_code == 200
    assert admin_config.json()["feature_flags"]["remote_config"] is False



def test_login_is_rate_limited_after_repeated_failures(client):
    payload = {"email": "brute-force@example.com", "password": "wrong-password"}
    for _ in range(8):
        response = client.post("/v1/auth/login", json=payload)
        assert response.status_code == 401

    blocked = client.post("/v1/auth/login", json=payload)
    assert blocked.status_code == 429
    assert int(blocked.headers["retry-after"]) > 0


def test_chat_request_preserves_tool_definitions_for_upstream():
    from app.schemas import ChatRequest
    from app.services import build_upstream_payload

    tools = [
        {
            "type": "function",
            "function": {
                "name": "list_files",
                "description": "List project files",
                "parameters": {"type": "object", "properties": {"path": {"type": "string"}}},
            },
        }
    ]
    request = ChatRequest(
        model="auto",
        messages=[{"role": "user", "content": "Inspect the project"}],
        stream=True,
        tools=tools,
        tool_choice="auto",
    )

    payload = build_upstream_payload(request, "test-model")

    assert payload["model"] == "test-model"
    assert payload["tools"] == tools
    assert payload["tool_choice"] == "auto"
    assert payload["stream"] is True



def _create_conversation_user(client, email: str) -> dict[str, str]:
    client.post("/v1/auth/register", json={"email": email, "password": "correct-horse-battery-99"})
    login = client.post("/v1/auth/login", json={"email": email, "password": "correct-horse-battery-99"})
    return {"Authorization": f"Bearer {login.json()['access_token']}"}


def test_conversations_sync_is_versioned_and_private(client):
    owner_headers = _create_conversation_user(client, "conversation-owner@example.com")
    other_headers = _create_conversation_user(client, "conversation-other@example.com")
    payload = {
        "title": "Projet ZeroCode",
        "messages": [
            {"id": "m1", "role": "user", "content": "Inspecte mon projet"},
            {"id": "m2", "role": "assistant", "content": "Je commence."},
        ],
        "folder": "Projets",
        "tags": ["Python", "Cloud"],
        "pinned": True,
        "archived": False,
        "version": 0,
    }

    created = client.put("/v1/conversations/thread-01", headers=owner_headers, json=payload)
    assert created.status_code == 200
    assert created.json()["version"] == 1

    listed = client.get("/v1/conversations", headers=owner_headers)
    assert listed.status_code == 200
    assert listed.json()[0]["title"] == "Projet ZeroCode"
    assert listed.json()[0]["folder"] == "Projets"
    assert listed.json()[0]["tags"] == ["Python", "Cloud"]

    other_payload = dict(payload, title="Autre compte")
    other_created = client.put("/v1/conversations/thread-01", headers=other_headers, json=other_payload)
    assert other_created.status_code == 200
    assert client.get("/v1/conversations", headers=other_headers).json()[0]["title"] == "Autre compte"
    assert client.get("/v1/conversations", headers=owner_headers).json()[0]["title"] == "Projet ZeroCode"

    changed = dict(payload, title="Titre modifié", version=1)
    updated = client.put("/v1/conversations/thread-01", headers=owner_headers, json=changed)
    assert updated.status_code == 200
    assert updated.json()["version"] == 2

    stale = dict(payload, title="Écrasement obsolète", version=1)
    assert client.put("/v1/conversations/thread-01", headers=owner_headers, json=stale).status_code == 409

    deleted = client.delete("/v1/conversations/thread-01", headers=owner_headers)
    assert deleted.status_code == 200
    assert client.get("/v1/conversations", headers=owner_headers).json() == []
    assert client.get("/v1/conversations", headers=other_headers).json()[0]["title"] == "Autre compte"


def test_guest_cannot_sync_conversations_or_attachments(client):
    guest = client.post("/v1/auth/guest")
    assert guest.status_code == 200
    headers = {"Authorization": f"Bearer {guest.json()['access_token']}"}

    assert client.get("/v1/conversations", headers=headers).status_code == 403
    payload = {
        "title": "Local only",
        "messages": [{"role": "user", "content": "Hello"}],
        "version": 0,
    }
    assert client.put("/v1/conversations/guest-thread", headers=headers, json=payload).status_code == 403
    assert client.delete("/v1/conversations/guest-thread", headers=headers).status_code == 403

    attachment = {
        "name": "note.txt",
        "mime_type": "text/plain",
        "kind": "text",
        "content_base64": "eA==",
    }
    assert client.get(
        "/v1/conversations/guest-thread/attachments",
        headers=headers,
    ).status_code == 403
    assert client.get(
        "/v1/conversations/guest-thread/attachments/file-01",
        headers=headers,
    ).status_code == 403
    assert client.put(
        "/v1/conversations/guest-thread/attachments/file-01",
        headers=headers,
        json=attachment,
    ).status_code == 403
    assert client.delete(
        "/v1/conversations/guest-thread/attachments/file-01",
        headers=headers,
    ).status_code == 403


def test_conversation_sync_rejects_oversized_messages(client):
    headers = _create_conversation_user(client, "conversation-size@example.com")
    payload = {
        "title": "Too large",
        "messages": [{"role": "user", "content": "x" * 120_001}],
        "version": 0,
    }
    assert client.put("/v1/conversations/thread-large", headers=headers, json=payload).status_code == 422



def test_conversation_attachments_sync_and_enforce_ownership(client):
    import base64

    owner_headers = _create_conversation_user(client, "attachment-owner@example.com")
    other_headers = _create_conversation_user(client, "attachment-other@example.com")
    payload = {
        "title": "Fichiers du projet",
        "messages": [{"id": "m1", "role": "user", "content": "Analyse ces fichiers"}],
        "version": 0,
    }
    assert client.put(
        "/v1/conversations/attachments-thread",
        headers=owner_headers,
        json=payload,
    ).status_code == 200

    raw_content = b"print('ZeroCode')\n"
    upload_payload = {
        "name": "main.py",
        "mime_type": "text/plain",
        "kind": "text",
        "content_base64": base64.b64encode(raw_content).decode("ascii"),
    }
    uploaded = client.put(
        "/v1/conversations/attachments-thread/attachments/file-01",
        headers=owner_headers,
        json=upload_payload,
    )
    assert uploaded.status_code == 200
    assert uploaded.json()["size"] == len(raw_content)

    from app.database import SessionLocal
    from app.models import ConversationAttachment
    from app.security import decrypt_secret

    with SessionLocal() as db:
        stored = db.get(ConversationAttachment, "file-01")
        assert stored is not None
        assert stored.content != raw_content
        assert decrypt_secret(stored.content.decode("ascii")) == upload_payload["content_base64"]

    listed = client.get(
        "/v1/conversations/attachments-thread/attachments",
        headers=owner_headers,
    )
    assert listed.status_code == 200
    assert listed.json()[0]["name"] == "main.py"
    assert "content_base64" not in listed.json()[0]

    downloaded = client.get(
        "/v1/conversations/attachments-thread/attachments/file-01",
        headers=owner_headers,
    )
    assert downloaded.status_code == 200
    assert base64.b64decode(downloaded.json()["content_base64"]) == raw_content

    assert client.get(
        "/v1/conversations/attachments-thread/attachments/file-01",
        headers=other_headers,
    ).status_code == 404
    assert client.get(
        "/v1/conversations/attachments-thread/attachments",
        headers=other_headers,
    ).status_code == 404
    assert client.delete(
        "/v1/conversations/attachments-thread/attachments/file-01",
        headers=other_headers,
    ).status_code == 200
    assert client.get(
        "/v1/conversations/attachments-thread/attachments/file-01",
        headers=owner_headers,
    ).status_code == 200
    assert client.delete(
        "/v1/conversations/attachments-thread/attachments/file-01",
        headers=owner_headers,
    ).status_code == 200

    invalid_name = dict(upload_payload, name="../secrets.txt")
    assert client.put(
        "/v1/conversations/attachments-thread/attachments/file-name",
        headers=owner_headers,
        json=invalid_name,
    ).status_code == 422

    invalid = dict(upload_payload, content_base64="not-base64")
    assert client.put(
        "/v1/conversations/attachments-thread/attachments/file-02",
        headers=owner_headers,
        json=invalid,
    ).status_code == 422

    too_large = dict(
        upload_payload,
        content_base64=base64.b64encode(b"x" * (32 * 1024 + 1)).decode("ascii"),
    )
    assert client.put(
        "/v1/conversations/attachments-thread/attachments/file-03",
        headers=owner_headers,
        json=too_large,
    ).status_code == 413

    first_part = dict(upload_payload, content_base64=base64.b64encode(b"a" * (20 * 1024)).decode("ascii"))
    second_part = dict(upload_payload, content_base64=base64.b64encode(b"b" * (12 * 1024)).decode("ascii"))
    over_total = dict(upload_payload, content_base64=base64.b64encode(b"c").decode("ascii"))
    assert client.put(
        "/v1/conversations/attachments-thread/attachments/file-total-1",
        headers=owner_headers,
        json=first_part,
    ).status_code == 200
    assert client.put(
        "/v1/conversations/attachments-thread/attachments/file-total-2",
        headers=owner_headers,
        json=second_part,
    ).status_code == 200
    assert client.put(
        "/v1/conversations/attachments-thread/attachments/file-total-3",
        headers=owner_headers,
        json=over_total,
    ).status_code == 413

    assert client.delete(
        "/v1/conversations/attachments-thread",
        headers=owner_headers,
    ).status_code == 200
    assert client.get(
        "/v1/conversations/attachments-thread/attachments",
        headers=owner_headers,
    ).status_code == 404


def test_guest_cannot_upload_conversation_attachments(client):
    guest = client.post("/v1/auth/guest")
    headers = {"Authorization": f"Bearer {guest.json()['access_token']}"}
    payload = {
        "name": "notes.txt",
        "mime_type": "text/plain",
        "kind": "text",
        "content_base64": "SGVsbG8=",
    }
    response = client.put(
        "/v1/conversations/guest-thread/attachments/file-01",
        headers=headers,
        json=payload,
    )
    assert response.status_code == 403



def test_deleted_conversation_stale_device_can_explicitly_restore_local_copy(client):
    headers = _create_conversation_user(client, "conversation-restore@example.com")
    original = {
        "title": "Travail hors ligne",
        "messages": [{"id": "m1", "role": "user", "content": "Version locale à préserver"}],
        "version": 0,
    }
    created = client.put("/v1/conversations/restore-thread", headers=headers, json=original)
    assert created.status_code == 200
    assert created.json()["version"] == 1

    assert client.delete("/v1/conversations/restore-thread", headers=headers).status_code == 200
    stale_update = dict(original, title="Modification hors ligne", version=1)
    conflict = client.put(
        "/v1/conversations/restore-thread",
        headers=headers,
        json=stale_update,
    )
    assert conflict.status_code == 409
    assert "does not exist" in conflict.json()["detail"]

    explicit_restore = dict(stale_update, version=0)
    restored = client.put(
        "/v1/conversations/restore-thread",
        headers=headers,
        json=explicit_restore,
    )
    assert restored.status_code == 200
    assert restored.json()["version"] == 1
    listed = client.get("/v1/conversations", headers=headers)
    assert listed.status_code == 200
    assert listed.json()[0]["title"] == "Modification hors ligne"



def test_attachment_quotas_are_enforced_across_existing_files(client):
    import base64

    headers = _create_conversation_user(client, "attachment-quota@example.com")
    conversation = {
        "title": "Quota des pièces jointes",
        "messages": [{"id": "m1", "role": "user", "content": "Fichiers"}],
        "version": 0,
    }
    assert client.put(
        "/v1/conversations/quota-thread", headers=headers, json=conversation
    ).status_code == 200

    small = {
        "name": "note.txt",
        "mime_type": "text/plain",
        "kind": "text",
        "content_base64": base64.b64encode(b"x").decode("ascii"),
    }
    for attachment_id in ("quota-1", "quota-2", "quota-3"):
        response = client.put(
            f"/v1/conversations/quota-thread/attachments/{attachment_id}",
            headers=headers,
            json=small,
        )
        assert response.status_code == 200

    over_count = client.put(
        "/v1/conversations/quota-thread/attachments/quota-4",
        headers=headers,
        json=small,
    )
    assert over_count.status_code == 413

    # Updating an existing attachment replaces its size; it must not count
    # the old version twice in the aggregate byte quota.
    replacement = dict(
        small,
        content_base64=base64.b64encode(b"updated").decode("ascii"),
    )
    updated = client.put(
        "/v1/conversations/quota-thread/attachments/quota-1",
        headers=headers,
        json=replacement,
    )
    assert updated.status_code == 200


def test_stream_fallback_detection_ignores_metadata_only_sse_events():
    from app.services import stream_event_has_output

    assert not stream_event_has_output(
        b'{"choices":[{"delta":{"role":"assistant"}}]}'
    )
    assert not stream_event_has_output(
        b'{"choices":[{"delta":{"content":""}}]}'
    )
    assert not stream_event_has_output(b'{"choices":[],"usage":{"total_tokens":1}}')
    assert not stream_event_has_output(b"not-json")
    assert stream_event_has_output(
        b'{"choices":[{"delta":{"content":"Bonjour"}}]}'
    )
    assert stream_event_has_output(
        b'{"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"name":"read_file"}}]}}]}'
    )
