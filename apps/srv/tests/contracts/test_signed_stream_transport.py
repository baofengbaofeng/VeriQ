"""现有签名值与框架无关，SSE 写入端可统一识别连接断开。"""

import pytest
from tornado.iostream import StreamClosedError
from tornado.web import create_signed_value, decode_signed_value

SECRET = "a" * 64
WHEN = 1_775_000_000.0


@pytest.mark.parametrize("name", ["veriq_report_v1", "veriq_inbox_read_through_v1"])
def test_signed_values_are_byte_compatible_with_tornado_v2(name):
    from veriq_server.signed_value import sign_value, verify_value

    def clock():
        return WHEN

    payload = '{"label":"通知", "seq":42}'
    legacy = create_signed_value(SECRET, name, payload, version=2, clock=clock)
    wire = sign_value(SECRET, name, payload, clock=clock)
    assert wire == legacy
    assert verify_value(SECRET, name, legacy, max_age_days=1, clock=clock) == payload.encode()
    assert decode_signed_value(SECRET, name, wire, clock=clock, min_version=2) == payload.encode()


def test_signed_values_reject_altered_wrong_scope_expired_and_v1_tokens():
    from veriq_server.signed_value import sign_value, verify_value

    def clock():
        return WHEN

    token = sign_value(SECRET, "cursor", b"payload", clock=clock)
    cases = [
        (SECRET, "cursor", token + b"0", WHEN),
        (SECRET, "other", token, WHEN),
        ("different-key", "cursor", token, WHEN),
        (SECRET, "cursor", token, WHEN + 86_401),
        (SECRET, "cursor", b"2|1:0|oversized:field|", WHEN),
        (SECRET, "cursor", "\ud800", WHEN),
        (
            SECRET,
            "cursor",
            create_signed_value(SECRET, "cursor", "value", version=1, clock=clock),
            WHEN,
        ),
    ]
    for secret, name, bad, timestamp in cases:
        assert verify_value(secret, name, bad, max_age_days=1, clock=lambda: timestamp) is None
    assert (
        verify_value(SECRET, "cursor", token, max_age_days=1, clock=lambda: WHEN + 86_400)
        == b"payload"
    )


async def test_transport_flush_bridges_framework_close_without_swallowing_application_errors():
    from veriq_server.stream_transport import StreamDisconnected, flush_stream

    async def closed():
        raise StreamClosedError()

    async def failed():
        raise ValueError("unrelated application failure")

    with pytest.raises(StreamDisconnected):
        await flush_stream(closed)
    with pytest.raises(ValueError, match="application failure"):
        await flush_stream(failed)
