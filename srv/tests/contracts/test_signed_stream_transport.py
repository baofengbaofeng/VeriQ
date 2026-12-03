"""现有签名值与框架无关，SSE 写入端可统一识别连接断开。"""

import pytest

SECRET = "a" * 64
WHEN = 1_775_000_000.0


@pytest.mark.parametrize("name", ["veriq_report_v1", "veriq_inbox_read_through_v1"])
def test_signed_values_restore_current_payload(name):
    """用两个现行流用途签发带中文的游标，并验证读回同一字节序列。"""
    from srv.core.signed_value import sign_value, verify_value

    def clock():
        return WHEN

    payload = '{"label":"通知", "seq":42}'
    wire = sign_value(SECRET, name, payload, clock=clock)
    assert verify_value(SECRET, name, wire, max_age_days=1, clock=clock) == payload.encode()


def test_signed_values_reject_changed_wrong_scope_expired_and_malformed_tokens():
    """拒绝被改写、用途不符、过期及畸形的游标，验证一天期限边界。"""
    from srv.core.signed_value import sign_value, verify_value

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
    ]
    for secret, name, bad, timestamp in cases:
        assert verify_value(secret, name, bad, max_age_days=1, clock=lambda: timestamp) is None
    assert (
        verify_value(SECRET, "cursor", token, max_age_days=1, clock=lambda: WHEN + 86_400)
        == b"payload"
    )


async def test_transport_flush_bridges_socket_close_without_swallowing_application_errors():
    from srv.transport.stream_transport import StreamDisconnected, flush_stream

    async def closed():
        raise ConnectionResetError()

    async def failed():
        raise ValueError("unrelated application failure")

    with pytest.raises(StreamDisconnected) as caught:
        await flush_stream(closed)
    assert isinstance(caught.value.__cause__, ConnectionResetError)
    with pytest.raises(ValueError, match="application failure"):
        await flush_stream(failed)
