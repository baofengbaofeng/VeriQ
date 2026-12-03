"""
结果归约按固定优先级合并多个 Attempt 的结果，并依据计划和事件时序校验单次测试的执行证据。

aggregate 合并结果。reduce_test 返回业务、清理和证据事实，并保留阻塞观察器信息，
供在线完成和离线导入复用，无需访问数据库。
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
    """按业务优先级归并执行结果，失败优先于不稳定和通过。"""
    return next((o for o in PRIORITY if o in outcomes), "INCOMPLETE")


def reduce_test(
    plan: dict[str, Any],
    events: list[dict[str, Any]],
    manifest: dict[str, Any],
    *,
    evidence_complete: bool,
    cancel_requested: bool = False,
) -> dict[str, Any]:
    """按步骤和断言发生顺序归并执行事实，保留阻塞点并省略冗余通过记录。"""
    business = manifest["businessOutcome"]
    selected_cleanup = _cleanup_phase(business)
    planned_steps = plan["steps"]
    steps = {
        s["id"]: s
        for s in planned_steps
        if not s.get("phase", "").startswith("CLEANUP_") or s["phase"] == selected_cleanup
    }
    positions = {id(e): i for i, e in enumerate(events)}
    starts = {e.get("stepId"): e for e in events if e["type"] == "STEP_STARTED"}
    finished = {e.get("stepId"): e for e in events if e["type"] == "STEP_FINISHED"}
    assertions = {
        (e.get("stepId"), e.get("assertionId")): e
        for e in events
        if e["type"] == "ASSERTION_RESULT"
    }
    observers = {
        (e.get("stepId"), e["payload"]["observerId"]): e
        for e in events
        if e["type"] == "OBSERVER_RESULT"
    }
    attempt_starts = [i for i, e in enumerate(events) if e["type"] == "ATTEMPT_STARTED"]
    attempt_ends = [i for i, e in enumerate(events) if e["type"] == "ATTEMPT_FINISHED"]
    cleanups = [i for i, e in enumerate(events) if e["type"] == "CLEANUP_RESULT"]
    cleanup = manifest["cleanupStatus"]
    cleanup_error = "CLEANUP_FAILED"
    lifecycle = len(attempt_starts) == len(attempt_ends) == len(cleanups) == 1
    if lifecycle:
        begin, end, clean = attempt_starts[0], attempt_ends[0], cleanups[0]
        lifecycle &= begin < clean < end and events[clean]["payload"]["cleanupStatus"] == cleanup
        reason = events[clean]["payload"].get("errorCode")
        if lifecycle and reason in _PAGE_CLEANUP_ERRORS:
            cleanup_error = reason
        # Attempt 起止之外只允许 ARTIFACT_CREATED 和 LOG，步骤、断言、观察器及变量提取须在区间内且先于清理。
        # 起止和清理记录各须唯一，清理须位于起止之间且与清单状态一致。时序无效会使证据不完整。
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
    complete = bool(steps) and evidence_complete and lifecycle
    valid = (
        len({s["id"] for s in planned_steps})
        == len(planned_steps)
        == len({s["order"] for s in planned_steps})
    )
    if any(step.get("phase") == selected_cleanup for step in steps.values()):
        valid &= cleanup != "NOT_REQUIRED"
    outcomes: list[str] = []
    business_outcomes = [business]
    blocked_observers: list[dict[str, str]] = []

    def observe(outcome: str, step: dict[str, Any]) -> None:
        outcomes.append(outcome)
        if step.get("phase") != selected_cleanup:
            business_outcomes.append(outcome)

    def before(a: dict[str, Any], b: dict[str, Any]) -> bool:
        return positions[id(a)] < positions[id(b)]

    def ancestor(parent: str, child: str) -> bool:
        seen = set()
        while child in steps and child not in seen:
            seen.add(child)
            child = steps[child].get("parentId", "")
            if child == parent:
                return True
        return False

    def rank(step: dict[str, Any], assertion: dict[str, Any]) -> tuple[int, int]:
        return STAGES[assertion["stage"]], step["assertions"].index(assertion)

    def block_assertion(fact: dict[str, Any]) -> tuple[dict[str, Any], dict[str, Any]] | None:
        payload = fact["payload"]
        blocker = steps.get(payload.get("blockedByStepId"))
        if not blocker:
            return None
        aid = payload.get("blockedByAssertionId")
        expected = next((a for a in blocker["assertions"] if a["id"] == aid), None)
        actual = assertions.get((blocker["id"], aid))
        if (
            expected
            and actual
            and expected["severity"] == actual["payload"]["severity"]
            and (
                (expected.get("datasetExpected") is True and actual["payload"]["status"] == "ERROR")
                or (expected["severity"] == "BLOCK" and actual["payload"]["status"] == "FAILED")
            )
            and before(actual, fact)
        ):
            return blocker, expected
        return None

    def skipped(
        step: dict[str, Any], fact: dict[str, Any], assertion: dict[str, Any] | None = None
    ) -> bool:
        payload = fact["payload"]
        blocker = steps.get(payload.get("blockedByStepId"))
        if not blocker or blocker["order"] > step["order"]:
            return False
        prepare_blocks_main = blocker.get("phase") == "PREPARE" and not step.get("phase")
        if blocker.get("phase") != step.get("phase") and not prepare_blocks_main:
            return False
        if payload.get("blockedByAssertionId"):
            cause = block_assertion(fact)
            if not cause:
                return False
            _, expected = cause
            if blocker["id"] == step["id"]:
                return assertion is not None and rank(blocker, expected) < rank(step, assertion)
            if ancestor(blocker["id"], step["id"]):
                return bool(expected["stage"] == "BEFORE")
        # 跨步骤的阻塞必须来自已经结束且要求停止的同级步骤；其退出只影响当前调用中的后继步骤及这些步骤的后代。
        scope = blocker.get("parentId")
        actual = finished.get(blocker["id"])
        return bool(
            blocker["order"] < step["order"]
            and not ancestor(blocker["id"], step["id"])
            and (scope is None or ancestor(scope, step["id"]))
            and (blocker["failurePolicy"] != "CONTINUE" or prepare_blocks_main)
            and actual
            and actual["payload"]["status"] in {"FAILED", "ERROR"}
            and before(actual, fact)
        )

    for sid, step in steps.items():
        required = (
            not (cancel_requested and business == "CANCELLED")
            or step.get("phase") == selected_cleanup
        )
        parent = steps.get(step.get("parentId"))
        if step.get("parentId"):
            valid &= (
                parent is not None
                and parent["order"] < step["order"]
                and parent.get("phase") == step.get("phase")
            )
        valid &= len({a["id"] for a in step["assertions"]}) == len(step["assertions"])
        fact = finished.get(sid)
        if not fact:
            complete &= not required
            continue
        status = fact["payload"]["status"]
        observe(status, step)
        if status == "SKIPPED":
            valid &= skipped(step, fact)
            valid &= sid not in starts and not any(k[0] == sid for k in [*assertions, *observers])
            continue
        start = starts.get(sid)
        valid &= start is not None and before(start, fact)
        if parent:
            ps, pe = starts.get(parent["id"]), finished.get(parent["id"])
            valid &= (
                ps is not None
                and pe is not None
                and start is not None
                and before(ps, start)
                and before(fact, pe)
            )
        seen_assertions: list[tuple[tuple[int, int], int]] = []
        for assertion in step["assertions"]:
            actual = assertions.get((sid, assertion["id"]))
            if not actual:
                complete &= not required
                continue
            valid &= actual["payload"]["severity"] == assertion["severity"]
            valid &= start is not None and before(start, actual) and before(actual, fact)
            seen_assertions.append((rank(step, assertion), positions[id(actual)]))
            if actual["payload"]["status"] == "SKIPPED":
                valid &= skipped(step, actual, assertion)
            elif actual["payload"]["status"] == "ERROR":
                observe("ERROR", step)
                valid &= assertion.get("datasetExpected") is True and status == "ERROR"
            elif actual["payload"]["status"] == "FAILED" and assertion["severity"] != "WARN":
                observe("FAILED", step)
            # 对实际执行的父断言，BEFORE 必须早于已开始的直接子步骤，AFTER 等其它阶段须等子步骤结束。
            # 需要子步骤结束事件时若缺失，时序即无效。
            if actual["payload"]["status"] != "SKIPPED":
                for child in steps.values():
                    if child.get("parentId") != sid or child["id"] not in starts:
                        continue
                    boundary = (
                        starts[child["id"]]
                        if assertion["stage"] == "BEFORE"
                        else finished.get(child["id"])
                    )
                    valid &= boundary is not None and (
                        before(actual, boundary)
                        if assertion["stage"] == "BEFORE"
                        else before(boundary, actual)
                    )
        ordered = [pos for _, pos in sorted(seen_assertions)]
        valid &= ordered == sorted(ordered)
        cause = block_assertion(fact)
        observer_block = bool(
            status in {"FAILED", "ERROR"}
            and cause
            and cause[0]["id"] == sid
            and cause[1]["stage"] != "FINALIZE"
        )
        for observer in step["observers"]:
            actual = observers.get((sid, observer))
            if actual:
                valid &= start is not None and before(start, actual) and before(actual, fact)
                for assertion in step["assertions"]:
                    terminal = assertions.get((sid, assertion["id"]))
                    if (
                        assertion["stage"] == "FINALIZE"
                        and terminal
                        and terminal["payload"]["status"] != "SKIPPED"
                    ):
                        valid &= before(actual, terminal)
            elif observer_block:
                blocked_observers.append(
                    {
                        "stepId": sid,
                        "observerId": observer,
                        "blockedByStepId": sid,
                        "blockedByAssertionId": fact["payload"]["blockedByAssertionId"],
                    }
                )
            else:
                complete &= not required

    # 同一父步骤下的相邻步骤按计划顺序比较，顶层也适用。实际执行的子步骤首尾须严格落在父步骤内。
    # 比较相邻步骤时，以右侧开始为界，缺少开始事件时以其结束为界。
    for parent_id in {s.get("parentId") for s in steps.values()}:
        siblings = sorted(
            (s for s in steps.values() if s.get("parentId") == parent_id), key=lambda s: s["order"]
        )
        for left, right in zip(siblings, siblings[1:]):
            previous_end, next_start = (
                finished.get(left["id"]),
                starts.get(right["id"], finished.get(right["id"])),
            )
            if previous_end and next_start:
                valid &= before(previous_end, next_start)
    checks: list[tuple[set[Any], str, set[Any]]] = [
        (set(starts), "STEP_STARTED", set(steps)),
        (set(finished), "STEP_FINISHED", set(steps)),
        (
            set(assertions),
            "ASSERTION_RESULT",
            {(sid, a["id"]) for sid, s in steps.items() for a in s["assertions"]},
        ),
        (
            set(observers),
            "OBSERVER_RESULT",
            {(sid, o) for sid, s in steps.items() for o in s["observers"]},
        ),
    ]
    for keys, kind, allowed in checks:
        valid &= len(keys) == sum(e["type"] == kind for e in events) and keys <= allowed
    if business != "CANCELLED" and any(step.get("phase") for step in planned_steps):
        valid &= _cleanup_phase(aggregate(business_outcomes)) == selected_cleanup
    outcomes.append(business)
    if cleanup == "FAILED":
        outcomes.append("ERROR")
    if cleanup == "PENDING":
        outcomes.append("INCOMPLETE")
    reported = aggregate(outcomes)
    for index in attempt_ends:
        terminal = events[index]["payload"]
        valid &= terminal["outcome"] == reported and terminal["cleanupStatus"] == cleanup
        outcomes.append(terminal["outcome"])
    complete &= valid
    if not complete:
        outcomes.append("INCOMPLETE")
    return {
        "outcome": aggregate(outcomes),
        "business": business,
        "cleanup": cleanup,
        "evidence": "COMPLETE" if complete else "INCOMPLETE",
        "stepOutcomes": outcomes,
        **({"blockedObservers": blocked_observers} if blocked_observers else {}),
        **({"errorCode": cleanup_error} if cleanup == "FAILED" else {}),
    }


def retry_is_safe(
    has_potential_writes: bool | None,
    observed: str | None,
    fixture_declared: bool,
    cleanup_status: str,
) -> bool:
    """判断失败是否允许整案重试；不安全副作用场景返回 False 禁止重放，retry_is_safe 遵守本文件边界，失败返回稳定
    Problem。
    """
    return (fixture_declared and cleanup_status == "SUCCEEDED") or (
        has_potential_writes is False and observed == "READ_ONLY_OBSERVED"
    )
