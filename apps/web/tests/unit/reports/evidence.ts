import assert from "node:assert/strict";
import test from "node:test";
import { formatEvidenceJson, formatEvidenceXml } from "../../../src/features/reports/evidence-formatting";
import {
    reportAttemptLocation,
    reportDiagnosticTarget,
    reportOverviewSearch,
} from "../../../src/features/reports/report-location";

test("formatting keeps duplicate keys, lossless numbers, quoted punctuation and escape sequences", () => {
    const raw = String.raw`{"id":9007199254740993123,"id":1.0e+06,"quoted":"\\\",: []\n{}","tail":[{},[],null,false]}`;
    assert.equal(
        formatEvidenceJson(raw),
        [
            "{",
            '  "id": 9007199254740993123,',
            '  "id": 1.0e+06,',
            String.raw`  "quoted": "\\\",: []\n{}",`,
            '  "tail": [',
            "    {},",
            "    [],",
            "    null,",
            "    false",
            "  ]",
            "}",
        ].join("\n"),
    );
});

test("truncated evidence and overdeep inputs stay byte-for-byte intact without resolving a document type", () => {
    const nested = (depth: number) => `${"[".repeat(depth)}0${"]".repeat(depth)}`;
    for (const invalid of ['  {"truncated":', "{bad:true}", "", nested(81)])
        assert.equal(formatEvidenceJson(invalid), invalid);
    assert.notEqual(formatEvidenceJson(nested(80)), nested(80));
    for (const token of ["DOCTYPE", "doctype", "DoCtYpE"]) {
        const xml = `<?xml version="1.0"?>\n<!${token} log>\n<log/>`;
        assert.equal(formatEvidenceXml(xml), xml);
    }
});

test("diagnostic links keep exact run and case IDs and leave the overview filters untouched", () => {
    const ids = [crypto.randomUUID(), crypto.randomUUID(), crypto.randomUUID(), crypto.randomUUID()] as const;
    const [workspaceId, runId, caseExecutionId, attemptId] = ids;
    const location = reportAttemptLocation(...ids);
    assert.equal(location.pathname, "/reports");
    const params = new URLSearchParams(location.search);
    assert.deepEqual(reportDiagnosticTarget(params), { caseExecutionId, attemptId });
    params.append("q", "a + b&c");
    params.append("state", "FAILED");
    params.append("state", "ERROR");
    const before = params.toString();
    const overview = reportOverviewSearch(params);
    assert.deepEqual(
        [...overview],
        [
            ["workspaceId", workspaceId],
            ["runId", runId],
            ["q", "a + b&c"],
            ["state", "FAILED"],
            ["state", "ERROR"],
        ],
    );
    assert.equal(params.toString(), before);
    const current = reportAttemptLocation(workspaceId, runId, caseExecutionId);
    const query = new URLSearchParams(current.search);
    assert.equal(query.has("attemptId"), false);
    assert.deepEqual(reportDiagnosticTarget(query), { caseExecutionId, attemptId: undefined });
});

test("a failure group cannot silently override a simultaneous case selection", () => {
    const query = new URLSearchParams({ failureCode: "TIMEOUT", caseExecutionId: "case", attemptId: "attempt" });
    assert.equal(reportDiagnosticTarget(query), undefined);
    assert.equal(reportOverviewSearch(query).toString(), "");
    query.delete("caseExecutionId");
    assert.deepEqual(reportDiagnosticTarget(query), { failureCode: "TIMEOUT" });
    query.delete("failureCode");
    assert.equal(reportDiagnosticTarget(query), undefined);
});
