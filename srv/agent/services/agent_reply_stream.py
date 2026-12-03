"""Limit secret echo in provider conversation deltas.

Before every write, recheck whether the current logged-in employee may still receive this session's
events.
"""

import re
from collections.abc import Awaitable, Callable
from typing import Any

from srv.core.problem import Problem
from srv.reports.services.report import protected_string_variants, redact

_REFERENCE_MARKERS = ("secretRef", "{{secret")


class ReplyStreamRedactor:
    """Retain only short tails that could complete a secret or credential reference marker.

    Ordinary replies still display immediately, while patterns spanning arbitrary delta boundaries
    do not leak.
    """

    def __init__(self, secrets: set[str]):
        """Reuse the report redaction encoding set.

        Complete-pattern replacement and incomplete-tail detection share one source, so neither
        write path misses an encoding.
        """
        variants = protected_string_variants(secrets)
        self._match = (
            re.compile("|".join(re.escape(item) for item in variants)) if variants else None
        )
        self._patterns = (*variants, *_REFERENCE_MARKERS)
        self._pending = ""
        self._withheld_reference = False

    def _stable_end(self, text: str) -> int:
        """Return the first position that could still combine with future deltas into a protected pattern.

        Only tail substrings starting with a pattern's first character need checking.
        """
        end = len(text)
        for pattern in self._patterns:
            start = max(0, len(text) - len(pattern) + 1)
            while (match := text.find(pattern[0], start, end)) != -1:
                if pattern.startswith(text[match:]):
                    end = match
                    break
                start = match + 1
        return end

    def _emit(self, text: str, end: int) -> str:
        """Consume a complete secret before the safe boundary as a whole.

        Even when it crosses the candidate tail, its second half is never released as an ordinary
        delta.
        """
        pieces: list[str] = []
        last = 0
        if self._match is not None:
            for match in self._match.finditer(text):
                if match.start() >= end:
                    break
                pieces.extend((text[last : match.start()], "[REDACTED]"))
                last = match.end()
        end = max(end, last)
        self._pending = text[end:]
        return "".join((*pieces, text[last:end]))

    def feed(self, fragment: str) -> str:
        """Join the possibly split tail before checking this batch.

        Once a credential reference marker appears, suppress the current batch and later text until
        the completion event replaces the reply.
        """
        if self._withheld_reference:
            return ""
        text = self._pending + fragment
        if any(marker in text for marker in _REFERENCE_MARKERS):
            self._withheld_reference = True
            self._pending = ""
            return "[WITHHELD_REFERENCE]"
        return self._emit(text, self._stable_end(text))

    def finish(self) -> str:
        """After the model completes successfully, no further deltas can join.

        A retained tail lacking a complete match is handled as ordinary text or a complete secret.
        """
        return self._emit(self._pending, len(self._pending))


def sanitize_stream_reply(value: Any, protected: set[str]) -> Any:
    """Check the complete domain reply again before settlement.

    Reference markers are detected before replacing known secrets, so overlapping references are not
    missed.
    """
    if isinstance(value, str) and any(marker in value for marker in _REFERENCE_MARKERS):
        return "[WITHHELD_REFERENCE]"
    return redact(value, protected)


def guard_agent_stream(
    authorize: Callable[[], Awaitable[str | None]],
    emit: Callable[[str, dict[str, Any]], Awaitable[None]],
) -> Callable[[str, dict[str, Any]], Awaitable[bool]]:
    """Combine an independent authorization transaction with network sending.

    When the session is archived or employee rights are revoked, live writes for this turn close
    while cost settlement continues.
    """
    revoked = False

    async def publish(event: str, data: dict[str, Any]) -> bool:
        """Re-read authorization before emitting this frame.

        An explicit loss of access only closes output; non-authorization problems such as
        configuration errors are handled normally by the caller.
        """
        nonlocal revoked
        if revoked:
            return False
        try:
            if await authorize():
                revoked = True
                return False
        except Problem as problem:
            if (
                problem.status not in {401, 403, 404, 410}
                and problem.code != "AGENT_SESSION_ARCHIVED"
            ):
                raise
            revoked = True
            return False
        await emit(event, data)
        return True

    return publish
