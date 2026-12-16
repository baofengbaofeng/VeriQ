import { expect, it } from "vitest";
import { locations } from "../src/positions.mjs";

const node = (id) => ({ step: { id }, before: [], responseAssertions: [], after: [] });
const result = (id) => ({ id, status: "FAILED", durationMs: 10, assertions: [], children: [] });

it("locates failed setup, a nested step and deferred checks without inventing skipped actions", () => {
    const prepare = node("prepare");
    const child = node("child");
    prepare.children = [child];
    child.before = [{ assertion: { id: "delayed" } }];
    child.after = [{ assertion: { id: "immediate" } }];
    const plan = {
        prepare: [prepare],
        steps: [node("not-run")],
        cleanup: [
            { on: "SUCCESS", steps: [node("success")] },
            { on: "FAILURE", steps: [node("failure")] },
        ],
    };
    const setup = result("prepare");
    const seen = result("child");
    seen.assertions = [
        { id: "immediate", status: "PASSED", actual: "private" },
        { id: "delayed", status: "FAILED" },
    ];
    setup.children = [seen];
    expect(locations(plan, [setup, result("failure")], false)).toEqual({
        v: 1,
        steps: [
            {
                node: 1,
                refs: [],
                children: [
                    { node: 2, refs: [2, 1], status: "FAILED", durationMs: 10, assertions: ["PASSED", "FAILED"] },
                ],
            },
            { node: 5, refs: [], children: [] },
        ],
    });
    expect(locations(plan, [result("unknown")], false)).toBeUndefined();
    expect(locations(plan, [setup], true)).toBeUndefined();
    expect(locations(plan, [setup, setup], false)).toBeUndefined();
});
