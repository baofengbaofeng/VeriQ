// Profiles use only TOML's single-line literal strings, also accepted by
// EnvironmentFile and Node's dotenv reader. Keep real credentials outside.
import { readFileSync } from "node:fs";
import assert from "node:assert/strict";
import { parseEnv } from "node:util";
import test from "node:test";

function profile(path, names) {
    const text = readFileSync(path + ".toml", "utf8");
    const parsed = parseEnv(text);
    const lines = text.split("\n").filter((s) => s && !s.startsWith("#"));
    assert.equal(lines.length, names.length);
    for (const name of names) {
        assert.ok(parsed[name]);
        assert.equal(lines.filter((line) => line === name + "='" + parsed[name] + "'").length, 1);
        assert.ok(!parsed[name].includes("'"));
    }
    return parsed;
}

test("server pool budgets and shared storage templates are distinct from credentials", () => {
    for (const mode of ["development", "standalone", "cluster"]) {
        const cfg = profile("config/server/profiles/" + mode, [
            "VERIQ_LISTEN",
            "VERIQ_MODE",
            "VERIQ_WEB",
            "VERIQ_ORIGIN",
            "VERIQ_MYSQL_POOLS",
            ...(mode === "cluster" ? [] : ["VERIQ_STORE"]),
        ]);
        assert.equal(cfg.VERIQ_MODE, mode);
        assert.deepEqual(JSON.parse(cfg.VERIQ_MYSQL_POOLS), { api: 12, runtime: 6, transfer: 3, ai: 3 });
    }
    profile("deploy/cluster/storage/s3.example", ["VERIQ_S3_BUCKET", "AWS_ENDPOINT", "AWS_REGION"]);
    profile("config/observability/logging", ["LOG_LEVEL"]);
    profile("config/observability/metrics", ["scheme", "metrics_path", "scrape_interval", "scrape_timeout"]);
    profile("config/observability/tracing", ["OTEL_EXPORTER_OTLP_TRACES_ENDPOINT"]);
});

test("server node uses one private service identity with four initial slots", () => {
    const cfg = profile("config/runtime/profiles/server-node", [
        "VERIQ_LIMIT",
        "VERIQ_HEADLESS",
        "VERIQ_RECORD_VIDEO",
        "VERIQ_RECORD_DOWNLOADS",
        "VERIQ_PROFILE",
        "VERIQ_TOKEN_FILE",
        "VERIQ_SERVER",
    ]);
    assert.equal(cfg.VERIQ_LIMIT, "4");
    assert.equal(cfg.VERIQ_HEADLESS, "1");
    assert.equal(cfg.VERIQ_TOKEN_FILE, cfg.VERIQ_PROFILE + "/device.token");
    assert.equal(cfg.VERIQ_RECORD_VIDEO, "0");
    assert.equal(cfg.VERIQ_RECORD_DOWNLOADS, "0");
});

test("fresh device profiles start at one slot without capture or credential defaults", () => {
    for (const name of ["headless", "dedicated-runner", "desktop"]) {
        const cfg = profile("config/runtime/profiles/" + name, [
            "VERIQ_LIMIT",
            "VERIQ_HEADLESS",
            "VERIQ_RECORD_VIDEO",
            "VERIQ_RECORD_DOWNLOADS",
            ...(name === "desktop" ? [] : ["VERIQ_PROFILE", "VERIQ_SERVER"]),
        ]);
        assert.equal(cfg.VERIQ_LIMIT, "1");
        assert.equal(cfg.VERIQ_HEADLESS, name === "desktop" ? "0" : "1");
        assert.equal(cfg.VERIQ_RECORD_VIDEO, "0");
        assert.equal(cfg.VERIQ_RECORD_DOWNLOADS, "0");
    }
    profile("config/desktop/policies/default", ["VERIQ_ORIGIN"]);
    profile("config/desktop/policies/enterprise", ["VERIQ_ORIGIN", "VERIQ_DESKTOP_UPDATE_KEY_FILE"]);
});

test("Linux server bundles the managed agent, compiler, CLI and browser worker", () => {
    const { server } = JSON.parse(readFileSync("distribution/products.json", "utf8"));
    for (const role of ["veriq", "veriq-compiler", "veriq-agent", "veriq-supervisor", "veriq-worker"])
        assert.ok(server.roles.includes(role));
    assert.ok(server.packages.includes("runner-worker"));
    const enroll = readFileSync("deploy/standalone/enroll-agent.sh", "utf8");
    assert.match(enroll, /--server-node --share-with-workspace/);
    assert.doesNotMatch(enroll, /VERIQ_DATABASE_URL|VERIQ_ASSET_KEY/);
});
