import { test, expect } from "../../support/interactive-test";
import { expectedPaths, isReportSubscription, profiles, summarize, publicPages, routes } from "./workspace";

test("a missing drill-down or an HTTP failure cannot pass the workspace sweep", () => {
    expect(expectedPaths).toContain("/execution-plans#matrix");
    expect(expectedPaths).toContain("/resources/flows/:id");
    expect(expectedPaths).toContain("/resources/flows/:id#observer-types");
    expect(expectedPaths).toContain("/resources/cases/:id#extraction");
    expect(expectedPaths).toContain("/resources/fixtures#filter");
    expect(expectedPaths).toContain("/resources/fixtures/:id#input-schema");
    expect(expectedPaths).toContain("/resources/fixtures/:id#output-schema");
    expect(expectedPaths).toContain("/resources/environments/:id#remove-role");
    expect(expectedPaths).toContain("/resources/datasets/:id#remove-row");
    expect(expectedPaths).toContain("/admin/audit#filter-dialog");
    expect(new Set(expectedPaths).size).toBe(expectedPaths.length);
    const result = {
        origins: [] as string[],
        issues: [] as string[],
        violations: [],
        alerts: 0,
        tables: 1,
        controls: 1,
        language: "en",
        theme: "light",
    };
    const samples = profiles.map(() => expectedPaths.map((path) => ({ path, state: "measured", result })));
    expect(summarize(samples).failures).toBe(0);
    samples[0].splice(expectedPaths.indexOf("/resources/flows/:id#observer"), 1);
    samples[3].push(samples[3][0]);
    samples[1][0].state = "http-429";
    samples[2][0].result = { ...result, issues: ["page-overflow"] };
    const { failures, markdown } = summarize(samples);
    expect(failures).toBe(4);
    expect(markdown).toContain("未测");
    expect(markdown).toContain("http-429");
    expect(markdown).toContain("page-overflow");
});

test("all page inventory entries map to an audit, including parameterized details", () => {
    const covered = new Set(["/", "/component-preview", ...publicPages, ...expectedPaths]);
    expect(routes).toContain("/errors/coming-soon");
    expect(routes).toContain("/resources/datasets/:datasetId");
    expect(routes.filter((path) => !covered.has(path.replace(/:\w+/g, ":id")))).toEqual([]);
});

test("the report stream exception stays scoped to one workspace and a read subscription", () => {
    const run = "/api/v1/workspaces/demo/runs/00000000-0000-4000-8000-000000000001";
    const stream = run + "/events/stream";
    expect(isReportSubscription("demo", "POST", stream)).toBe(true);
    expect(isReportSubscription("other", "POST", stream)).toBe(false);
    expect(isReportSubscription("demo", "DELETE", stream)).toBe(false);
    for (const suffix of ["/archive", "/cancel", "/events/stream/archive", "/other/events/stream"]) {
        expect(isReportSubscription("demo", "POST", run + suffix)).toBe(false);
    }
});
