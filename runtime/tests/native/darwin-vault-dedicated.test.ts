/**
 * Real keychain behavior is allowed only in an independent login session explicitly declared disposable and
 * configured; a missing operator declaration or a mismatched actual session identity fails directly, and a skipped
 * case must not wrap missing system acceptance as a successful result.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { dedicatedFixture, requireMac } from "../fixtures/darwin-vault.ts";

requireMac();
const profile = "01234567-89ab-cdef-0123-456789abcdef";
const version = "11234567-89ab-cdef-0123-456789abcdef";

test("dedicated session proves persistent exact-scope storage and refusal behavior", async () => {
    const fixture = await dedicatedFixture();
    const key = Buffer.from(Array.from({ length: 32 }, (_, index) => (index === 31 ? 255 : index)));
    const different = Buffer.alloc(32, 91);
    await fixture.settle(async () => {
        assert.equal(await fixture.status("get", profile, version), "missing");
        assert.equal(await fixture.status("set", profile, version, key), "ok");
        assert.equal(await fixture.matches(profile, version, key), true);
        assert.equal(await fixture.status("set", profile, version, key), "ok");
        assert.equal(await fixture.status("set", profile, version, different), "failed");
        assert.equal(await fixture.matches(profile, version, key), true);
        assert.equal(await fixture.status("get", profile.toUpperCase(), version), "missing");
        assert.equal(await fixture.status("get", version, profile), "missing");
        assert.equal(await fixture.race(version, version, key, key), true);
        assert.equal(await fixture.matches(version, version, key), true);
        assert.equal(await fixture.race("21234567-89ab-cdef-0123-456789abcdef", version, key, different), true);
        await fixture.control("lock");
        assert.equal(await fixture.status("get", profile, version), "locked");
        await fixture.control("unlock");
        assert.equal(await fixture.matches(profile, version, key), true);
        assert.equal(await fixture.status("delete", profile, version), "ok");
        assert.equal(await fixture.status("get", profile, version), "missing");
        for (const policy of ["broad", "empty", "any", "second", "owner", "mixed", "unknown", "denied"] as const) {
            await fixture.control("seed", {
                policy,
                profile,
                version,
                key: key.toString("base64"),
            });
            assert.equal(await fixture.status("get", profile, version), "failed");
            assert.equal(await fixture.status("set", profile, version, different), "failed");
            assert.equal(await fixture.status("delete", profile, version), "failed");
            assert.equal(await fixture.unchanged(profile, version), true);
            await fixture.control("remove", { profile, version });
        }
        assert.equal(await fixture.uncertainRecovery(profile, version, key), true);
    }, [
        () => {
            key.fill(0);
        },
        () => {
            different.fill(0);
        },
    ]);
});

/**
 * This independent negative case retains the earlier production policy rejection test and additionally makes the same
 * helper really request data denied by the ACL while interaction is forbidden; success must include the real unlock
 * state observed by both principals and unchanged proof read back by the authorized principal, and a missing session
 * still fails hard rather than skipping.
 */
test("dedicated session observes real unlocked OS secret-read denial", async () => {
    const fixture = await dedicatedFixture();
    const key = Buffer.alloc(32, 73);
    await fixture.settle(async () => {
        await fixture.control("seed", {
            policy: "denied",
            profile,
            version,
            key: key.toString("base64"),
        });
        assert.equal(await fixture.readDenial(profile, version), true);
        await fixture.control("remove", { profile, version });
    }, [
        () => {
            key.fill(0);
        },
    ]);
});
