import assert from "node:assert/strict";
import test from "node:test";
import { fields, hydrate, keep, schemas, serialize } from "../../../src/features/configuration/profile-fields";

const id = "11111111-1111-4111-8111-111111111111";
const smtp = {
    host: "mail.example.test",
    port: 587,
    from: "test@example.test",
    transport: { security: "starttls", auth: { username: "test", password: keep } },
};
const profiles: Record<string, unknown> = {
    SMTP: smtp,
    OAUTH: {
        issuer: "https://example.test",
        audience: "api",
        clientId: "test",
        scope: "openid",
        jwksUrl: "https://example.test/jwks",
        introspectionUrl: "https://example.test/token",
        introspectionClientId: "app",
        introspectionSecret: keep,
        subjects: { user: id },
    },
};
test("controlled form models round trip every group and conditional branch", () => {
    assert.deepEqual(Object.keys(profiles).sort(), Object.keys(schemas).sort());
    for (const [key, profile] of Object.entries(profiles)) {
        const entries = hydrate(key, profile);
        assert.deepEqual(JSON.parse(JSON.stringify(serialize(key, entries))), profile, key);
    }
});
test("only the shared SMTP and employee OAuth forms accept edits", () => {
    assert.deepEqual(Object.keys(schemas).sort(), ["OAUTH", "SMTP"]);
    const items = hydrate("SMTP", smtp);
    assert.throws(() => serialize("SMTP", [...items, ...items]));
    assert.throws(() => hydrate("EMPLOYEE_OAUTH", profiles.OAUTH));
    assert.throws(() => hydrate("RECOVERY_SMTP", smtp));
    assert.throws(() => hydrate("INVITATION_SMTP", smtp));
    assert.ok(fields("SMTP", items[0].values).some(({ path }) => path === "transport.auth.password"));
    const auth = hydrate("OAUTH", profiles.OAUTH);
    auth[0].values.subjects = "invalid";
    assert.throws(() => serialize("OAUTH", auth));
});
