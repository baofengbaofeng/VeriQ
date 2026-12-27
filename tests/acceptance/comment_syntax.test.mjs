/**
 * Exercise real comment grammars on synthetic source and tracked fixtures.
 * The only injected faults concern parser availability, identity and recovery state.
 * Literal markers below remain data throughout the suite.
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import { registerHooks } from "node:module";
import { join, resolve } from "node:path";
import test from "node:test";
import { Language, Parser } from "web-tree-sitter";
import { CommentSyntaxError, commentRanges, convertRanges } from "../../scripts/comment_syntax.mjs";

const root = resolve(import.meta.dirname, "../..");

/**
 * Verify every accepted range against two independent views of the unmodified source.
 * Spreading a string enumerates Unicode code points, while slicing a Buffer uses UTF-8 byte offsets.
 */
function parse(language, source) {
    const raw = Buffer.from(source);
    const points = [...source];
    const spans = commentRanges(raw, language, "sample");
    for (const span of spans) {
        assert.equal(points.slice(span.offsetCodePoint, span.limitCodePoint).join(""), span.text);
        assert.deepEqual(raw.subarray(span.offsetByte, span.limitByte), Buffer.from(span.text));
    }
    return spans;
}

/**
 * Faults must reach both consumers as bounded diagnostic categories.
 * No raw parser text or input fragment can be printed in the path or the reason.
 */
function reject(language, source, category, path = "sample", syntax = commentRanges) {
    const raw = Buffer.isBuffer(source) ? source : Buffer.from(source);
    assert.throws(
        () => syntax(raw, language, path),
        (error) => {
            assert.equal(error.name, CommentSyntaxError.name);
            assert.match(error.message, new RegExp(category));
            assert.doesNotMatch(error.message, /hidden_secret|[\r\n]/);
            assert.ok(error.message.length < 300);
            assert.match(error.message, /; line \d+$/);
            return true;
        },
    );
}

// Include quoted and tab-stripping heredocs, function arguments and empty sources.
const literals = [
    ["shell", "#!/bin/sh\nprintf '#数据' #真实", ["#真实"]],
    ["shell", '#!/bin/sh\nx="#数据"\n#真实', ["#真实"]],
    ["shell", "#!/bin/sh\ncat <<EOF\n#数据\nEOF\n#真实", ["#真实"]],
    ["shell", "#!/bin/sh\ncat <<'EOF'\n#数据 $(echo '#数据')\nEOF\n#真实", ["#真实"]],
    ["shell", '#!/bin/sh\ncat <<"EOF"\n#数据\nEOF\n#真实', ["#真实"]],
    ["shell", "#!/bin/sh\ncat <<-EOF\n\t#数据\n\tEOF\n#真实", ["#真实"]],
    ["shell", "#!/bin/sh\nx=$(cat <<'EOF'\n中😀# $(printf '#数据')\nEOF\n)\n#真实", ["#真实"]],
    ["shell", `#!/usr/bin/env bash\nx=\${value#prefix}\n#真实`, ["#真实"]],
    ["css", 'a { content: "/*数据*/"; } /*真实*/', ["/*真实*/"]],
    ["css", "a { content: '/*数据*/'; } /**真实*/", ["/**真实*/"]],
    ["css", 'a { x: url("https://a/中/*数据*/"); } /*真实*/', ["/*真实*/"]],
    ["css", "a { x: url('https://a/😀/*数据*/'); } /*真实*/", ["/*真实*/"]],
    ["css", "a { x: url(https://a/中//path); } /*真实*/", ["/*真实*/"]],
    ["css", "/*真实*/", ["/*真实*/"]],
    ["css", "@container sample (max-width: 36rem) { /*真实*/ .x { color: red; } }", ["/*真实*/"]],
    ["css", "", []],
    ["shell", "", []],
    ["css", "/* */\n/**/", ["/* */", "/**/"]],
];
const javaLiterals = [
    ['class X { String s = """\r\n/*data😀*/\r\n"""; } /*中😀文*/', ["/*中😀文*/"]],
    ['class X { String s = "\\\\U0061"; }\r\n//中😀文', ["//中😀文"]],
    ['class X { String s = "/*data*/"; } //真实', ["//真实"]],
];
for (const [index, [language, source, expected]] of [
    ...literals,
    ...javaLiterals.map(([text, result]) => ["java", text, result]),
].entries()) {
    test(language + " literal markers remain data " + index, () => {
        const spans = parse(language, source);
        assert.deepEqual(
            spans.map((span) => span.text),
            expected,
        );
        if (language === "java") {
            for (const span of spans) {
                const prefix = [...source].slice(0, span.offsetCodePoint).join("");
                assert.equal(span.start, prefix.split("\n").length);
            }
        }
    });
}

test("MySQL quotes, negative signs and optimizer hints stay executable", () => {
    const source =
        'SELECT 9--1, \'含\\\'/*内容*/\', "双""引号#值", `列``名-- 值`; -- 中😀文\r\n' +
        "SELECT /*+ MAX_EXECUTION_TIME(50) */ 1#井号说明\r\n" +
        "/* 块说明\r\n * 区间正文\r\n */\r\n";
    const spans = parse("sql", source);
    assert.deepEqual(
        spans.map((span) => span.text),
        ["-- 中😀文", "#井号说明", "/* 块说明\r\n * 区间正文\r\n */"],
    );
    assert.deepEqual(
        spans.map((span) => [span.start, span.end]),
        [
            [1, 1],
            [2, 2],
            [3, 5],
        ],
    );
});

const invalidQueries = [
    ["#可信片段\nSELECT '未闭合", "Invalid MySQL lexical input"],
    ["#可信片段\nSELECT `未闭合", "Invalid MySQL lexical input"],
    ["#可信片段\n/* 未闭合", "Invalid MySQL lexical input"],
    ["#可信片段\n/* 不允许 /* 嵌套 */", "Unsupported MySQL nested comment"],
    ["#可信片段\n/*!80413 SET SQL_MODE='' */", "Unsupported MySQL executable comment"],
    ["#可信片段\nSET @@SESSION.`sql_mode` = 'ANSI_QUOTES'", "Unsupported MySQL lexical mode"],
    ["#可信片段\nDELIMITER $$", "Unsupported MySQL client directive"],
    ["#可信片段\nSELECT $$其他方言$$", "Unsupported MySQL lexical input"],
];
invalidQueries.push(
    ["#first\nSELECT 1\r#bad", "Unsupported MySQL line terminator or control character"],
    ["#first\nSELECT 1\x00", "Unsupported MySQL line terminator or control character"],
    ["#first\nSOURCE x", "Unsupported MySQL client directive"],
    ["#first\nSELECT 'unterminated''", "Invalid MySQL lexical input"],
);
for (const [index, [source, category]] of invalidQueries.entries()) {
    test("MySQL rejection " + index + " " + category, () => reject("sql", source, category + "; line 2"));
}

// Compare declared positions as well as round trips so duplicate text cannot hide off-by-one errors.
const coordinates = [
    ['a{x:"😀";}/*中😀文*/', "css", [12, 26, 9, 16, 1, 1]],
    ["class X {} /*中😀文*/", "java", [11, 25, 11, 18, 1, 1]],
    ["class X {}\r\n/*中😀文*/", "java", [12, 26, 12, 19, 2, 2]],
    ['a{x:"😀";}\r\n/*中😀文*/', "css", [14, 28, 11, 18, 2, 2]],
    ["#!/bin/sh\r\nprintf '😀'; #中😀文", "shell", [26, 37, 23, 27, 2, 2]],
    ["/*中\r\n😀\r\n*/", "css", [0, 15, 0, 10, 1, 3]],
];
const htmlCoordinates = [
    ['<div title="/*伪😀*/"></div><!--真实😀-->', [31, 48, 26, 36, 1, 1, "<!--真实😀-->"]],
    ['<ul>\r\n<li>甲<li>乙</ul><br><img src="/x">😀<!--真实\r\n😀-->', [47, 66, 40, 52, 2, 3, "<!--真实\r\n😀-->"]],
    ['<script src="./x.js">\r\n \t</script><!--真实-->', [34, 47, 34, 43, 2, 2, "<!--真实-->"]],
];
for (const [index, [text, language, expected]] of [
    ...coordinates,
    ...htmlCoordinates.map(([text, values]) => [text, "html", values]),
].entries()) {
    test(language + " byte, code point and physical line coordinates " + index, () => {
        const spans = parse(language, text);
        assert.equal(spans.length, 1);
        const { offsetByte, limitByte, offsetCodePoint, limitCodePoint, start, end, text: body } = spans[0];
        const fields = [offsetByte, limitByte, offsetCodePoint, limitCodePoint, start, end];
        if (language === "html") fields.push(body);
        assert.deepEqual(fields, expected);
    });
}

const malformed = [
    ["shell", "#!/bin/sh\ncat <<'EOF'\n#hidden_secret"],
    ["shell", "#!/bin/sh\nprintf 'hidden_secret"],
    ["shell", "#!/bin/sh\nif true; then\necho hidden_secret\n"],
    ["css", "/*hidden_secret"],
    ["css", 'a{x:"hidden_secret}'],
    ["css", "/* valid */ a { hidden_secret: ; } }"],
];
for (const [index, [language, source]] of malformed.entries()) {
    test(language + " syntax recovery cannot return a valid prefix " + index, () => {
        reject(language, source, "Syntax|Missing syntax node", "path\n" + "x".repeat(300));
    });
}
test("UTF-8 decoding refuses invalid bytes before parsing", () => {
    const raw = Buffer.from("/*hidden_secret\xff*/", "latin1");
    reject("css", raw, "Invalid UTF-8");
    reject("sql", raw, "Invalid UTF-8");
});

const invalidRanges = [
    [[1, 4, Buffer.from("bad")]],
    [[0, 2, Buffer.from([0xe4, 0xb8])]],
    [[0, 3, Buffer.from("bad")]],
    [
        [0, 3, Buffer.from("中")],
        [0, 3, Buffer.from("中")],
    ],
    [[0, 99, Buffer.from("bad")]],
];
for (const [index, spans] of invalidRanges.entries()) {
    test("invalid byte spans cannot mask source " + index, () => {
        assert.throws(() => convertRanges(Buffer.from("中/*文*/"), spans, "sample.css"), /Invalid comment span/);
    });
}

// Escaped names can introduce the same ambiguous context as ordinary unquoted URLs.
const ambiguousStyles = [
    "a { x: url(foo/*hidden_secret*/bar); } /*safe*/",
    "a { x: URL(foo/*hidden_secret*/bar); }",
    'a { x: url("value" /*hidden_secret*/); }',
    "a { color: /*hidden_secret*/ red; }",
    "a { x: calc(1 /*hidden_secret*/ + 2); }",
];
ambiguousStyles.push("a { x: u\\72l(foo/*hidden_secret*/bar); }");
for (const [index, source] of ambiguousStyles.entries()) {
    test("CSS rejects a comment nested in a value or function " + index, () => {
        reject("css", source, "Unsupported CSS comment context");
    });
}
test("top level and direct block comments remain eligible", () => {
    const spans = parse("css", "/*top*/ a { /*block*/ color: red; } /*tail*/");
    assert.deepEqual(
        spans.map((span) => span.text),
        ["/*top*/", "/*block*/", "/*tail*/"],
    );
});

for (const newline of ["\r", "\u2028", "\r\n"]) {
    test("physical line tracking for " + JSON.stringify(newline), () => {
        const spans = parse("css", "/*中" + newline + "😀*/");
        assert.deepEqual(
            spans.map((span) => [span.start, span.end]),
            [[1, 2]],
        );
    });
}
test("shell CRLF retains the raw carriage return and one physical line", () => {
    const spans = parse("shell", "#!/bin/sh\r\n#中😀\r\n");
    assert.deepEqual(
        spans.map((span) => [span.text, span.start, span.end]),
        [["#中😀\r", 2, 2]],
    );
});

// Parser construction would let the Java grammar hide code after a preprocessed line terminator.
const javaEscapes = [
    "//hidden_secret\\u000a class X {}",
    "//hidden_secret\\uuuu000a class X {}",
    'class X { String s = "\\\\u0061"; }',
    "/*hidden_secret\\uXYZQ*/ class X {}",
    'class X { String s = """\n\\u0061\n"""; }',
];
for (const [index, source] of [...javaEscapes, "// first\r\n// second\rclass X {}"].entries()) {
    test("Java preprocessing guard precedes parser construction " + index, (t) => {
        const initialize = t.mock.method(Parser.prototype, "initialize");
        reject(
            "java",
            source,
            index === javaEscapes.length ? "Unsupported Java bare carriage return" : "Unsupported Java Unicode escape",
        );
        assert.equal(initialize.mock.callCount(), 0);
    });
}
const javaBareCr = [
    "// explanation\rclass X {}",
    "class X { // explanation\r int field;\n}",
    'class X { String text = """\nfirst\rsecond\n"""; }',
    "class X {}\r",
];
for (const [index, source] of javaBareCr.entries()) {
    test("Java bare carriage return is ambiguous " + index, () => {
        assert.throws(() => commentRanges(Buffer.from(source), "java", "sample.java"), {
            message: '"sample.java": Unsupported Java bare carriage return; line 1',
        });
    });
}
const javaMalformed = ['/* valid */ class X { String s = """\nhidden_secret', "/* valid */ /*hidden_secret"];
for (const [index, source] of javaMalformed.entries()) {
    test("Java rejects malformed input after a real comment " + index, () => {
        reject("java", source, "Syntax|Missing syntax node");
    });
}

const javaFiles = [
    ["FixtureController", 13],
    ["FixtureStore", 14],
    ["IdentityFilter", 3],
    ["VeriqExample", 2],
];
for (const [name, count] of javaFiles) {
    test("Java fixture comment count for " + name, () => {
        const path = "fixtures/integration/spring-boot-2.3.1/src/main/java/dev/veriq/example/" + name + ".java";
        assert.equal(commentRanges(fs.readFileSync(join(root, path)), "java", path).length, count);
    });
}

const scripts = [
    "<script SRC=/assets/App.js TYPE=module async defer nomodule></script>",
    '<script src="../guide.js"></script>',
    '<script src="../index.js" defer></script>',
    '<script src="./x.js" type="" crossorigin="anonymous" integrity="sha256-data"></script>',
    '<script src="/x.js" type="text/javascript" referrerpolicy="no-referrer"></script>',
    '<script src="/x.js" type="application/javascript">\f</script>',
];
for (const [index, script] of scripts.entries()) {
    test("documented external script form " + index, () => {
        const source = "<title>标题 &amp; 值</title>" + script + "<p><!--真说明--></p>";
        assert.deepEqual(
            parse("html", source).map((span) => span.text),
            ["<!--真说明-->"],
        );
    });
}

// Every rejected embedding context follows a trusted prefix to detect partial results.
const contexts = [
    ['<div title="<!--hidden_secret-->"></div>', "Unsupported HTML comment context"],
    ["<div title='<!--hidden_secret-->'></div>", "Unsupported HTML comment context"],
    ['<!DOCTYPE html SYSTEM "<!--hidden_secret-->">', "Unsupported HTML doctype|Syntax ERROR"],
    ['<script>const x="<!--hidden_secret-->";/*JS*/</script>', "Unsupported inline script"],
    ['<script src="/x.js"><!--hidden_secret--></script>', "Unsupported inline script"],
    ['<style>a{content:"<!--hidden_secret-->";/*CSS*/}</style>', "Unsupported HTML element"],
    ['<script type="application/unknown" src="/x.js"></script>', "Unsupported script type"],
    ['<script type="application/json" src="/x.js"></script>', "Unsupported script type"],
    ['<script type="MODULE " src="/x.js"></script>', "Unsupported script type"],
    ['<script type="module" href="/x.js"></script>', "Unsupported script attribute"],
    ['<script src="/x.js" href="/y.js"></script>', "Unsupported script attribute"],
    ['<script src="/x.js" ATTR="value"></script>', "Unsupported script attribute"],
    ['<script src="/x.js" SRC="/y.js"></script>', "Duplicate script attribute"],
    ['<script src="/x.js" defer DEFER></script>', "Duplicate script attribute"],
    ['<script src=""></script>', "Unsupported external script src spelling"],
    ["<script src></script>", "Unsupported external script src spelling"],
    ['<script src="/x&#46;js"></script>', "Unsupported external script src spelling"],
    ['<script src="/x\\y.js"></script>', "Unsupported external script src spelling"],
    ['<script src="//example.invalid/x.js"></script>', "Unsupported external script src spelling"],
    ['<script src="https://example.invalid/x.js"></script>', "Unsupported external script src spelling"],
    ['<script src="x.js"></script>', "Unsupported external script src spelling"],
    ['<script src="../../x.js"></script>', "Unsupported external script src spelling"],
    ['<script src="../assets/../x.js"></script>', "Unsupported external script src spelling"],
    ['<script src="/x y.js"></script>', "Unsupported external script src spelling"],
    ['<script src="/中文.js"></script>', "Unsupported external script src spelling"],
    ['<script src="/x.js">\u00a0</script>', "Unsupported inline script"],
    ['<script src="/x.js" data-x="<!--hidden_secret-->"></script>', "Unsupported HTML comment context"],
    ["<title><!--hidden_secret--></title>", "Unsupported title RCDATA"],
    ["<title><b>hidden_secret</b></title>", "Unsupported title RCDATA"],
    ["<title/><!--hidden_secret-->", "Unsupported title RCDATA"],
    ["< div><!--hidden_secret--></ div>", "Unsupported HTML tag boundary"],
    ["<script\vsrc=/x.js></script>", "Unsupported HTML tag boundary"],
    ["<script src=/x.js></script\v><!--hidden_secret-->", "Unsupported HTML tag boundary"],
    ['<div style="color:red"></div>', "Unsupported HTML attribute"],
    ["<textarea><!--hidden_secret--></textarea>", "Unsupported HTML element"],
    ["<xmp><!--hidden_secret--></xmp>", "Unsupported HTML element"],
    ["<iframe><!--hidden_secret--></iframe>", "Unsupported HTML element"],
    ['<iframe sandbox="allow-scripts"><!--hidden_secret--></iframe>', "Unsupported HTML element"],
    ['<iframe sandbox="allow-scripts" src="/article.html"></iframe>', "Unsupported HTML element"],
    ['<iframe sandbox="allow-scripts allow-same-origin"></iframe>', "Unsupported HTML element"],
    ['<iframe sandbox="" sandbox="allow-scripts"></iframe>', "Duplicate iframe attribute"],
    ["<noembed><!--hidden_secret--></noembed>", "Unsupported HTML element"],
    ["<noframes><!--hidden_secret--></noframes>", "Unsupported HTML element"],
    ["<plaintext><!--hidden_secret--></plaintext>", "Unsupported HTML element"],
    ["<noscript><!--hidden_secret--></noscript>", "Unsupported HTML element"],
    ["<template><!--hidden_secret--></template>", "Unsupported HTML element"],
    ["<svg><!--hidden_secret--></svg>", "Unsupported HTML element"],
    ["<math><!--hidden_secret--></math>", "Unsupported HTML element"],
    ["<unknown-raw><!--hidden_secret--></unknown-raw>", "Unsupported HTML element"],
    ["<svg:svg><!--hidden_secret--></svg:svg>", "Unsupported HTML element|Syntax ERROR"],
    ["<未知>hidden_secret</未知>", "Unsupported HTML element|Syntax ERROR"],
    ['<button ONCLICK="hidden_secret()">x</button>', "Unsupported HTML attribute"],
    ['<div srcdoc="hidden_secret"></div>', "Unsupported HTML attribute"],
    ['<div xmlns:x="hidden_secret"></div>', "Unsupported HTML attribute"],
    ['<div 属性="hidden_secret"></div>', "Unsupported HTML attribute|Syntax ERROR"],
    ["<div>{{hidden_secret}}</div>", "Unsupported HTML template marker"],
    ["<p>{% hidden_secret %}</p>", "Unsupported HTML template marker"],
    ["<p><% hidden_secret %></p>", "Unsupported HTML template marker"],
    ["<p><?hidden_secret?></p>", "Unsupported HTML template marker"],
    [`<p>\${hidden_secret}</p>`, "Unsupported HTML template marker"],
    ["<!-->hidden_secret-->", "Unsupported HTML comment delimiter|Syntax ERROR"],
    ["<!--hidden_secret--!> still-data -->", "Unsupported HTML comment delimiter|Syntax ERROR"],
    ["<!-- outer <!--hidden_secret-->", "Unsupported HTML comment delimiter|Syntax ERROR"],
];
for (const [index, [markup, category]] of contexts.entries()) {
    test("HTML context " + index + " " + category, () => {
        reject("html", "<!--真实-->" + markup, '^"sample.html": (?:' + category + ")", "sample.html");
    });
}
const malformedHtml = [
    ["<!-- valid --><p>\xff</p>", "Invalid UTF-8"],
    ["<!-- valid --><div><!--hidden_secret", "Syntax ERROR|Missing syntax node"],
    ['<!-- valid --><div title="hidden_secret>', "Syntax ERROR|Missing syntax node"],
    ['<!-- valid --><script type="module" src="/x.js">', "Syntax ERROR"],
    ['<!-- valid --><script src="/x.js"> </script', "Missing syntax node"],
    ['<!-- valid --><script src="/x.js"/>', "Unsupported script boundary|Syntax ERROR"],
];
for (const [index, [source, category]] of malformedHtml.entries()) {
    test("invalid HTML tree discards earlier comments " + index, () => {
        reject("html", Buffer.from(source, "latin1"), category);
    });
}

test("tracked HTML preserves guide ranges and fixture digests", async () => {
    const expected = {
        // The Tauri callback template has script and style placeholders filled by the host.
        "apps/desktop/src-tauri/src/auth/callback.html":
            "b5020dc24fd0120b36b9a81570098c2c7ef79d94113078b248171e7d75d1ee7d",
        "apps/desktop/tests/renderer-feedback.html": "bdd503b71e0f262d07b8bcb3e1727ce87b118f7479444d573911e3b2d549ead2",
        "apps/web/tests/agent-strict-fixture.html": "d7a8c188fddbc1f6e9a721ccb0889cdd140a77c37a8809a1ebf0e38084f8868d",
        "apps/web/tests/desktop-notifications-fixture.html":
            "72b3ff7d9fe626e3efd11c1760277de542fa1ae75600c6cb1961deb935269ec4",
        "apps/web/tests/identity-strict-fixture.html":
            "73b19cb6c847410b6bfe8a122e7c8627f409f166d2f212586c33eddb0636196f",
        "apps/web/tests/interaction-fixture.html": "dc64c3ddc545fc17404716ca3f1c925caaa99356c02c2970117a50c9397ffd7e",
        "apps/web/tests/workspace-form-bridge-fixture.html":
            "faf7a08e494994ffc7e739c12dd968fc1e7351cb969f730d1b5717c2ce17b836",
        "fixtures/demo-app/index.html": "a18e94a56ac8757946e458abb46686b0dee08729d9dfd46de5417faea80e3d22",
    };
    const { inventory } = await import("../../scripts/source_inventory.mjs");
    const paths = inventory(root)
        .filter((entry) => entry.language === "html")
        .map((entry) => entry.path);
    const guidePaths = paths.filter((name) => name.startsWith("guides/"));
    const entryPoints = ["apps/desktop/src/renderer/index.html", "apps/web/index.html", "index.html"];
    assert.deepEqual(
        paths.filter((name) => !guidePaths.includes(name)).sort(),
        [...Object.keys(expected), ...entryPoints].sort(),
    );
    assert.ok(guidePaths.includes("guides/browser/account.html"));
    for (const path of guidePaths) {
        const raw = fs.readFileSync(join(root, path));
        for (const span of commentRanges(raw, "html", path)) {
            assert.deepEqual(raw.subarray(span.offsetByte, span.limitByte), Buffer.from(span.text));
        }
    }
    for (const path of entryPoints) {
        const raw = fs.readFileSync(join(root, path));
        assert.match(raw.toString(), /<html[\s\S]*<\/html>/i);
        assert.deepEqual(commentRanges(raw, "html", path), []);
    }
    for (const [path, digest] of Object.entries(expected)) {
        const raw = fs.readFileSync(join(root, path));
        assert.ok(raw.length > 0);
        assert.equal(createHash("sha256").update(raw).digest("hex"), digest);
        if (path === "apps/desktop/src-tauri/src/auth/callback.html") {
            assert.ok(raw.toString().includes("<script>{script}</script>"));
            assert.deepEqual(commentRanges(raw, "html", path), []);
            for (const body of ["run()", "/* comment */", "{script}alert(1)"]) {
                const changed = Buffer.from(raw.toString().replace("{script}", body));
                assert.throws(() => commentRanges(changed, "html", path), /Invalid callback template/);
            }
            assert.throws(() => commentRanges(raw, "html", "other.html"), /Unsupported inline script/);
        } else {
            assert.deepEqual(commentRanges(raw, "html", path), []);
        }
    }
});

test("only static SVG icons are eligible", () => {
    assert.deepEqual(parse("html", '<svg><g><path d="M0 0"/></g></svg>'), []);
    for (const body of ["<path/>", "<svg><g><!--x--></g></svg>", "<svg><title>test</title></svg>"]) {
        reject("html", body, "Unsupported HTML element");
    }
});

/**
 * Each dependency fault gets a fresh adapter instance. The real package manifests
 * and grammar files stay intact, including when other suites run in parallel.
 */
async function freshAdapter(fault) {
    const url = new URL("../../scripts/comment_syntax.mjs", import.meta.url);
    url.searchParams.set("fault", fault);
    return (await import(url)).commentRanges;
}

function changeMetadata(t, name, missing) {
    const read = fs.readFileSync;
    t.mock.method(fs, "readFileSync", (path, ...args) => {
        const data = read(path, ...args);
        if (!String(path).endsWith("package.json")) return data;
        const metadata = JSON.parse(data);
        if (metadata.name !== name) return data;
        if (missing) throw new Error("hidden_secret");
        return JSON.stringify({ ...metadata, version: "0.0.0" });
    });
}

test("MySQL lexer version is verified before measuring", (t) => {
    changeMetadata(t, "moo", false);
    reject("sql", "# synthetic comment", "MySQL lexer version mismatch");
});

for (const name of ["web-tree-sitter", "tree-sitter-bash", "tree-sitter-css", "tree-sitter-java", "tree-sitter-html"]) {
    test("pinned version required for " + name, async (t) => {
        changeMetadata(t, name, false);
        const scan = await freshAdapter(name + "-version");
        const html = name === "tree-sitter-html";
        reject(
            html ? "html" : "css",
            html ? "<!-- valid -->" : "/* actual */",
            "Parser version mismatch",
            "sample",
            scan,
        );
    });
}

for (const language of ["java", "html"]) {
    test("missing distribution metadata for " + language, async (t) => {
        changeMetadata(t, "tree-sitter-" + language, true);
        const scan = await freshAdapter(language + "-metadata");
        reject(
            language,
            language === "html" ? "<!-- valid -->" : "/* actual */",
            "Parser dependency unavailable",
            "sample",
            scan,
        );
    });
}

// Redirect only the core runtime import. No installed dependency is edited or removed.
for (const fault of ["missing", "abi"]) {
    test("core parser rejects " + fault, async (t) => {
        const actual = import.meta.resolve("web-tree-sitter");
        const redirected = actual + "?fault=" + fault;
        const replacement = "export * from " + JSON.stringify(actual) + ";export const LANGUAGE_VERSION=14;";
        const hooks = registerHooks({
            resolve(specifier, context, next) {
                if (specifier !== "web-tree-sitter") return next(specifier, context);
                return { shortCircuit: true, url: redirected };
            },
            load(url, context, next) {
                if (url !== redirected) return next(url, context);
                if (fault === "missing") throw new Error("hidden_secret");
                return { shortCircuit: true, format: "module", source: replacement };
            },
        });
        t.after(() => hooks.deregister());
        const scan = await freshAdapter("core-" + fault);
        const reason = fault === "missing" ? "Parser dependency unavailable" : "Parser ABI mismatch";
        reject("css", "/* actual */", reason, "sample", scan);
    });
}

for (const [language, name, abi, source] of [
    ["shell", "bash", 15, "#actual"],
    ["java", "java", 14, "/*actual*/"],
    ["css", "css", 15, "/*actual*/"],
    ["html", "html", 14, "<!-- valid -->"],
]) {
    for (const fault of ["missing", "abi"]) {
        test(language + " grammar rejects " + fault, async (t) => {
            const filename = "tree-sitter-" + name + ".wasm";
            const wasm = new URL(import.meta.resolve("tree-sitter-" + name + "/" + filename));
            assert.equal((await Language.load(wasm)).abiVersion, abi);
            assert.equal(parse(language, source).length, 1);
            // Substitute a different real grammar still within the core's compatibility range.
            const alternate = abi === 14 ? "css" : "java";
            const other = new URL(
                import.meta.resolve("tree-sitter-" + alternate + "/tree-sitter-" + alternate + ".wasm"),
            );
            const load = Language.load;
            t.mock.method(Language, "load", async (url) => {
                if (url.href !== wasm.href) return load(url);
                if (fault === "missing") throw new Error("hidden_secret");
                return load(other);
            });
            const scan = await freshAdapter(language + "-" + fault);
            const reason = fault === "missing" ? "Parser dependency unavailable" : "Parser ABI mismatch";
            reject(language, source, reason, "sample", scan);
        });
    }
}

test("root error state invalidates otherwise trustworthy HTML children", (t) => {
    const source = "<!-- valid --><p>outside</p>";
    const parseTree = Parser.prototype.parse;
    const parseMock = t.mock.method(Parser.prototype, "parse", function (text) {
        assert.equal(text, source);
        const tree = parseTree.call(this, text);
        const node = tree.rootNode;
        assert.equal(node.hasError, false);
        return {
            rootNode: {
                children: node.children,
                hasError: true,
                isError: node.isError,
                isMissing: node.isMissing,
                startPosition: node.startPosition,
            },
            delete: () => tree.delete(),
        };
    });
    reject("html", source, "Syntax error; line 1");
    assert.equal(parseMock.mock.callCount(), 1);
});

test("MySQL column names in CREATE TABLE never act as client commands", () => {
    const source =
        "CREATE TABLE example (\n source VARCHAR(20) CHECK(source IN ('a','b')),\n" +
        " UNIQUE(source, id)\n); -- actual";
    assert.deepEqual(
        parse("sql", source).map((span) => span.text),
        ["-- actual"],
    );
    reject("sql", source + "\nSOURCE ./file", "Unsupported MySQL client directive");
    reject("sql", "CREATE TABLE example (\n SOURCE ./file", "Unsupported MySQL client directive");
});

test("Bash absolute globs and read-write redirects keep real comments", () => {
    const condition = "[[ $name = /* && -f $name ]] || exit 1 # real";
    const redirect = 'exec 7<>"$dir/stop" # real';
    for (const source of [condition, redirect]) {
        assert.deepEqual(
            parse("shell", source).map((span) => span.text),
            ["# real"],
        );
        reject("shell", source + "\nprintf 'unclosed", "Syntax|Missing syntax node");
    }
    reject("shell", "[[ $name = /* && -f $name", "Syntax|Missing syntax node");
    reject("shell", "exec 7<>", "Syntax|Missing syntax node");
});

test("Tailwind prelude qualifies only complete directives without hidden comment markers", () => {
    const prefix = '@import "tailwindcss4" source(none);\n@source "../../src";\n';
    const variant = '@custom-variant data-open (&:where([data-open]:not([data-open="false"])));\n';
    const source = prefix + variant + "/* actual */ .rule { color: red; }";
    assert.deepEqual(
        parse("css", source).map((span) => span.text),
        ["/* actual */"],
    );
    reject("css", prefix + "@custom-variant bad (&:where(/*hidden_secret*/));", "Syntax|Unsupported CSS");
    reject("css", prefix + variant + "/* actual */ .rule { color: red; ", "Syntax|Missing syntax node");
});

test("Rust macro literals, raw strings and nested comments retain the original bytes", () => {
    const raw = Buffer.from('fn f(){ print!(r##"中文 // text"##); /*outer /*inner*/ end*/ } // 真实\r\n');
    const spans = commentRanges(raw, "rust", "example.rs");
    assert.deepEqual(spans.map((span) => span.text), ["/*outer /*inner*/ end*/", "// 真实"]);
    for (const { offsetByte, limitByte, text } of spans) {
        assert.equal(raw.subarray(offsetByte, limitByte).toString(), text);
    }
    for (const invalid of ["fn f(){", "// prefix\n/*", 'fn f(){ let t = r#"unclosed; }']) {
        assert.throws(() => commentRanges(Buffer.from(invalid), "rust", "bad.rs"), /Invalid native/);
    }
});

test("Docker directives and shell arguments stay code and heredocs are rejected whole", () => {
    const raw = Buffer.from('# syntax=docker/dockerfile:1\nFROM scratch\n  # 说明\nRUN echo "# string"\n');
    const spans = commentRanges(raw, "dockerfile", "Dockerfile");
    assert.deepEqual(spans.map((span) => span.text), ["# 说明"]);
    assert.throws(() => commentRanges(Buffer.from("# note\nRUN <<EOF\n# body\nEOF"), "dockerfile", "Dockerfile"));
    const ignore = Buffer.from("# one\n  # pattern\n**");
    assert.deepEqual(commentRanges(ignore, "dockerignore", ".dockerignore").map((span) => span.text), ["# one"]);
});
