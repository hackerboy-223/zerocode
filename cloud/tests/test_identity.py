from app.schemas import ChatRequest
from app.services import IDENTITY_SYSTEM_PROMPT, build_upstream_payload


def test_upstream_payload_always_includes_zero_code_identity():
    request = ChatRequest(
        model="auto",
        messages=[{"role": "user", "content": "Qui es-tu ?"}],
        stream=True,
    )

    payload = build_upstream_payload(request, "provider-model")

    assert payload["model"] == "provider-model"
    assert payload["messages"][0] == {
        "role": "system",
        "content": IDENTITY_SYSTEM_PROMPT,
    }
    assert payload["messages"][1] == {
        "role": "user",
        "content": "Qui es-tu ?",
    }


def test_zero_code_identity_is_kept_with_client_system_messages():
    request = ChatRequest(
        model="auto",
        messages=[
            {"role": "system", "content": "Réponds brièvement."},
            {"role": "user", "content": "Présente-toi."},
        ],
    )

    payload = build_upstream_payload(request, "provider-model")

    assert payload["messages"][0]["content"] == IDENTITY_SYSTEM_PROMPT
    assert payload["messages"][1]["content"] == "Réponds brièvement."
    assert payload["messages"][2]["content"] == "Présente-toi."
