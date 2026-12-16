import { expect, test } from "vitest";
import { isAllowedOrigin, validOriginRule } from "../src/origins.js";

test("a wildcard covers one or more complete subdomain labels, with the exact protocol and port", () => {
    const rules = ["https://*.example.com:9443"];
    for (const prefix of ["a", "a.b", "a.b.c", "a.b.c.d.e.f.g"])
        expect(isAllowedOrigin(rules, "https://" + prefix + ".example.com:9443")).toBe(true);
    for (const host of ["example.com", "badexample.com", "a.example.com.evil.test", "a..example.com", "*.example.com"])
        expect(isAllowedOrigin(rules, "https://" + host + ":9443")).toBe(false);
    expect(isAllowedOrigin(rules, "https://a.example.com")).toBe(false);
    expect(isAllowedOrigin(rules, "http://a.example.com:9443")).toBe(false);
    expect(isAllowedOrigin(["https://example.com"], "https://a.example.com")).toBe(false);
    for (const rule of [
        "https://*.com",
        "https://*.co.uk",
        "https://*.github.io",
        "https://*foo.example.com",
        "https://*.*.example.com",
        "https://*.example.com/path",
        "https://*.127.0.0.1",
    ])
        expect(validOriginRule(rule)).toBe(false);
});
