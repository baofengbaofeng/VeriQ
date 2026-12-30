/**
 * Exercise exact directive roles through the compiler, the audit and Vite's real transform.
 * Inputs are synthetic modules. The transformation never executes those modules or starts a listener.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { audit, countFile } from "../../scripts/comment_audit.mjs";
import {
    assertCounts,
    LENGTH_ERROR,
    LONG,
    repository,
    ROOT,
    runAuditCli,
    runBridge,
    writeSource,
} from "./comment_audit_support.mjs";

const directive = "/* @vite-ignore */";
const name = "sample.ts";

function bridge(root, path) {
    const result = runBridge(root, [path]);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stderr, "");
    const ranges = JSON.parse(result.stdout);
    assert.deepEqual(Object.keys(ranges), [path]);
    return ranges[path];
}

test("A qualified import directive alone leaves one code line and no documentation", (t) => {
    const root = repository(t);
    const output = join(root, "audit.json");
    writeSource(root, name, `import(${directive} modulePath);\n`);
    const result = runAuditCli(root, output);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stderr, "");
    const report = JSON.parse(readFileSync(output, "utf8"));
    assert.deepEqual(
        Object.keys(report).sort(),
        [
            "method",
            "generatedExclusions",
            "requiresHumanQualityReview",
            "ratio",
            "observedRatio",
            "coverageComplete",
            "unsupportedPaths",
            "passed",
            "files",
            "violations",
        ].sort(),
    );
    assert.equal(report.method, "syntax-comments-v1");
    assert.equal(report.requiresHumanQualityReview, true);
    assertCounts(report, name, 0, 1);
    assert.deepEqual(bridge(root, name), [
        {
            start: 1,
            end: 1,
            offset: 7,
            limit: 25,
            offsetCodePoint: 7,
            limitCodePoint: 25,
            text: directive,
            codeDirective: "vite-ignore",
        },
    ]);
});

for (const [newline, offset, limit, offsetCodePoint, limitCodePoint] of [
    ["\r\n", 28, 51, 27, 50],
    ["\r", 26, 46, 25, 45],
    ["\n", 26, 46, 25, 45],
    ["\u2028", 26, 46, 25, 45],
    ["\u2029", 26, 46, 25, 45],
]) {
    test(`Multiline directive coordinates and nonempty rows with ${Buffer.from(newline).toString("hex")}`, (t) => {
        const root = repository(t);
        const path = "sample.mjs";
        const text = ["/*", "", "\t@vite-ignore", "*/"].join(newline);
        writeSource(root, path, ['const 名称 = "中😀";', "import(", text, "modulePath);", ""].join(newline));
        assert.deepEqual(bridge(root, path), [
            { start: 3, end: 6, offset, limit, offsetCodePoint, limitCodePoint, text, codeDirective: "vite-ignore" },
        ]);
        assertCounts(audit(root), path, 0, 6);
    });
}

for (const [index, spelling] of ["/*@vite-ignore*/", "/*\u00a0\t@vite-ignore\ufeff*/"].entries()) {
    test(`Import directives accept JavaScript whitespace, case ${index + 1}`, (t) => {
        const root = repository(t);
        const path = "sample.js";
        writeSource(root, path, `import(${spelling} modulePath);`);
        const ranges = bridge(root, path);
        assert.equal(ranges.length, 1);
        assert.equal(ranges[0].text, spelling);
        assert.equal(ranges[0].codeDirective, "vite-ignore");
        assertCounts(audit(root), path, 0, 1);
    });
}

// Both the literal token and the first-argument position have to match.
// Property calls, type expressions and ordinary line comments still require an explanatory body.
for (const [label, source, spelling, code] of [
    ["wrong case", "import(@ modulePath);", "/* @Vite-ignore */", 1],
    ["text before", "import(@ modulePath);", "/* text @vite-ignore */", 1],
    ["text after", "import(@ modulePath);", "/* @vite-ignore text */", 1],
    ["prefix", "import(@ modulePath);", "/* @vite-ignore-extra */", 1],
    ["typo", "import(@ modulePath);", "/* @vite-ignroe */", 1],
    ["NEL whitespace", "import(@ modulePath);", "/*\u0085@vite-ignore\u0085*/", 1],
    ["outside an import", "@\n", directive, 0],
    ["method call", "obj.import(@ modulePath);", directive, 1],
    ["type expression", 'type T = import(@ "fixture").T;', directive, 1],
    ["type declaration", 'import type @ { T } from "fixture";', directive, 1],
    ["after argument", "import(modulePath @);", directive, 1],
    ["second argument", "import(modulePath, @ {});", directive, 1],
    ["inside argument", "import((@ modulePath));", directive, 1],
    ["line comment", "import(@\nmodulePath);", "// /* @vite-ignore */", 2],
]) {
    test(`Ordinary comment rules apply to ${label}`, (t) => {
        const root = repository(t);
        writeSource(root, name, source.replace("@", spelling));
        const ranges = bridge(root, name);
        assert.equal(ranges.length, 1);
        assert.deepEqual(
            Object.keys(ranges[0]).sort(),
            ["start", "end", "offset", "limit", "offsetCodePoint", "limitCodePoint", "text"].sort(),
        );
        assert.equal(ranges[0].text, spelling);
        assertCounts(audit(root), name, 1, code, [1]);
    });
}

test("Directive spellings in literal strings, templates, regex classes and JSX never enter ranges", (t) => {
    const root = repository(t);
    const path = "sample.tsx";
    writeSource(
        root,
        path,
        [
            `const string = "${directive}";`,
            "const template = `" + directive + "`;",
            `const pattern = /[${directive}]/;`,
            `const jsx = <p>${directive}</p>;`,
            "",
        ].join("\n"),
    );
    assert.deepEqual(bridge(root, path), []);
    assertCounts(audit(root), path, 0, 4);
});

for (const [body, issues] of [
    [LONG, []],
    ["too short", [1]],
]) {
    test(`Repeated tokens and an explanation keep separate counts with ${issues.length} issues`, (t) => {
        const root = repository(t);
        writeSource(root, name, `import(/* ${body} */ ${directive} ${directive} modulePath);\n`);
        assert.deepEqual(
            bridge(root, name).map((item) => item.codeDirective),
            [undefined, "vite-ignore", "vite-ignore"],
        );
        assertCounts(audit(root), name, 1, 1, issues);
    });
}

test("An unknown role cannot obtain an exemption at the audit boundary", (t) => {
    const root = repository(t);
    const path = "sample.js";
    writeSource(root, path, directive);
    const ranges = bridge(root, path);
    ranges[0].codeDirective = "unknown";
    const result = countFile({ path, language: "typescript" }, directive, ranges);
    assert.deepEqual(result.row, { path, commentLines: 1, codeLines: 0 });
    assert.deepEqual(result.violations, [{ path, line: 1, reason: LENGTH_ERROR }]);
});

for (const paths of [
    ["valid.ts", "invalid.ts"],
    ["invalid.ts", "valid.ts"],
]) {
    test(`No partial directive output for malformed syntax with ${paths[0]} first`, (t) => {
        const root = repository(t);
        writeSource(root, "valid.ts", `import(${directive} modulePath);`);
        writeSource(root, "invalid.ts", `import(${directive} modulePath;`);
        const result = runBridge(root, paths);
        assert.equal(result.status, 1);
        assert.equal(result.stdout, "");
        assert.match(result.stderr, /"invalid\.ts":1:/);
        assert.match(result.stderr, /TS1005/);
    });
}

// Guard both listening and connecting inside an isolated process. The actual transformer and esbuild must shut down
// even if a transform fails, and only the executable search path is inherited by the child.
const viteTransform = `
import { realpathSync } from "node:fs";
import { createRequire } from "node:module";
import net from "node:net";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const [vitePath, root, ...paths] = process.argv.slice(1);
let networkAttempts = 0;
const refuseNetwork = () => {
    networkAttempts += 1;
    throw new Error("Network access is disabled for the Vite transformation fixture");
};
net.Server.prototype.listen = refuseNetwork;
net.Socket.prototype.connect = refuseNetwork;

const vite = await import(pathToFileURL(vitePath).href);
const esbuild = createRequire(realpathSync(vitePath))("esbuild");
const logger = vite.createLogger("silent");
const warnings = [];
const errors = [];
const cases = {};
logger.warn = (message) => warnings.push(message);
logger.warnOnce = logger.warn;
logger.error = (message) => errors.push(message);
let server;
try {
    server = await vite.createServer({
        root,
        configFile: false,
        envDir: join(root, "env"),
        envFile: false,
        cacheDir: join(root, "cache"),
        publicDir: false,
        customLogger: logger,
        optimizeDeps: { noDiscovery: true, include: [] },
        server: {
            middlewareMode: true,
            hmr: false,
            ws: false,
            watch: null,
            preTransformRequests: false,
        },
    });
    const startupWarnings = warnings.splice(0);
    if (startupWarnings.length) throw new Error(startupWarnings.join("\\n"));
    for (const path of paths) {
        const earlierWarnings = warnings.length;
        const transformed = await server.transformRequest("/" + path);
        cases[path] = { code: transformed?.code, warnings: warnings.slice(earlierWarnings) };
    }
} finally {
    try {
        await server?.close();
    } finally {
        await esbuild.stop();
    }
}
process.stdout.write(JSON.stringify({ version: vite.version, cases, errors, networkAttempts }));
`;

test("Vite consumes only the exact dynamic import annotation in JavaScript and TypeScript", () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "veriq-transform-")));
    const paths = {};
    let result;
    try {
        mkdirSync(join(root, "env"));
        const cases = {
            exact: directive + " modulePath",
            absent: "modulePath",
            extra: "/* extra text @vite-ignore */ modulePath",
            typo: "/* @vite-ignroe */ modulePath",
        };
        for (const [extension, annotation] of [
            ["js", ""],
            ["ts", ": string"],
        ]) {
            for (const [label, argument] of Object.entries(cases)) {
                const path = label + "." + extension;
                const source = `export const load = (modulePath${annotation}) => import(${argument});`;
                paths[path] = writeSource(root, path, source).replaceAll("\\", "/");
            }
        }
        const vite = join(ROOT, "apps/web/node_modules/vite/dist/node/index.js");
        result = spawnSync(
            process.execPath,
            ["--input-type=module", "--eval", viteTransform, vite, root, ...Object.keys(paths)],
            { cwd: root, env: { PATH: process.env.PATH }, encoding: "utf8", timeout: 30000 },
        );
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
    assert.equal(existsSync(root), false);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stderr, "");
    const report = JSON.parse(result.stdout);
    assert.equal(report.version, "6.4.5");
    assert.deepEqual(report.errors, []);
    assert.equal(report.networkAttempts, 0);
    assert.deepEqual(Object.keys(report.cases).sort(), Object.keys(paths).sort());
    for (const [path, { code, warnings }] of Object.entries(report.cases)) {
        assert.ok(code);
        if (path.startsWith("exact.")) {
            assert.deepEqual(warnings, []);
            assert.equal(code.split(directive).length, 2);
        } else {
            assert.equal(warnings.length, 1);
            assert.ok(warnings[0].includes("The above dynamic import cannot be analyzed by Vite."));
            assert.ok(warnings[0].includes(paths[path]));
        }
    }
});
