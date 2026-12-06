"""Result reduction merges multiple Attempt results by fixed priority.

It validates a single test's execution evidence from plan and event timing. aggregate merges
results. reduce_test returns business, cleanup, and evidence facts while retaining blocking observer
information, reused by online completion and offline import without database access.
"""

from typing import Any

PRIORITY = ["ERROR", "INCOMPLETE", "FAILED", "CANCELLED", "UNSTABLE", "SKIPPED", "PASSED"]
STAGES = {"BEFORE": 0, "RESPONSE": 1, "AFTER": 2, "FINALIZE": 3}
_PAGE_CLEANUP_ERRORS = {"PAGE_CLEANUP_FAILED", "PAGE_CLEANUP_UNAVAILABLE"}


def _cleanup_phase(outcome: str) -> str:
    if outcome == "CANCELLED":
        return "CLEANUP_CANCELLED"
    if outcome in {"PASSED", "UNSTABLE", "SKIPPED"}:
        return "CLEANUP_SUCCESS"
    return "CLEANUP_FAILURE"


def aggregate(outcomes: list[str]) -> str:
    """Merge execution outcomes by business priority; failure outranks unstable and pass."""
    return next((o for o in PRIORITY if o in outcomes), "INCOMPLETE")


Fact = dict[str, Any]


class _EventIndex:
    """Locate event facts and their relative positions in the delivered stream."""

    def __init__(self, events: list[Fact]) -> None:
        self.positions = {id(e): i for i, e in enumerate(events)}
        self.starts = {e.get("stepId"): e for e in events if e["type"] == "STEP_STARTED"}
        self.finished = {e.get("stepId"): e for e in events if e["type"] == "STEP_FINISHED"}
        self.assertions = {
            (e.get("stepId"), e.get("assertionId")): e
            for e in events
            if e["type"] == "ASSERTION_RESULT"
        }
        self.observers = {
            (e.get("stepId"), e["payload"]["observerId"]): e
            for e in events
            if e["type"] == "OBSERVER_RESULT"
        }

    def before(self, a: Fact, b: Fact) -> bool:
        """Compare the original positions of two events."""
        return self.positions[id(a)] < self.positions[id(b)]

    def between(self, start: Fact | None, event: Fact, end: Fact) -> bool:
        """Check whether an event falls inside its step boundaries."""
        return start is not None and self.before(start, event) and self.before(event, end)


def _lifecycle(events: list[Fact], cleanup: str) -> tuple[bool, str, list[int]]:
    attempt_starts = [i for i, e in enumerate(events) if e["type"] == "ATTEMPT_STARTED"]
    attempt_ends = [i for i, e in enumerate(events) if e["type"] == "ATTEMPT_FINISHED"]
    cleanups = [i for i, e in enumerate(events) if e["type"] == "CLEANUP_RESULT"]
    cleanup_error = "CLEANUP_FAILED"
    lifecycle = len(attempt_starts) == len(attempt_ends) == len(cleanups) == 1
    if lifecycle:
        begin, end, clean = attempt_starts[0], attempt_ends[0], cleanups[0]
        lifecycle &= begin < clean < end and events[clean]["payload"]["cleanupStatus"] == cleanup
        reason = events[clean]["payload"].get("errorCode")
        if lifecycle and reason in _PAGE_CLEANUP_ERRORS:
            cleanup_error = reason
        # Outside Attempt start and finish, only ARTIFACT_CREATED and LOG are allowed; steps,
        # assertions, observers, and variable extraction must be within the interval and before
        # cleanup. Start, finish, and cleanup records must each be unique, and cleanup must lie
        # between start and finish and agree with the manifest state. Invalid timing makes evidence
        # incomplete.
        lifecycle &= all(
            begin < i < end
            or e["type"] in {"ATTEMPT_STARTED", "ATTEMPT_FINISHED", "ARTIFACT_CREATED", "LOG"}
            for i, e in enumerate(events)
        )
        lifecycle &= all(
            i < clean
            for i, e in enumerate(events)
            if e["type"]
            in {
                "STEP_STARTED",
                "STEP_FINISHED",
                "ASSERTION_RESULT",
                "OBSERVER_RESULT",
                "VARIABLE_EXTRACTED",
            }
        )
    return lifecycle, cleanup_error, attempt_ends


def _rank(step: dict[str, Any], assertion: dict[str, Any]) -> tuple[int, int]:
    return STAGES[assertion["stage"]], step["assertions"].index(assertion)


class _Outcomes:
    """Accumulate all step outcomes alongside those that determine the cleanup phase."""

    def __init__(self, business: str) -> None:
        self.all: list[str] = []
        self.business = [business]

    def observe(self, outcome: str, *, cleanup: bool) -> None:
        """Accumulate cleanup outcomes separately from the original business result."""
        self.all.append(outcome)
        if not cleanup:
            self.business.append(outcome)

    def aggregate(self) -> str:
        """Summarize the observed outcomes using the published outcome priority."""
        return aggregate(self.all)


class _StepReduction:
    """Accumulate completeness, validity and outcomes for one selected plan."""

    def __init__(self, planned_steps: list[Fact], events: list[Fact], business: str) -> None:
        self.events = _EventIndex(events)
        self.selected_cleanup = _cleanup_phase(business)
        self.steps = {
            s["id"]: s
            for s in planned_steps
            if not s.get("phase", "").startswith("CLEANUP_") or s["phase"] == self.selected_cleanup
        }
        self.valid = (
            len({s["id"] for s in planned_steps})
            == len(planned_steps)
            == len({s["order"] for s in planned_steps})
        )
        self.complete = bool(self.steps)
        self.outcomes = _Outcomes(business)
        self.blocked_observers: list[dict[str, str]] = []

    def _observe(self, outcome: str, step: dict[str, Any]) -> None:
        self.outcomes.observe(outcome, cleanup=step.get("phase") == self.selected_cleanup)

    def _ancestor(self, parent: str, child: str) -> bool:
        seen = set()
        while child in self.steps and child not in seen:
            seen.add(child)
            child = self.steps[child].get("parentId", "")
            if child == parent:
                return True
        return False

    def _block_assertion(
        self, fact: dict[str, Any]
    ) -> tuple[dict[str, Any], dict[str, Any]] | None:
        payload = fact["payload"]
        blocker = self.steps.get(payload.get("blockedByStepId"))
        if not blocker:
            return None
        aid = payload.get("blockedByAssertionId")
        expected = next((a for a in blocker["assertions"] if a["id"] == aid), None)
        actual = self.events.assertions.get((blocker["id"], aid))
        if not expected or not actual or expected["severity"] != actual["payload"]["severity"]:
            return None
        if (
            (expected.get("datasetExpected") is True and actual["payload"]["status"] == "ERROR")
            or (expected["severity"] == "BLOCK" and actual["payload"]["status"] == "FAILED")
        ) and self.events.before(actual, fact):
            return blocker, expected
        return None

    def _skipped(
        self, step: dict[str, Any], fact: dict[str, Any], assertion: dict[str, Any] | None = None
    ) -> bool:
        payload = fact["payload"]
        blocker = self.steps.get(payload.get("blockedByStepId"))
        if not blocker or blocker["order"] > step["order"]:
            return False
        prepare_blocks_main = blocker.get("phase") == "PREPARE" and not step.get("phase")
        if blocker.get("phase") != step.get("phase") and not prepare_blocks_main:
            return False
        if payload.get("blockedByAssertionId"):
            cause = self._block_assertion(fact)
            if not cause:
                return False
            _, expected = cause
            if blocker["id"] == step["id"]:
                return assertion is not None and _rank(blocker, expected) < _rank(step, assertion)
            if self._ancestor(blocker["id"], step["id"]):
                return bool(expected["stage"] == "BEFORE")
        # A cross-step blocker must come from a finished sibling step that required stopping; its
        # exit affects only subsequent steps in the current invocation and their descendants.
        scope = blocker.get("parentId")
        actual = self.events.finished.get(blocker["id"])
        return bool(
            blocker["order"] < step["order"]
            and not self._ancestor(blocker["id"], step["id"])
            and (scope is None or self._ancestor(scope, step["id"]))
            and (blocker["failurePolicy"] != "CONTINUE" or prepare_blocks_main)
            and actual
            and actual["payload"]["status"] in {"FAILED", "ERROR"}
            and self.events.before(actual, fact)
        )

    def check_step(self, step: Fact, required: bool) -> None:
        """Validate a selected step and consume the assertion and observer results."""
        sid = step["id"]
        parent = self.steps.get(step.get("parentId"))
        if step.get("parentId"):
            self.valid &= (
                parent is not None
                and parent["order"] < step["order"]
                and parent.get("phase") == step.get("phase")
            )
        self.valid &= len({a["id"] for a in step["assertions"]}) == len(step["assertions"])
        fact = self.events.finished.get(sid)
        if not fact:
            self.complete &= not required
            return
        status = fact["payload"]["status"]
        self._observe(status, step)
        if status == "SKIPPED":
            self.valid &= self._skipped(step, fact)
            self.valid &= sid not in self.events.starts and not any(
                k[0] == sid for k in [*self.events.assertions, *self.events.observers]
            )
            return
        start = self.events.starts.get(sid)
        self.valid &= start is not None and self.events.before(start, fact)
        if parent:
            ps, pe = self.events.starts.get(parent["id"]), self.events.finished.get(parent["id"])
            self.valid &= (
                ps is not None
                and pe is not None
                and start is not None
                and self.events.before(ps, start)
                and self.events.before(fact, pe)
            )
        self._check_assertions(step, fact, required)
        self._check_observers(step, fact, required)

    def _check_assertions(self, step: Fact, fact: Fact, required: bool) -> None:
        sid = step["id"]
        start = self.events.starts.get(sid)
        status = fact["payload"]["status"]
        seen_assertions: list[tuple[tuple[int, int], int]] = []
        for assertion in step["assertions"]:
            actual = self.events.assertions.get((sid, assertion["id"]))
            if not actual:
                self.complete &= not required
                continue
            self.valid &= actual["payload"]["severity"] == assertion["severity"]
            self.valid &= self.events.between(start, actual, fact)
            seen_assertions.append((_rank(step, assertion), self.events.positions[id(actual)]))
            if actual["payload"]["status"] == "SKIPPED":
                self.valid &= self._skipped(step, actual, assertion)
            elif actual["payload"]["status"] == "ERROR":
                self._observe("ERROR", step)
                self.valid &= assertion.get("datasetExpected") is True and status == "ERROR"
            elif actual["payload"]["status"] == "FAILED" and assertion["severity"] != "WARN":
                self._observe("FAILED", step)
            if actual["payload"]["status"] != "SKIPPED":
                self._check_children(sid, assertion, actual)
        ordered = [pos for _, pos in sorted(seen_assertions)]
        self.valid &= ordered == sorted(ordered)

    def _check_children(self, sid: str, assertion: Fact, actual: Fact) -> None:
        # For an actually executed parent assertion, BEFORE must precede the started direct
        # child steps, while AFTER and other phases must wait for child completion. When a
        # child-completion event is required but missing, the timing is invalid.
        for child in self.steps.values():
            if child.get("parentId") != sid or child["id"] not in self.events.starts:
                continue
            boundary = (
                self.events.starts[child["id"]]
                if assertion["stage"] == "BEFORE"
                else self.events.finished.get(child["id"])
            )
            self.valid &= boundary is not None and (
                self.events.before(actual, boundary)
                if assertion["stage"] == "BEFORE"
                else self.events.before(boundary, actual)
            )

    def _check_observers(self, step: Fact, fact: Fact, required: bool) -> None:
        sid = step["id"]
        start = self.events.starts.get(sid)
        status = fact["payload"]["status"]
        cause = self._block_assertion(fact)
        observer_block = bool(
            status in {"FAILED", "ERROR"}
            and cause
            and cause[0]["id"] == sid
            and cause[1]["stage"] != "FINALIZE"
        )
        for observer in step["observers"]:
            actual = self.events.observers.get((sid, observer))
            if actual:
                self.valid &= self.events.between(start, actual, fact)
                for assertion in step["assertions"]:
                    terminal = self.events.assertions.get((sid, assertion["id"]))
                    if (
                        assertion["stage"] == "FINALIZE"
                        and terminal
                        and terminal["payload"]["status"] != "SKIPPED"
                    ):
                        self.valid &= self.events.before(actual, terminal)
            elif observer_block:
                self.blocked_observers.append(
                    {
                        "stepId": sid,
                        "observerId": observer,
                        "blockedByStepId": sid,
                        "blockedByAssertionId": fact["payload"]["blockedByAssertionId"],
                    }
                )
            else:
                self.complete &= not required

    def check_order_and_keys(self, events: list[Fact]) -> None:
        """Check sibling order, duplicate events and references outside the plan."""
        # Adjacent steps under the same parent compare in plan order, including at the top level.
        # Actually executed child steps must fall strictly within the parent. When comparing adjacent
        # steps, use the right side's start as the bound, or its finish when the start event is missing.
        for parent_id in {s.get("parentId") for s in self.steps.values()}:
            siblings = sorted(
                (s for s in self.steps.values() if s.get("parentId") == parent_id),
                key=lambda s: s["order"],
            )
            for left, right in zip(siblings, siblings[1:]):
                previous_end, next_start = (
                    self.events.finished.get(left["id"]),
                    self.events.starts.get(right["id"], self.events.finished.get(right["id"])),
                )
                if previous_end and next_start:
                    self.valid &= self.events.before(previous_end, next_start)
        checks: list[tuple[set[Any], str, set[Any]]] = [
            (set(self.events.starts), "STEP_STARTED", set(self.steps)),
            (set(self.events.finished), "STEP_FINISHED", set(self.steps)),
            (
                set(self.events.assertions),
                "ASSERTION_RESULT",
                {(sid, a["id"]) for sid, s in self.steps.items() for a in s["assertions"]},
            ),
            (
                set(self.events.observers),
                "OBSERVER_RESULT",
                {(sid, o) for sid, s in self.steps.items() for o in s["observers"]},
            ),
        ]
        for keys, kind, allowed in checks:
            self.valid &= len(keys) == sum(e["type"] == kind for e in events) and keys <= allowed


def reduce_test(
    plan: dict[str, Any],
    events: list[dict[str, Any]],
    manifest: dict[str, Any],
    *,
    evidence_complete: bool,
    cancel_requested: bool = False,
) -> dict[str, Any]:
    """Merge execution facts in step and assertion occurrence order.

    Blocking points are preserved and redundant pass records omitted.
    """
    business = manifest["businessOutcome"]
    planned_steps = plan["steps"]
    cleanup = manifest["cleanupStatus"]
    reduction = _StepReduction(planned_steps, events, business)
    lifecycle, cleanup_error, attempt_ends = _lifecycle(events, cleanup)
    if any(step.get("phase") == reduction.selected_cleanup for step in reduction.steps.values()):
        reduction.valid &= cleanup != "NOT_REQUIRED"
    for step in reduction.steps.values():
        required = (
            not (cancel_requested and business == "CANCELLED")
            or step.get("phase") == reduction.selected_cleanup
        )
        reduction.check_step(step, required)
    reduction.check_order_and_keys(events)
    reduction.complete &= evidence_complete and lifecycle
    if business != "CANCELLED" and any(step.get("phase") for step in planned_steps):
        reduction.valid &= (
            _cleanup_phase(aggregate(reduction.outcomes.business)) == reduction.selected_cleanup
        )
    return _terminal_result(
        reduction, manifest, [events[index]["payload"] for index in attempt_ends], cleanup_error
    )


def _terminal_result(
    reduction: _StepReduction, manifest: Fact, terminals: list[Fact], cleanup_error: str
) -> Fact:
    business, cleanup = manifest["businessOutcome"], manifest["cleanupStatus"]
    reduction.outcomes.all.append(business)
    if cleanup == "FAILED":
        reduction.outcomes.all.append("ERROR")
    if cleanup == "PENDING":
        reduction.outcomes.all.append("INCOMPLETE")
    reported = reduction.outcomes.aggregate()
    for terminal in terminals:
        reduction.valid &= terminal["outcome"] == reported and terminal["cleanupStatus"] == cleanup
        reduction.outcomes.all.append(terminal["outcome"])
    reduction.complete &= reduction.valid
    if not reduction.complete:
        reduction.outcomes.all.append("INCOMPLETE")
    return {
        "outcome": reduction.outcomes.aggregate(),
        "business": business,
        "cleanup": cleanup,
        "evidence": "COMPLETE" if reduction.complete else "INCOMPLETE",
        "stepOutcomes": reduction.outcomes.all,
        **(
            {"blockedObservers": reduction.blocked_observers} if reduction.blocked_observers else {}
        ),
        **({"errorCode": cleanup_error} if cleanup == "FAILED" else {}),
    }


def retry_is_safe(
    has_potential_writes: bool | None,
    observed: str | None,
    fixture_declared: bool,
    cleanup_status: str,
) -> bool:
    """Decide whether a failure allows whole-case retry.

    Unsafe side-effect scenarios return False to forbid replay. retry_is_safe follows this file's
    boundary and returns a stable Problem on failure.
    """
    return (fixture_declared and cleanup_status == "SUCCEEDED") or (
        has_potential_writes is False and observed == "READ_ONLY_OBSERVED"
    )
