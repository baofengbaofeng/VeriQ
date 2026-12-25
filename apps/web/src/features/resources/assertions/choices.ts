import type { AssertionV1 } from "@veriq/contracts";

export const assertionTypes: AssertionV1["type"][] = [
    "ui",
    "url",
    "request",
    "httpStatus",
    "requestField",
    "responseField",
    "responseSchema",
    "eventually",
    "duration",
    "requestCount",
    "template",
];
export const assertionSeverities: AssertionV1["severity"][] = ["BLOCK", "CONTINUE_FAIL", "WARN"];
