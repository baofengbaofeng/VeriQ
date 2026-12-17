# Testing Standard

Define test layers, the TDD process, assertion honesty, coverage and platform-related verification requirements.

## 1. Principles

- Test **observable behavior** and external contracts, not implementation source strings, comment wording or accidental
  shapes of private structures.
- Prefer TDD for behavior changes: first write a failing test (RED), then implement until it passes (GREEN).
- Failures and blockers must be reported truthfully; never use tricks to turn red tests green.
- Automated suites must still run with **no model credentials**; AI-related cases must not depend on a real paid Provider
  unless the task explicitly authorizes it and isolates the configuration.

## 2. Layers

| Layer | Typical Location | Requirements |
| --- | --- | --- |
| Contract/unit | `tests/integration/server`, `packages/*/tests`, each package's `*.test.ts` | Fast and stable; covers pure logic, validation, reduction and authorization decisions |
| Component/integration | Services + MySQL, Runtime and native fixtures | Uses real protocols and fail-closed paths; avoid over-mocking security boundaries |
| Web E2E | `tests/e2e/browser`, Web Playwright | Real browser, isolated MySQL and key behaviors for each registered Web page |
| Desktop renderer | `tests/e2e/desktop`, desktop Playwright | Component behavior with controlled IPC responses |
| Native desktop | `tests/integration/desktop`, Tauri on the target OS | Actual host workflows and platform-specific behavior |
| Acceptance/platform | `tests/acceptance`, target OS CI | Installation, process names, stop scope, vaults and similar must be proven on the real target |

Do not infer higher-level acceptance from lower-level "green".

### Web page ownership

- Maintain [the Web page inventory](../../tests/e2e/WEB-PAGES.md) against the registered routes. Each standalone page
  has one primary spec under `tests/e2e/browser/pages`. Keep drawers and tabs with their owning page. Cross-page
  operation journeys live under `browser/journeys`. Browser interaction fixtures and fault injection may have their
  own focused specs under `browser/components`.
- During the user-requested consolidated regression, update the corresponding E2E specs for route, functionality,
  validation, permission, and persistence changes. Update the inventory for route changes and the affected journeys
  for cross-page changes. Verify individual iterations with focused checks.
- Verify real reads and writes through isolated test data and the running service. Intercepted responses can cover
  timing, error and rendering states. Product HTTP validation and persistence also require real requests.
- Keep desktop GUI specs under `tests/e2e/desktop`. Browser and desktop Playwright use independent discovery and
  execution commands. When moving coverage, compare the discovered titles and platform classifications before and
  after the move and update all CI and release entry points.

## 3. Playwright and Product Retry Semantics

- Product execution paths use Playwright `retries = 0`. Whole-case retries are orchestrated by VeriQ, at most once, and
  must meet the [retry admission and cleanup conditions](./coding-standard.md#126-retry). When a retry passes, `UNSTABLE`
  is counted only in the Job, CaseExecution and Run result reduction, while each Attempt keeps its true result.
- Engineering test configurations must not open broad retries to swallow flakiness; if retries are truly needed, provide a
  written rationale and do not change product-semantic assertions.
- Do not use fixed sleeps such as `waitForTimeout` for synchronization; use conditional waits and deterministic events.
- Do not use "force click/force visible" to hide locator or permission problems.

## 4. Prohibited Fake-Green Practices

- Broadly swallowing exceptions and then asserting success
- Weakening assertions (removing key field checks, changing equals to exists)
- Mocking away the UI/report that should be tested and still claiming end-to-end passing
- Forging reports, stop receipts or successful signature verification
- Silently skipping when MySQL/browsers/native toolchains are missing while claiming the gate passed
- Using a Linux VM browser instead of the pinned Chromium build on macOS to "pass" Mac test requirements

## 5. Negative-Case Categories That Must Be Covered (By Change Surface)

- Cross-Workspace access rejection
- Lease expiry, fencing conflicts, late reports
- Missing/incorrect-scope stop proof → capacity is not released
- Signature failure, revocation state
- When touching the historical offline result import protocol or compatibility fixtures, cover duplicate-import
  idempotency. Offline result import has left the MVP; for scope see
  [Production Route Scope](https://github.com/baofengbaofeng/VeriQ-Knowledge/blob/dev/对外接口与集成契约/README.md).
- Unauthenticated trigger/maintenance interfaces
- Tauri non-allowlisted IPC/wrong sender

### 5.1 Pagination, Search and Filtering Behavior

List and table changes must cover the following behavior through the affected real HTTP, IPC and temporary-query entry
points, following Section 15.6 of the Coding Standard:

- Requests use `page`, `size`, defaulting to `1` and `25`, with a maximum `size` of `100`; accessing a later specific page
  directly does not require the frontend to read the preceding pages first, and the response record count is limited by
  `size`.
- Cover the contract behavior for invalid integers, zero, negative numbers, the per-page cap, page-number and offset
  overflow, empty collections, the last page, and pages beyond the last page.
- Search can hit records outside the original first screen; combined filtering runs before pagination, stable sorting
  includes a unique identifier; the total counts only the same authorization and filter scope, and counting and page
  fetching use a consistent read view.
- Cover search fields, whitespace, case, special characters, enum text and invalid filter values; do not substitute
  backend queries with a full return whose results the frontend then hides.
- Real interaction verifies that paging, search, filtering and page size send the corresponding parameters; condition
  changes return to the first page, and canceled or late responses do not contaminate current results.
- Cover identity or Workspace switches, permission revocation, invalid IPC senders, and rejection of cross-user,
  cross-space and cross-temporary-context access.
- Temporary queries cover stable record identifiers, version conflicts, expiry, cancellation and cleanup; paging does not
  trigger draft saving or publishing, and desktop local queries do not upload to the cloud or persist bodies improperly.
- Under slow requests, consecutive edits verify that pending copies are bounded and the latest version and revision are
  correct; a delayed creation receipt is cleaned up after cancellation, and after scope A→B→A the old context remains
  invalid. Recording dynamic options and historical draft directories must also be accepted through real backend query
  entries.
- Selectors, message tables, import previews, capture previews and desktop local history are accepted through their actual
  entry points; static source scanning cannot replace behavior tests.

### 5.1 Pagination, Search and Filtering Behavior

List and table changes must cover the following behavior through the affected real HTTP, IPC and temporary-query entry
points, following Section 15.6 of the Coding Standard:

- Requests use `page`, `size`; accessing a later specific page directly does not require the frontend to read the
  preceding pages first, and the response record count is limited by `size`.
- Cover the contract behavior for invalid integers, zero, negative numbers, the per-page cap, page-number and offset
  overflow, empty collections, the last page, and pages beyond the last page.
- Search can hit records outside the original first screen; combined filtering runs before pagination, stable sorting
  includes a unique identifier; the total counts only the same authorization and filter scope, and counting and page
  fetching use a consistent read view.
- Cover search fields, whitespace, case, special characters, enum text and invalid filter values; do not substitute
  backend queries with a full return whose results the frontend then hides.
- Real interaction verifies that paging, search, filtering and page size send the corresponding parameters; condition
  changes return to the first page, and canceled or late responses do not contaminate current results.
- Cover identity or Workspace switches, permission revocation, invalid IPC senders, and rejection of cross-user,
  cross-space and cross-temporary-context access.
- Temporary queries cover stable record identifiers, version conflicts, expiry, cancellation and cleanup; paging does not
  trigger draft saving or publishing, and desktop local queries do not upload to the cloud or persist bodies improperly.
- Selectors, message tables, import previews, capture previews and desktop local history are accepted through their actual
  entry points; static source scanning cannot replace behavior tests.

### 5.2 Server Submission Validation

Use the affected production HTTP or tool entry point directly for negative tests. Cover missing, null, blank, wrong-type,
malformed, out-of-range, or unknown inputs where relevant. Cover missing privileges, cross-workspace or invalid
references, self-operation restrictions, and stale or concurrent state where relevant. Check the returned status and
error code and verify the server preserves business state, success receipts, and success audits after rejection. Exercise
the valid authorized operation through the same entry point. Include the frontend feedback check when the client changes.

## 6. Coverage and Quality Gates

- Unless the task explicitly narrows the scope, the line coverage target for Node.js tools and core TypeScript packages is
  **≥ 75%**.
- Use `pnpm lint` for Clippy and Biome. Review auxiliary parser reports separately and identify any unsupported source types.
- Critical paths (authentication, authorization, leases, stop proof, signing, credentials) still require dedicated behavior
  tests even when line coverage meets the target.
- The default release gate should run the full relevant tests; exits such as `--skip-tests` must carry a reason and must
  not pretend to be a verified release.

## 7. Platforms and Fixtures

- macOS: minimum 15; tests use pinned Chromium on the host; prove each architecture separately and never use Rosetta
  alone in place of an arm64/x64 conclusion.
- Linux/Windows: full-descendant stop proof and Job/process-group semantics are verified per the specification; do not
  impersonate them with the Mac controlled scope.
- Fixture data is repeatable and cleanable; crash compensation and idempotent cleanup must have tests.
- A failing native-module test must not be merged by "skipping it locally".

## 8. Common Local Commands (Follow the Repository Scripts)

```sh
# Workspace package tests and checks from the repo root
pnpm test
pnpm check

pnpm format:check
pnpm check:boundaries
pnpm --filter @veriq/web build
pnpm --filter @veriq/desktop build:renderer
pnpm desktop:test
node --test tests/contracts/control/*.test.mjs
```

Run the native and isolated MySQL suites from [CI](../../.github/workflows/rust-control.yml) with the required service dependencies. Measure the real platform separately from the renderer snapshots.

Use Node.js 24 and install the workspace with `pnpm install --frozen-lockfile`.
Run `node scripts/prepare_comment_tools.mjs --print-source` to identify the official PowerShell 7.6.6 archive.
Download the indicated file and pass its local path to `node scripts/prepare_comment_tools.mjs --archive <path>`.
The preparation tool verifies the pinned digest before extraction. Run `pnpm test:tools` for repository tooling tests.
Run the demo and SSO checks with `node --test fixtures/demo-app/*.test.mjs` on Node.js 24 with OpenSSL available for test certificates. The SDK starts the isolated demo using its own Node.js executable.

## 9. Checklist

- [ ] New behavior has RED→GREEN evidence
- [ ] Assertions target observable results and include necessary negative cases
- [ ] No fixed sleep is used for synchronization or hiding problems, and there are no fake reports or unauthorized retries
  swallowing flakiness
- [ ] No model key dependency; missing fixtures do not produce silent fake green
- [ ] Coverage and critical-path dedicated tests meet the requirements

## 10. Source Display-Column Width Check

Run `node scripts/line_width.mjs`, covering tests, fixtures and generated source.
The boundary acceptance for the display-column-width tool lives in `tests/acceptance/line_width.test.mjs`.
Check actual physical lines according to
[Unified Display-Column Width Calculation](./coding-standard.md#11-unified-display-column-width-calculation).
