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


from app.services import identity_reply_for


def test_identity_question_gets_deterministic_zero_code_answer():
    answer = identity_reply_for([{"role": "user", "content": "Qui est tu ZeroCode ?"}])
    assert answer is not None
    assert answer.startswith("Je suis ZeroCode")
    assert "H@CKERBOY" in answer


def test_identity_question_is_detected_without_accents_or_punctuation():
    answer = identity_reply_for([{"role": "user", "content": "Qui es-tu ?"}])
    assert answer is not None
    assert "Je suis ZeroCode" in answer


def test_unrelated_question_keeps_normal_model_routing():
    assert identity_reply_for([{"role": "user", "content": "Comment créer une API FastAPI ?"}]) is None


def test_identity_detection_does_not_claim_identity_for_provider_question():
    assert identity_reply_for([{"role": "user", "content": "Quel modèle utilises-tu ?"}]) is None
