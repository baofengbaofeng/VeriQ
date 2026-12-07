"""Verify that signed values are framework-independent.

The SSE writer recognizes a disconnected client through the same interface.
"""

import pytest

SECRET = "a" * 64
WHEN = 1_775_000_000.0


@pytest.mark.parametrize("name", ["veriq_report_v1", "veriq_inbox_read_through_v1"])
def test_signed_values_restore_current_payload(name):
    """Sign a cursor containing Chinese with both current stream purposes.

    Verify that the same byte sequence is read back.
    """
    from srv.core.signed_value import sign_value, verify_value

    def clock():
        return WHEN

    payload = '{"label":"通知", "seq":42}'
    wire = sign_value(SECRET, name, payload, clock=clock)
    assert verify_value(SECRET, name, wire, max_age_days=1, clock=clock) == payload.encode()


def test_signed_values_reject_changed_wrong_scope_expired_and_malformed_tokens():
    """Reject modified, wrong-purpose, expired, and malformed cursors, verifying the one-day expiry boundary."""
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
