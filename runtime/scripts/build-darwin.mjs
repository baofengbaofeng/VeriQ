/**
 * The Darwin private-files build runs only explicitly on a real Mac, uses the repository's pinned
 * node-gyp and an independent gyp graph, and triggers neither the Windows guardian nor install-time
 * compilation. The header cache must be named explicitly on the command line, and fault targets are
 * enabled only by a dedicated argument.
 * The build reads no product environment variables to enable fault capability, and official and
 * test artifacts are always copied separately.
 * Darwin output uses an independent directory and never overwrites the existing Windows
 * build/Release inventory names.
 * The macOS minimum version, exceptions, and C++ standard are set by the independent gyp, and the
 * actual compile inputs are evidenced separately by the target CI.
 */
import { execFileSync } from "node:child_process";
import { copyFile, mkdir } from "node:fs/promises";
import { isAbsolute, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Arguments allow only one explicit absolute cache directory and the optional independent test
 * switch, and the single separator passed by pnpm is removed before parsing. Extra arguments are
 * rejected so a typo is never silently interpreted as an official build or downloads headers into
 * the local default global cache. The cache path is used only by build tools and must not become a
 * product native-module search path.
 * A non-Mac host is rejected before any directory creation or node-gyp invocation, and no Darwin
 * headers are downloaded to Linux.
 */
if (process.platform !== "darwin") throw new Error("DARWIN_NATIVE_BUILD_REQUIRED");
const args = process.argv.slice(2);
if (args[0] === "--") args.shift();
if (
    args.length < 1 ||
    args.length > 2 ||
    !isAbsolute(args[0]) ||
    (args[1] !== undefined && args[1] !== "--test-schedules")
)
    throw new Error("DARWIN_NATIVE_BUILD_ARGUMENTS_INVALID");
const root = new URL("../", import.meta.url);
const tests = args[1] === "--test-schedules";
const headers = resolve(args[0]);
const native = new URL("native/darwin/", root);

/**
 * The native invocation uses argument arrays with an explicit independent directory and header
 * cache, and the test switch only decides whether to build the extra addon. Official code has no
 * test macros, and the later loader looks only for official Darwin artifacts, never falling back to
 * a test binary. Inherited standard output preserves real clang/node-gyp errors, and a failure does
 * not copy an old successful artifact to impersonate this run's output. Node header download
 * happens only in the real Mac build environment already allocated by CI. The cache is passed
 * explicitly by runner-temp, and this script never runs automatically during installation. Every
 * nonzero node-gyp result blocks subsequent copying, so old build output is not treated as current
 * success. testSchedules is only a gyp variable and is not passed into the product runtime
 * environment.
 */
await mkdir(headers, { recursive: true, mode: 0o700 });
execFileSync(
    process.execPath,
    [
        fileURLToPath(new URL("node_modules/node-gyp/bin/node-gyp.js", root)),
        "rebuild",
        "--directory",
        fileURLToPath(native),
        `--devdir=${headers}`,
        "--",
        `-Dveriq_native_tests=${tests ? 1 : 0}`,
    ],
    { stdio: "inherit" },
);

/**
 * Only after this run's node-gyp succeeds completely are the explicit target names copied, with
 * the official and fault addons each owning a fixed development location. No other platform's
 * build directory, unknown file, or headers are copied, and this development output is not given
 * the trusted identity of the installation inventory.
 * The corresponding dual-architecture CI must still actually load and run behavior tests; a
 * successful file copy does not equal a functional pass.
 * The production addon path never changes with the test switch, preventing official consumers from
 * accidentally depending on test exports.
 */
await mkdir(new URL("build/darwin/", root), { recursive: true });
await copyFile(
    new URL("build/Release/veriq_private_files.node", native),
    new URL("build/darwin/veriq_private_files.node", root),
);
if (tests) {
    await mkdir(new URL("build/native-tests/", root), { recursive: true });
    await copyFile(
        new URL("build/Release/veriq_private_files_fault.node", native),
        new URL("build/native-tests/veriq_private_files_fault.node", root),
    );
}
