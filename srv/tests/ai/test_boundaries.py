"""Cover provider credentials, input budgets, and output parsing boundaries.

Use identical key material, different request configurations, and malformed model responses.
"""

import json

import httpx
import pytest
from cryptography.exceptions import InvalidTag
from emulator import emulator

from srv.core.contracts import canonical_bytes
from srv.credentials.crypto import Keyring
from srv.ai.providers import DraftContext, ProviderGateway, limit_response
from srv.config.settings import resolve_settings_values


def test_provider_key_ciphertext_is_not_a_business_credential():
    """Initialize credential and provider keyrings with the same key bytes.

    Check that changing the purpose or workspace prevents authenticated decryption.
    """
    business = Keyring("primary", {"primary": bytes(32)})
    provider = Keyring("primary", {"primary": bytes(32)}, purpose="veriq-ai-provider-v1")
    ciphertext = provider.encrypt("workspace", "ref", "version", "synthetic-api-key")
    assert provider.decrypt("workspace", "ref", "version", ciphertext) == "synthetic-api-key"
    with pytest.raises(InvalidTag):
        business.decrypt("workspace", "ref", "version", ciphertext)
    with pytest.raises(InvalidTag):
        provider.decrypt("other-workspace", "ref", "version", ciphertext)


def test_token_bound_includes_unicode_system_schema_and_all_context():
    """Build the context from a Chinese requirement and a long structural description.

    Verify the budget upper bound counts the full request bytes, including system messages, plus a fixed
    margin.
    """
    value = DraftContext(
        {"requirement": "中文" * 100, "data": {"selected": "x" * 2000}},
        {"type": "string", "description": "x" * 3000},
        128,
    )
    assert value.input_bound() == len(canonical_bytes(value.messages())) + 8192
    assert (
        value.input_bound()
        > len(canonical_bytes(value.context)) + len(canonical_bytes(value.schema)) + 8192
    )


def test_ai_endpoint_allowlist_uses_normal_environment_precedence(monkeypatch, tmp_path):
    """Provide a different address from the file, environment variable, and explicit argument.

    Verify the provider endpoint allowlist follows the service settings override order.
    """
    config = tmp_path / "config.json"
    config.write_text(json.dumps({"ai_allowed_base_urls": ["https://file.example/v1"]}))
    monkeypatch.setenv("VERIQ_AI_ALLOWED_BASE_URLS", '["https://environment.example/v1"]')
    assert resolve_settings_values(config)["ai_allowed_base_urls"] == [
        "https://environment.example/v1"
    ]
    assert resolve_settings_values(
        config, {"ai_allowed_base_urls": ["https://override.example/v1"]}
    )["ai_allowed_base_urls"] == ["https://override.example/v1"]


async def test_gateway_rejects_encoded_response_before_decompression():
    """Provide a provider response declaring a compressed encoding.

    Check the gateway error code and exception type before reading any decompressed content.
    """
    response = httpx.Response(200, headers={"Content-Encoding": "gzip"})
    with pytest.raises(ValueError, match="AI_RESPONSE_ENCODING"):
        await limit_response(response)


async def test_fix1_sdk_raw_unicode_failure_retains_usage():
    """Have the provider return content containing an isolated surrogate code point.

    Confirm that a failed generation still retains the exact input and output usage reported by the protocol.
    """
    async with emulator() as model:
        model.raw_content = "\ud800"
        gateway = ProviderGateway(
            {"adapter": "OPENAI_COMPATIBLE", "model": "emulator", "baseURL": model.base_url},
            "synthetic-key",
        )
        reply = await gateway.generate(
            DraftContext({"requirement": "REQ-1"}, {"type": "object"}, 128)
        )
        assert reply.error_code == "AI_INVALID_JSON"
        assert reply.output is None
        assert (reply.input_tokens, reply.output_tokens) == (80, 40)
        assert len(model.calls) == 1
