# Coding Standard

This document defines VeriQ's cross-language coding and engineering requirements, and the precedence rules when these
requirements conflict with product constraints. Language details follow the dedicated guides.

## Contents

- **Coding** [1. Format and Tools](#1-format-and-tools) · [2. Naming and Identifiers](#2-naming-and-identifiers) ·
  [3. Comments (English)](#3-comments-english) · [4. Logs (English)](#4-logs-english) ·
  [5. Error Handling and Fail Closed](#5-error-handling-and-fail-closed) ·
  [6. Generated Artifacts and Immutable Outputs](#6-generated-artifacts-and-immutable-outputs) ·
  [7. Dependencies and Reuse](#7-dependencies-and-reuse) · [8. Checklist (Before Commit)](#8-checklist-before-commit)
- **Engineering** [9. Architecture Boundaries and Extensibility](#9-architecture-boundaries-and-extensibility) ·
  [10. Asset Compilation and Immutable Artifacts](#10-asset-compilation-and-immutable-artifacts) ·
  [11. Audit and Execution Events](#11-audit-and-execution-events) ·
  [12. Concurrency, Idempotency, State and Timeout Budgets](#12-concurrency-idempotency-state-and-timeout-budgets) ·
  [13. Database and Migrations](#13-database-and-migrations) ·
  [14. Dependencies and Licensing](#14-dependencies-and-licensing) ·
  [15. Documentation, Contracts and API Compatibility](#15-documentation-contracts-and-api-compatibility) ·
  [16. Error Handling and Observability](#16-error-handling-and-observability) ·
  [17. Outbound Network and External Integrations](#17-outbound-network-and-external-integrations)

## 1. Format and Tools

- Indentation: programmatic source code always uses **4 spaces**; tabs are prohibited (except explicit exceptions in
  `.editorconfig`, such as `Makefile`).
- Source must obey the [display-column hard limit](#11-unified-display-column-width-calculation). Prettier's
  `printWidth: 120` is only a layout target; the hard limit is determined by the display-column checker.
- Character set and newlines: UTF-8, LF, newline at end of file; follow the repository root `.editorconfig`.
- TypeScript/JavaScript: defer to Biome / Prettier / `tsc`; style details follow the
  "TypeScript/JavaScript Coding Standard".
- C/C++ native code: 4 spaces; keep consistent with the existing style of the platform's native module; new files must
  not introduce tabs.
- Do not establish a separate looser format standard for "temporary" or "placeholder" code.

### 1.1 Unified Display-Column Width Calculation

Each physical line of source and comments is at most **120 display columns**, using the same measure as an IDE's
120-column ruler in a monospace font. Display columns are computed separately from Unicode character count, UTF-8 byte
count, and JavaScript UTF-16 length.

- ASCII and ordinary narrow characters occupy 1 column; Chinese characters and characters whose Unicode East Asian Width
  is W/F occupy 2 columns.
- Combining marks (Mn/Me) and format characters (Cf) add no columns; Ambiguous width A counts as 1 column.
- Leading indentation, punctuation, quotes and comment delimiters all count; newline characters do not.
- A tab advances to the next 4-column tab stop, but tabs must not be used to bypass the existing space-indentation
  requirement.
- `// ` plus 59 Chinese characters is 121 columns and must wrap; a body of 60 Chinese characters is exactly
  120 columns.
- Applies to code, comments, import statements and generated source; overruns cannot be hidden by disabling
  checks or escaping wide characters.

Run `node scripts/line_width.mjs` for supported source types. Rust formatting uses rustfmt.
The scope includes tests, fixtures, build scripts, native code and installation scripts; generated source must be fixed in
the generator and regenerated. Markdown bodies, data schemas, dependency lockfiles and third-party dependencies are not
part of this source scan. Source examples inside those files must still follow the same column measure when written and
reviewed.

Line-width settings in Prettier are only layout targets and cannot guarantee that long comments and
strings meet the display-column limit. Do not pass off IDE automatic soft wrapping as wrapped source; overruns must be
broken for real in the source. Comment lines use the same limit, and the overflow must be wrapped. Code should break at
legal syntax boundaries. Strings must preserve runtime content and must not introduce newlines into SQL, snapshots or
templates.

### 1.2 Comment Body Length

Comment length counts only the effective body after removing indentation, comment delimiters, line prefixes and leading
or trailing whitespace, and is computed separately from display columns. Standalone single-line comments and the first
line's effective body of each comment block are **40–120 Unicode characters**. Continuation lines of block comments
have no 40-character lower bound. Both body length and the
[whole-line display-column width](#11-unified-display-column-width-calculation) must be satisfied. Do not pad words or
whitespace, or delete key explanations, merely to satisfy mechanical checks.

## 2. Naming and Identifiers

- The human-readable product name is **VeriQ**; technical identifiers stay lowercase: `veriq`, `@veriq/*`, `veriq_server`.
- TypeScript: follow the naming conventions in the TS guide; exported symbols must be coverable by public API comments and
  contract generation.
- Use the versioned SQL under `database/` and the binary names in `distribution/products.json`.

## 3. Comments (English)

- Source comments (module descriptions, public API documentation, critical-path inline notes) are always **English**; product
  names and technical identifiers may remain as-is.
- Comment coverage must be **> 40%** (comment lines / (comment lines + non-blank code lines)); only generated artifacts and
  vendored dependencies are excluded.
- Every comment explains the responsibility **here**, an invariant, a fail-closed point, or a non-obvious tradeoff;
  boilerplate padding is prohibited.
- Public methods, public classes, public interfaces/types and exported functions must have English comments; core branches
  and execution paths must be covered.
- Standalone single-line comments and the first line's effective body in block comments must contain English. Comments
  must meet the [body length](#12-comment-body-length) and
  [display column width](#11-unified-display-column-width-calculation) requirements; empty short titles and
  uninformative padding are prohibited.
- Test comments focus on describing behavior; do not pad them.
- Mechanical checks: `scripts/comment_audit.mjs` (body/coverage), `scripts/comment_blocks.mjs` (block layout) and
  `scripts/line_width.mjs` (display columns). An automatic pass does not replace human quality review.

Check Rust documentation with the selected Cargo features. Use the Node.js comment tools only on the source types their parsers support.

Fixed tokens whose context is confirmed by a mature parser and that have actual tool behavior evidence are counted as
functional code, contributing `C=0`, with their original text retained on non-empty physical code lines `K`. Tokens and
ordinary same-line explanations must both satisfy the display-column width; ordinary explanations continue to be counted
and body-checked independently. Pragma prefixes preserved by formatters have no counting effect. For supported tokens
and eligibility conditions see the [Tool Syntax Accounting ADR](https://github.com/baofengbaofeng/VeriQ-Knowledge/blob/dev/架构设计与决策记录/README.md#adr-028), the
[End-of-Line Type Checking Directive Accounting ADR](https://github.com/baofengbaofeng/VeriQ-Knowledge/blob/dev/架构设计与决策记录/README.md#adr-030) and the
[Trusted Comment Parser ADR](https://github.com/baofengbaofeng/VeriQ-Knowledge/blob/dev/架构设计与决策记录/README.md#adr-026).

### 3.1 Fixed Shape of Standalone Block Comments

C-style standalone documentation blocks always place the opening and closing delimiters each on their own line, expanding
them even when they could fit on a single line. The body starts with ` * ` on the next line; empty body paragraphs use
` *`. Delimiters keep the same indentation as the surrounding code. Ordinary standalone `/*` explanation blocks and `/*!`
license blocks follow the same shape and keep their respective opening marker.

```ts
/**
 * Verify with real temporary files that exported copies are reclaimed after success, cancellation and viewer failure,
 * while ensuring the original evidence bytes are unaffected.
 * Continuation lines may be shorter; do not pad with empty words merely to reach the character count.
 */
```

Do not let the body immediately follow `/**`, or let `*/` share a line with the last body sentence. The "first-line body"
is the first effective explanation in the example above; a delimiter-only line must not be treated as an under-length
comment. Inline type annotations, compiler/formatter directives and other tool syntax stay in place to avoid automatic
semicolon or directive semantic changes. Strings, templates, regular expressions, and fixture content that intentionally
tests comment text are not real source comments and must not be handled by whole-text regex replacement.

Use `scripts/comment_blocks.mjs` for sources supported by its parsers. If generated output fails checks, fix the generator and regenerate.
never edit generated files by hand. Block layout, body length, content quality and comment coverage are checked
separately; do not inflate coverage with added delimiter blank lines.

## 4. Logs (English)

- The message field of loggers, diagnostic prints and structured log events must be **English**.
- Other languages in request bodies, domain data and user input may be preserved as-is.
- Never output secrets, tokens, Cookies, passwords, complete credentials or unredacted privacy fields in logs.

## 5. Error Handling and Fail Closed

- Critical paths fail closed: authorization failure, lease/fencing invalidation, uncertain stop proof, signature
  verification failure and similar must not "try to continue as much as possible".
- Do not silently swallow exceptions after a broad `except Exception` / `catch (e)`; if catching is necessary, log in
  English and clearly define the degradation or failure semantics.
- Uncertain states must enter an isolation/manual-recovery path; never fake success.

### 5.1 Server Submission Validation

- Independently validate every submission at the authoritative service boundary. Apply this rule to browser, desktop,
  Runtime, CLI, MCP, Agent, and integration callers. Use shared contracts for the checks also used by clients. Derive
  the acting identity and effective permissions from verified credentials and current server state.
- Check the allowed media type, size, shape, required fields, nullability, whitespace-only values where content is
  required, types, actual formats, ranges, enums, and unknown fields. Include paths, query parameters, headers, and
  uploads when the operation consumes them. Reject ambiguous repeats of scalar parameters. Enforce an empty body
  when the operation declares one and distinguish this from a required empty JSON object.
- Validate references, ownership, current roles and permissions, state transitions, revisions, and idempotency in the
  shared domain operation. Place checks before side effects and enforce state-dependent checks within the relevant
  transaction. Recheck mutable authorization and revision after external I/O before applying its result.
- Exercise the production entry point directly with invalid and forbidden submissions. Assert the error and verify
  business data, success receipts, and success audits remain unchanged. Include an authorized valid case and keep
  failed attempts auditable under the current policy.

## 6. Generated Artifacts and Immutable Outputs

- The DSL is editable; artifacts such as TypeScript generated by the compiler are treated as **immutable**, and must not
  be manually edited and committed as source (unless the task is explicitly to adjust the generator and regenerate).
- Contract-generated files (such as `*.generated.ts`) may be updated only through the formal generate flow and must be
  committed together with the Schema/OpenAPI/samples.
- Ship the Web build under the verified Server package web directory.

## 7. Dependencies and Reuse

- Prefer mature third-party libraries; do not build your own cryptography, browser waits, Cron, schema/migration framework
  or generic report engine.
- New dependencies must comply with [Dependencies and Licensing](#14-dependencies-and-licensing) and remain consistent with
  the locked engineering baseline.

## 8. Checklist (Before Commit)

- [ ] Indentation is consistent with `.editorconfig`
- [ ] The display-column-width check has been run, and every physical line of code, imports and comments meets the
  [display-column requirement](#11-unified-display-column-width-calculation)
- [ ] Lint/format/typecheck for the touched languages pass
- [ ] The server enforces the submission rules for every changed entry point and direct negative tests cover each
  changed validation or authorization rule
- [ ] Public APIs and critical paths have adequate English comments meeting the
  [body length](#12-comment-body-length) and [display column width](#11-unified-display-column-width-calculation)
  requirements
- [ ] When source or accounting tools are involved, the comment audit has been run independently, the report
  accounting is complete, comment coverage is strictly greater than 40%, and body checks pass
- [ ] Logs are English and contain no sensitive information
- [ ] No immutable generated artifact was edited by hand; contract changes have been regenerated
- [ ] No style exceptions conflicting with the TypeScript and JavaScript guide or this general standard were introduced

## 9. Architecture Boundaries and Extensibility

Fix module responsibilities and dependency direction so that new features remain extensible without eroding the
control-plane/execution-plane separation.

### 9.1 Layering and Direction

The main source dependency direction is as follows.

```text
apps/web → packages/ui, packages/contracts
apps/desktop renderer → apps/web (public exports), packages/ui, packages/contracts
apps/desktop Tauri host → Rust Agent (local protocol)
packages/runner-worker → packages/runner-sdk
packages/compiler, packages/runner-sdk → packages/contracts
```

The HTTP call direction is as follows.

```text
Web, Tauri host → Rust server (platform API)
Rust Agent → Rust server (claim, heartbeat, report)
Rust server → approved HTTP data sources
Node Worker → system under test and its fixture services
```

- The control plane validates requests in Rust and does not depend on the frontend or execution packages to run.
  HTTP callers and the server interact according to the contract.
- The control plane **must not** depend on Playwright, Chrome, Tauri or desktop native modules to start or complete core
  APIs.
- Web/Desktop UI **must not** connect directly to the database or read server-side private key stores.
- `packages/contracts` stays free of business side effects; generated types may be depended on by all ends, but the
  contract package must not reverse-depend on apps.
- Do not introduce circular dependencies for convenience (for example, a mutable singleton shared between runtime and
  server).

### 9.2 Responsibility Boundaries

| Module | Should Do | Should Not Do |
| --- | --- | --- |
| `crates/server` | Authentication, authorization, queues and publication | Browser execution |
| `crates/runtime/agent` | Intake, evidence and reconciliation | Bypass the Supervisor |
| `apps/desktop` | GUI, allowlisted IPC, local packaged resources and historical report reads | Replace the local GUI with a remote web page, or run the test engine in the WebView |
| `packages/compiler` | DSL → immutable TS | Execute tests or access user keys |
| `packages/runner-sdk` | Deterministic execution and events | Product-level retry policy (retries belong to VeriQ) |

### 9.3 Extension Point Preferences

- For new capabilities, prefer: contract field extension → service adaptation → Runtime capability declaration → UI,
  rather than building fake UI pages first.
- Platform differences converge into the native/adapter layer; shared business code is not copied into multiple "almost
  identical" implementations.
- Storage backends (local files/S3 etc.) are isolated behind adapters; business services do not scatter SDK calls.
- AI Providers are integrated through adapters; the deterministic main path is fully usable without a Provider.

### 9.4 Configuration and Feature Flags

- Configuration is loaded and validated through unified settings; do not scatter magic constants without documentation.
- Feature flags must not bypass authorization or signature verification.
- Environment-specific URLs, domain constraints and similar are environment assets and must not be hardcoded arbitrarily
  outside execution-snapshot logic.

### 9.5 Code Quality and Extensibility

- New modules stay small and testable; public entry points have English comments describing invariants.
- Avoid "utility god buckets" that erase boundaries.
- Logic that appears for the third time should be extracted to the correct layer (contracts / domain service / adapter)
  rather than forked further.

### 9.6 Checklist

- [ ] No execution-engine dependency was introduced into the control plane
- [ ] Dependency direction follows the layering; no new circular dependencies
- [ ] Platform differences are in the adapter layer; contracts precede UI
- [ ] Extensions do not weaken invariants such as authorization/signing/stop proof

### 9.7 UI consistency and visual regression

Apply the confirmed VeriQ control standards to every equivalent Web and desktop entry point. Reuse the shared
component before introducing local styling. Use the project [UI polish skill](../skills/veriq-ui-polish/SKILL.md)
and [verification instructions](../../tests/visual/README.md) for cross-page changes.

- In editable rows, align the visible top, center and bottom of single-line peers and the left and right
  edges of repeated controls in each column within one CSS pixel. Align labels and hints to the control start.
  Center action icons and checkboxes on the control. Let help text wrap below it without displacing other fields.
  Allocate space to readable names and values before leaving excess space around an icon.
  Compare the visible leading and trailing field borders of a grouped editor row to the full-width selector
  above it within one CSS pixel. Check field content and action hit targets independently.
- Exercise list menus, editable rows, drawers, nested dialogs and their open dropdowns as distinct states.
  Measure after layout settles. Check keyboard return and review masked screenshots at supported widths.
  Include a negative layout fixture and a constrained case where wrapping is necessary.

- Highlight the current destination separately from expanded navigation groups. Keep labels aligned when
  selected or focused. Reveal the current link without moving keyboard focus or scrolling the document.
- Group list creation with the related table controls where space permits. Preserve permission checks,
  accessible headings, recovery actions and a clear priority among actions. Use the active interface language.
- Run `pnpm check:ui` for shared component misuse in feature views. Review context-dependent findings with
  `node scripts/check_ui_consistency.mjs --review` and compare rendered states before and after the change.
- Use shared 12px typography, 36px standard controls, 12px horizontal text padding, and 6px menu gutters plus
  6px option padding. Measure compound controls at the visible border. Keep icon-only actions borderless.
- Use `--vq-muted` for column header text in Web and desktop tables and option grids. Check the rendered text
  in both themes (`#667085` in light and `#98A2B3` in dark), including pinned columns, sorting buttons, editable
  column names and nested version labels. Preserve separate colors for sort indicators and form controls.
- Reserve 50px each for row numbers and standalone select-all columns. Center single-status columns and left-align
  multi-badge columns including their headings, even when the current page has only one badge per row.
- Use a readable business label where available. Keep identifiers and timestamps consistent with AGENTS.md.
  Display and edit time in the selected zone. Keep server validation and authorization independent of UI behavior.
- Use 425px for both the initial and minimum right drawer width. Preserve responsive push behavior.
  Check label and value alignment, orderly tab traversal, keyboard dismissal and restoration of the opening context.
  Show a centered, accessibly named spinner while attachment previews load. Check actual rendered content.
- Test English and Chinese, light and dark themes, supported desktop sizes and constrained surfaces.
  Distinguish intentional table scrolling from unintended surface overflow. Check loading, empty, long, invalid
  and failure states. Keep business data and session material out of screenshot baselines.
  Review differences before updating a baseline. Record missing fixtures, skipped routes and native coverage.

## 10. Asset Compilation and Immutable Artifacts

Constrain the DSL, validation, compilation, publication and execution snapshot to guarantee reproducible execution and
prevent "editing generated artifacts" or "running the latest draft" from breaking determinism.

Desktop offline execution requires a trusted signed package bound to the current issuer, account, workspace and
device. Only executable packages may run or submit results. Debug packages expose references for inspection only.
Do not export datasets, inject local secrets or treat offline evidence as a formal release gate.
For the applicable boundary see the
[contract note](https://github.com/baofengbaofeng/VeriQ-Knowledge/blob/dev/对外接口与集成契约/README.md).

### 10.1 Sources and Artifacts

| Type | Mutability | Rules |
| --- | --- | --- |
| DSL / resource draft | Editable | Through validation and permission control; not directly used as the production execution source of truth |
| Published version | Immutable | No in-place modification; changes go through a new version |
| Compiler-generated TypeScript | Immutable artifact | Do not manually edit and commit as source; generate only through the compiler |
| Execution snapshot | Frozen | Freezes assets, engine, environment, data version and row keys, roles, browser and other execution identities |

### 10.2 Validation and Publication

- Publication must pass contract/business validation; failure must not publish.
- A trusted compilation completion receipt must verify the device, lease/fencing, engine inventory and upload completeness
  (per the specification).
- Do not treat "queued successfully only" as "verified published".
- The version content hash (such as sha256) must be verifiable; tampering fails closed.

### 10.3 Execution Determinism

- The Runner executes the frozen snapshot with the locked engine. Formal runs use published assets. Online DEBUG may use
  an immutable draft candidate verified by a trusted Runtime, and an executable manifest is generated only after
  successful verification. A verification failure ends with the real final state; do not fall back to the mutable draft or
  the workspace's latest files. For details see
  [Unified Queue and Verification Boundary](https://github.com/baofengbaofeng/VeriQ-Knowledge/blob/dev/架构设计与决策记录/README.md#adr-010).
- Playwright product paths use `retries=0`. Whole-case retries and aggregated results follow
  [retry rules](#126-retry).
- Assertion truth comes from versioned expectations; never write the current actual value back and pass it off as the
  baseline (unless there is an explicit baseline update process and it has been reviewed).

### 10.4 Engine and Dependency Closure

- Execution dependencies are versioned. Compatibility verification of historical signed offline packages continues to
  check signatures, manifests, exact closures and file digests, and the trust root must be established independently.
  Historical verification does not open new issuance, download, import or execution entry points for the first release.
  For details see
  [Trust Boundary of Historical Offline Packages](https://github.com/baofengbaofeng/VeriQ-Knowledge/blob/dev/架构设计与决策记录/README.md#adr-016).
- Engine candidate and promotion identities must not be overwritten; desktop upgrades must not silently replace the test
  engine.
- The Node 24 execution engine is separate from the system WebView.

### 10.5 Fixture and Data

- Fixture preparation/cleanup is idempotent; crashes are compensable.
- Business identity is separate from platform login identity; cleanup failures affect the outcome (must not be silently
  ignored).
- During online execution, static row bodies and HTTP mapping values enter controlled execution-process memory through
  the current authorized channel. Generated source, downloaded artifacts, validation and execution working directories,
  IPC persistent caches, SQLite, logs and local reports must not store data bodies. Screenshots, Traces or other evidence
  that may echo data that cannot be reliably redacted are prohibited from collection per the task.
- Validate data with the frozen version and digest; a controlled temporary-memory overrun must return an explicit error.
  Normal completion, failure, cancellation, lease expiry and crash recovery must all verify cleanup and process state.
  Historical compiled packages containing bodies must be re-verified from the original frozen dependencies as compatible
  online artifacts before execution. For details see the
  [Online Static Data Transfer Contract](https://github.com/baofengbaofeng/VeriQ-Knowledge/blob/dev/对外接口与集成契约/README.md).

### 10.6 Checklist

- [ ] No generated TS or published version content was manually edited
- [ ] Execution paths bind the snapshot hash/engine identity
- [ ] Validation failures and receipt failures both fail closed
- [ ] When historical offline packages are involved, closure and signature verification are preserved, and no first-release
  offline execution, issuance, download or import path is opened
- [ ] Online dataset bodies did not enter local persistent artifacts, and cleanup and evidence policies meet the
  specification

## 11. Audit and Execution Events

Constrain the integrity, authorization and reliability of audit logs, execution event streams and real-time notifications
to support accountability and observability.

### 11.1 Audit Log (Who Did What to Which Object and When)

At minimum cover:

- Login/logout, session revocation, user deactivation
- Workspace member and role changes, invitations
- Asset publication, archiving, permission-related configuration changes
- Runtime authorization/revocation, service token creation and invalidation
- Maintenance task triggers, evidence retention period changes
- Sensitive exports. Audit related to historical offline package issuance is retained for compatibility checks, and the
  first release must not restore issuance entry points in order to fill audit gaps.

Requirements:

- Record the operator identity type, object ID, result and UTC time. Within a Workspace scope, record the real Workspace.
  Login, logout and installation-level events may omit this field when no Workspace exists; do not fabricate an owning
  space or write a global event into an arbitrary tenant.
- Messages are English; no plaintext secrets
- An audit write failure must not yield an implicit success where "the operation succeeded but left no trace"—critical
  security operations must fail closed or use a synchronous alerting policy (per the specification)

### 11.2 Execution Events

- Events such as Attempt progress, steps, assertions, cancellation, loss of contact and stop proof enter a unified protocol
  for reports and SSE/subscriptions.
- Events must carry order/sequence numbers or equivalent monotonic semantics, avoiding out-of-order display as incorrect
  reduction.
- Subscriptions and SSE must verify Workspace and membership; cross-space wiring is prohibited.
- Client reconnection must not duplicate side effects; server state is authoritative.

### 11.3 Reliability

- Critical final states (finish, cancellation completion and retained results of historical offline imports) are
  authoritative as persisted state; the event stream is a derived view.
- "Late events" are allowed but must be consistent with fencing/idempotency rules; a late old-generation event must not
  overwrite a new generation.
- Do not bypass the service layer to modify the database directly for delivery convenience.

### 11.4 Retention and Queries

- Audit and execution events follow the retention policy; query interfaces are paginated and authorized.
- If an administrator cross-space audit capability exists, it must have an explicit role and the audit itself must be
  traceable.

### 11.5 Checklist

- [ ] New security-sensitive write operations have audit points
- [ ] Event subscriptions verify the Workspace
- [ ] Out-of-order/late events do not break fencing and reduction
- [ ] Audit and events leak no secrets

## 12. Concurrency, Idempotency, State and Timeout Budgets

Constrain queue claims, leases, fencing, cancellation and result writes to reduce races, duplicate execution and incorrect
capacity release. Implement with explicit concurrency caps, timeouts and batch budgets, avoiding unbounded waits, resource
exhaustion and fake stability that "relies on sleeping for a while".

### 12.1 Product Default Budgets (Mandatory)

| Budget Item | Default | Description |
| --- | --- | --- |
| Unfinished Runs | 10 | Excess must be rejected or handled by an overlap policy; never silently let an unbounded queue grow |
| Online global browser contexts | 4 | Control-plane scheduling cap |
| Browser contexts per Workspace | 2 | Space isolation cap |
| Historical offline local concurrency | 1 | Legacy boundary reused for compatibility checks; the first release does not open offline execution |
| Heartbeat | 10s | Agent → control plane |
| Lease | 60s | Validity period of execution rights |
| Playwright `retries` | 0 | Product path |
| Whole-case retries | ≤1 | Orchestrated by VeriQ; see "Retry" |

Changing the above defaults requires specification/ADR approval, and synchronized contracts, configuration validation and
tests.

### 12.2 State Machine Discipline

- State transitions such as Run / Job / Attempt / stop proof must follow the legal edges in the specification; jumping or
  "casually editing DB fields" to bypass the service layer is prohibited.
- Business results, cleanup results, evidence integrity and process stop proof are different facts and must be persisted
  separately before reduction.
- The result reduction order is fixed: `ERROR > INCOMPLETE > FAILED > CANCELLED > UNSTABLE > SKIPPED > PASSED`. Never store
  only the highest-priority string and discard the original facts.

### 12.3 Leases and Fencing

- Heartbeats and leases use the product default budgets. A lease becomes invalid on expiry; execution rights must not be
  revived.
- A claim allocates only `LEASED` Attempts. Before activation, the allocated artifacts may be downloaded with authorization
  to verify the immutable closure. A Worker may be spawned, or business authentication, fixtures and other business side
  effects may begin, only after explicit activation is confirmed. When recovering a not-yet-activated claim with the same
  `clientRequestId`, rotate the token and fencing so the old proof is immediately invalid, while preserving the original
  deadline. An already-activated claim returns a conflict and does not grant execution rights again. See
  [Unified Fenced Execution Decision](https://github.com/baofengbaofeng/VeriQ-Knowledge/blob/dev/架构设计与决策记录/README.md#adr-010).
- When device identity and the lease/fencing proof are valid but the requester has lost authorization, the heartbeat
  returns `cancelRequested` and does not renew the lease. When the device identity or the lease/fencing proof is invalid,
  the heartbeat must fail closed.
- All writes that change in-execution state must verify the lease/fencing; reports with late or old fencing must be
  rejected or isolated and must not overwrite new-generation results.

### 12.4 Idempotency

- External triggers, maintenance batches and artifact-upload completion receipts must support idempotency keys or
  equivalent deduplication. Bind the idempotency key to the authorized principal, scope and request content, and handle
  concurrency with persistent unique constraints and atomic transactions.
- When side effects are unknown, first check the stored state by business key or idempotency key, then continue following
  the [retry rules](#126-retry). A standalone check-then-write is not sufficient as deduplication protection.
- The idempotency and source semantics of historical offline imports must be preserved, and historical records must not
  overwrite authoritative online Attempt records. The safety of duplicate imports is checked only in historical-protocol
  compatibility fixtures; the first release does not restore production write paths.

### 12.5 Capacity, Isolation and Backpressure

- Limit unfinished Runs and global and per-Workspace browser concurrency per the product default budgets. Historical
  offline local concurrency is used only to check legacy path semantics.
- Logical cancellation, timeout, or a missing PID is not enough to prove a process has stopped. When a stop is
  unconfirmed, contact is lost, or process state is unknown, isolated capacity must be occupied; it must not be treated as
  idle and released.
- Only browser tasks occupy browser capacity; compilation/cleanup use their own quotas and must not be mixed, which would
  cause false throttling or false admission.
- Queues and uploads must have backpressure and may reject, delay, or return `hasMore`. Unbounded buffering that causes OOM
  is prohibited.
- Artifact and log disk usage is constrained by retention periods and capacity configuration. When full, fail closed and
  alert; do not silently drop critical evidence while reporting `PASSED`. Raw evidence that expires later with
  authorization does not rewrite historical results or integrity. Retention maintenance must continue to protect pinned
  references and security fences; see
  [Report Evidence Retention Decision](https://github.com/baofengbaofeng/VeriQ-Knowledge/blob/dev/架构设计与决策记录/README.md#adr-014).
- When reaching the cap causes browser-context creation to fail, return an explicit error; do not stall the claim loop.

### 12.6 Retry

- Playwright and whole-case retries follow the product default budgets. Whole-case retries use a new Context, new fixtures
  and a new working directory.
- After the first failure, an `UNSTABLE` retry result is produced only when the retry passes. That result is aggregated by
  Job, CaseExecution and Run, still retaining the more severe result per the established priority, and the default gate
  does not pass. Preserve the true result of each Attempt; Attempts do not use `UNSTABLE`.
- Non-retryable errors (authentication, contracts, signatures, explicit business assertion failures and similar) must not
  be automatically retried as a whole case.
- Even for a retryable transient failure, automatic whole-case retry still requires trusted successful cleanup proof for
  the declared fixtures (`cleanupSnapshotSha256`, cleanup state `SUCCEEDED`), or both trusted
  `hasPotentialWrites:false` and `READ_ONLY_OBSERVED`. When evidence is insufficient, keep the original final state and
  record `RETRY_SAFETY_UNCONFIRMED`. For specific admission see the
  [Online Execution Contract](https://github.com/baofengbaofeng/VeriQ-Knowledge/blob/dev/对外接口与集成契约/README.md).
- When side effects are unknown, or stop state after a timeout is unknown, blind retries are prohibited to avoid duplicate
  external writes.
- After a timeout, distinguish retryable transient failures, non-retryable failures, and unknown stop or side effects. When
  stop or side effects are unknown after a timeout, isolate.

### 12.7 Timeout Design Principles

- Every potentially blocking I/O, lock wait, subprocess, browser operation and outbound HTTP call must have an **explicit
  timeout** and a fail-closed path after the timeout. Use "Retry" to decide retryability and "Capacity, Isolation and
  Backpressure" to handle capacity whose stop is unconfirmed.
- Do not use a fixed `sleep` as synchronization or "waiting for the system to stabilize".
- The Attempt total budget and the per-step or per-HTTP timeout should have a containment relationship, and bounded time
  should be reserved for teardown. The online lease is a separate authorization window renewed by valid heartbeats, not
  the Attempt's total time limit. The Runtime uses a monotonic-clock watchdog to stop and clean up after lease expiry or
  cancellation. Inner operations must have their own limits and cleanup paths and must not rely solely on lease
  interruption. See [Unified Queue and Verification Boundary](https://github.com/baofengbaofeng/VeriQ-Knowledge/blob/dev/架构设计与决策记录/README.md#adr-010) and
  [Agent Supervision](https://github.com/baofengbaofeng/VeriQ-Knowledge/blob/dev/架构设计与决策记录/README.md#adr-011).

### 12.8 Timeout Budget Categories

Implementation must materialize these in configuration or constants and document them. The exact millisecond values may be
environment-configured, but **categories must not be missing**. New calls must be assigned to a category with the default
value source stated.

| Category | Typical Objects | Requirements |
| --- | --- | --- |
| Control-plane inbound | API handlers, SSE writes | Avoid a single request saturating the event loop; stream or paginate large responses |
| Control-plane outbound | AI Provider, S3, Webhook | Explicit connect/read timeouts and maximum retry counts |
| DB | Queries, transactions, migration locks | No long transactions; bounded batches for maintenance |
| Queue/maintenance | lease reap, cleanup, expire | Bounded batch size; return `hasMore` |
| Runtime local | Compilation, dependency installation, browser launch | Terminate on timeout and enter the stop/isolation state machine |
| Browser/case | Navigation, assertions, fixtures | Use Playwright conditional waits; no unbounded waits |
| Desktop IPC | Tauri commands | Renderer waits have timeouts; failures are displayable and do not freeze the UI |
| Stop teardown | Worker/Chrome exit observation | Has a deadline; observation timeout is treated as an unconfirmed stop |

### 12.9 Concurrency-Safe Implementation Requirements

- Claims and capacity deductions must be completed atomically in a database transaction; when relying on MySQL
  capabilities (such as `SKIP LOCKED`), the doctor/migration entry must reject unsupported environments.
- Do not update shared counters or Attempt final states with "read then write without a version".
- Local SQLite/file-lock paths must handle crash recovery and generational CAS; do not assume the process never dies.

### 12.10 Performance-Related Change Discipline

- Base changes on measurable data (latency, queue depth, failure rate); no benchmark-free "optimization" overhauls.
- Do not sacrifice authentication, fencing, signature verification or stop proof for throughput.
- Hot paths avoid N+1 queries and unindexed filters; required indexes ship with migrations.

### 12.11 Mandatory Negative and Performance Tests

- Two claimers racing for the same Job
- A late finish after lease expiry
- Reporting an old fencing value
- Out-of-order cancellation and completion
- Duplicate triggers. Deduplication of historical offline imports and online-record protection are checked in compatibility
  fixtures.
- Capacity not released when stop proof is missing
- Capacity caps and rejection paths
- Critical timeout and boundary paths, covering at least outbound timeouts, stop-observation timeouts and maintenance
  batch boundaries

If performance tests are used as a gate, fix the environment and version; never mask variance by retrying until green.

### 12.12 Checklist

- [ ] State transitions go through the service layer and are legal
- [ ] lease/fencing/idempotency cover write paths
- [ ] Uncertain stops do not release capacity
- [ ] Race and out-of-order negative cases have tests
- [ ] New blocking points have timeouts and fail closed
- [ ] No `sleep` synchronization or unbounded buffering was introduced
- [ ] Capacity, heartbeat, lease and retry defaults were not silently changed
- [ ] Timeouts and backpressure have observable log/metric fields

## 13. Database and Migrations

Constrain the MySQL schema, SQL installation migrations and data integrity so that production and tests use the same
frozen structure.

### 13.1 Naming and Storage Conventions

- Every VeriQ-owned physical table and view must use exactly one lowercase `veriq_` prefix and a snake_case
  name. This includes MySQL business, audit, association and migration tables (`veriq_schema_versions`),
  `veriq_effective_memberships` and SQLite runtime, recording and desktop audit stores. Database engine objects
  and external evidence source schemas are outside this namespace. Keep API fields and object keys independent.
- Never edit a released migration or checksum to change a table name. Use an append-only, data-preserving rename
  migration. Legacy names are limited to historical DDL, guarded upgrade paths and their fixtures. Verify both
  clean installation and upgrade with populated rows, interruption recovery, foreign keys, views and backup tooling.
- Use the migration inventory and compare the physical schema in the target database before startup.
- Externally visible platform business identifiers use stable UUIDs. MySQL project tables (including the project version
  table) use an `id BIGINT NOT NULL AUTO_INCREMENT` primary key. UUIDs, composite domain keys, workspace and digest, and
  installation singleton keys use `unq_` unique indexes. Ordinary indexes use `idx_`, including foreign-key support
  indexes.
- SQLite's equivalent primary key is `id INTEGER PRIMARY KEY AUTOINCREMENT`; business unique keys must have an explicit
  `unq_` index. Internal row numbers do not replace business identifiers in HTTP, IPC or resource references.
- Every relational table contains non-null `created_at`, `created_by`, `updated_at`, `updated_by`. MySQL time defaults to
  `CURRENT_TIMESTAMP(6)`, and update columns additionally have `ON UPDATE CURRENT_TIMESTAMP(6)`; SQLite uses database
  `CURRENT_TIMESTAMP` UTC expressions and update triggers. Store instants in UTC.
- Web and desktop date and time controls use the account's selected IANA time zone for typing, calendar selection,
  today, defaults, validation, restored values and filter or export bounds. Resolve the shared display preference
  before falling back to device settings. Changing the display zone preserves stored instants.
- Use the shared picker and the selected zone's regional numeric date order, separators and hour cycle. For UTC
  and zones without a region use `YYYY-MM-DD` and a 24-hour clock. Keep the shared table timestamp format.
  Omit zone suffixes from ordinary labels and headers. Keep zone names in the time zone selector.
- Convert local input to UTC at the request boundary or on the server with the explicit zone. For inclusive local
  dates, convert the first midnight and the midnight after the last day separately. Use an exclusive upper bound
  and never assume a day lasts 24 hours. Reject nonexistent local times and preserve an unchanged repeated instant.
  Verify different account and device zones, midnight, daylight saving transitions, reopened filters and exports.
- The audit principal comes from an authenticated employee, service account, Runtime or explicit background operation, and
  is not accepted from a request field; historical values with unknown origins are explicitly marked, and the owner or
  token creator must not impersonate the operator. Existing user foreign keys for permissions and display are stored
  separately as domain fields. Creation audit is not overwritten by later business updates.
- Except for the TEXT family and JSON, ordinary fields are `NOT NULL` with a non-NULL database default; auto-increment
  columns do not declare an explicit DEFAULT due to MySQL syntax limitations. Defaults must fail closed and must not
  implicitly authorize, produce a valid lease or expand capacity. Optional values are expressed with a separate presence
  marker or a constrained relationship, distinguishing absence from a legal zero/empty value; do not fabricate parent
  records, remove foreign keys/unique constraints, or switch to TEXT/JSON to evade the standard.
- InnoDB + utf8mb4; connection `time_zone='+00:00'`.
- UUIDs and machine keys use a case-sensitive collation; ordinary text uses the declared Unicode collation.
- Business state, leases and similar use separate columns; DSL, snapshots and diffs use JSON. Do not stuff critical query
  conditions only into a large unindexable JSON, unless the specification explicitly provides otherwise. For the local
  persistence boundary of online execution see [Fixture and Data](#105-fixture-and-data).

### 13.2 Integrity and Constraints

- Uniqueness within a space, version numbers, idempotency keys, step assertions within an Attempt and similar unique
  constraints must be enforced at the database layer, not left to the application "happening" to be correct.
- Cross-resource references, in addition to FK/composite constraints, require service-layer Workspace ownership
  validation.
- Archiving ordinary resources does not arbitrarily release business keys (follow the specification).
- "A globally guessable ID means read/write access" without Workspace scope is prohibited.

### 13.3 Migration Discipline

- Change physical structure through independently registered SQL migrations, executed by the maintenance process under
  the current database's named lock.
- Verify empty-database installation, re-running the same version, and resuming after interruption; stop on unknown tables
  or existing definitions that deviate. Production business processes map only migrated tables.
- Long locks, full-table rewrites and online rollout of large tables without indexes must be explicitly flagged as risks in
  review.
- The doctor/migration entry rejects old MySQL versions that do not support queue prerequisites such as `SKIP LOCKED`.
- Migrations stay consistent with SQLx queries and the persisted field descriptions in contracts.

### 13.4 Transactions and Concurrency

- Queue-related transactions use the isolation level required by the specification (such as READ COMMITTED) and test
  deadlock retries.
- Claim, capacity and fencing updates must be atomic; application-layer check-then-modify without protection is prohibited.
- Large maintenance tasks use bounded batches + `hasMore`; never run an unbounded full-table scan in one transaction.

### 13.5 Data Security

- Key material does not enter plaintext business tables; credentials use a secret reference/version model.
- Backups and exports must consider sensitive fields; logs and exceptions must not print connection passwords.
- Test databases may be rebuilt; never commit an unredacted production dump directly or use it for shared fixtures.

### 13.6 Local and Offline Storage

- All VeriQ-owned SQLite tables use the `veriq_` prefix and restricted file permissions. Online flows may persist task
  state and authorized reports, but must not persist execution dataset bodies. Historical local records are limited to
  compatible reads, checks and cleanup per the specification.
- Local database crash recovery, WAL/sync modes and generational CAS follow the existing ADR/implementation conventions; do
  not arbitrarily change them to "disable safety options for speed".

### 13.7 Checklist

- [ ] All project tables and views have the `veriq_` prefix. New table/column naming, UTC, platform entity UUIDs and approved physical primary key conventions are correct
- [ ] Unique constraints and ownership validation are in place
- [ ] Migrations are reviewable and rollback-capable, or have explicit risk notes
- [ ] Queue/capacity paths are atomic

## 14. Dependencies and Licensing

Define the selection, pinning, license compatibility and change process for third-party dependencies, reducing supply
chain and compliance risk.

### 14.1 General Principles

- The repository license is **AGPL-3.0**; do not change the project license arbitrarily.
- Prefer mature, actively maintained, well-documented libraries; do not reinvent cryptography, browser waits, Cron,
  migration frameworks or generic report engines.
- Product dependencies must not use `latest` or floating major versions without an upper bound; keep exact pins.
- JavaScript uses a pnpm workspace. The root `package.json` pins pnpm **11.25.0**, and `pnpm-workspace.yaml` preserves
  `saveExact`, strict engine/peer and the approved installation policy. CI and releases install from frozen lockfiles.
- Cargo manifests and lockfiles own production Rust dependencies. The workspace lockfile pins Node.js tools and demo dependencies.

### 14.2 License Compatibility

| Preference | Description |
| --- | --- |
| Usually acceptable | Permissive licenses such as MIT, Apache-2.0, BSD (still must be recorded) |
| Requires careful assessment | Copyleft such as GPL/LGPL; confirm whether distribution and linking obligations are acceptable |
| Network copyleft | Introducing an AGPL dependency requires special review of whether it expands the contamination surface |
| Prohibited by default | Unknown licenses, proprietary non-distributable, missing licenses |

Before adding or upgrading, record in an ADR the package name, exact version, declared license, usage boundary and security
rationale, including the check results for known high-severity vulnerabilities. Unknown or custom licenses must be approved
in advance.

### 14.3 Security and Maintenance Signals

- Do not introduce dependencies affected by unpatched high or critical CVEs. Record advisory applicability and mitigation;
  mitigation does not constitute an exception that permits shipping an applicable unpatched vulnerability. See the
  [Security Standard](./security-standard.md).
- Prefer packages with recent maintenance and responsive issues; long-stalled projects require a written rationale.
- Watch transitive dependency risk; review unusual additions in the transitive tree when the lockfile changes.
- Relaxing the minimum release age, disabling integrity checks, or turning off engine/peer strict mode requires written
  approval and an ADR. Lifecycle scripts are enabled only per the approved allowlist.

### 14.4 Relationship with the Locked Baseline

Moving the following families requires user/coordinator approval and an ADR update:

- Rust 1.93.1, Axum, SQLx, MySQL 8.4
- React 18, Vite 6, Tailwind 3, react-router-dom 7.18.5
- Node 24, exact pnpm 11.25.0, Playwright engine identity
- Tauri and the desktop packaging toolchain

Patch-level updates also require an ADR recorded in advance, running the relevant tests, and stating the motivation
(security fix or defect correction) in the commit description. Updates touching the locked baseline additionally require
explicit approval.

### 14.5 Change Process

1. Clarify the need and whether a reusable dependency already exists in the repository.
2. Assess license, vulnerabilities, maintenance, transitive dependency size and platform support. Record an ADR before the
   change; obtain approval per the above for locked baselines or licenses requiring special approval.
3. Write the exact version; update the lockfile.
4. Synchronize the locked-baseline record and affected `THIRD_PARTY_NOTICES` / SBOM process inputs.
5. Run the relevant `check`/`test`; state whether the execution engine or server archive is affected.

### 14.6 Prohibited Practices

- Forking an entire third-party application's code to pad the repository
- Treating unlocked system-global packages as product dependencies
- Mixing the operating system WebView with the independently pinned Node and Chromium engine
- Bundling undeclared third-party binaries in frontend artifacts or offline packages

### 14.7 Checklist

- [ ] Exact versions are pinned; the lockfile is updated
- [ ] An ADR recorded the license, version and security rationale before adding or upgrading
- [ ] No applicable unpatched high or critical vulnerabilities
- [ ] Baseline family changes are approved and have an ADR
- [ ] Relevant tests and SBOM/NOTICE obligations are considered

## 15. Documentation, Contracts and API Compatibility

Define how specifications, ADRs, user documentation and cross-language contracts are maintained, ensuring
"implementation / types / samples / documentation" stay consistent. Constrain how public HTTP, IPC and result protocols
change, ensuring clients, Runtime and external schedulers can evolve safely.

### 15.1 Documentation Layers

| Layer | Purpose | Change Rules |
| --- | --- | --- |
| `AGENTS` / this rule set | Long-term constraints and collaboration | Change carefully; requires coordinator/user confirmation |
| `contracts/openapi/v1/openapi.yaml` | External contracts and product behavior | Update the corresponding contract or ADR before implementing behavior changes |
| `VeriQ-Knowledge/架构设计与决策记录` | ADRs: technology selection and baseline | Dependency/architecture lock changes must have an ADR |
| `VeriQ-Knowledge/质量验证与发布验收` | Acceptance and handoff | Does not replace contracts or ADRs; not written into AGENTS |
| `VeriQ-Knowledge/部署发布与运维恢复` operational docs | Development, release, offline, AI and similar | Synchronized with code; stale commands must not be passed off as current |
| `packages/contracts` | Schema / OpenAPI / generated types / samples | Single source of truth; manually edited generated artifacts are prohibited |

### 15.2 Naming and Documentation Honesty

- The human-readable product name is uniformly **VeriQ**; technical identifiers are lowercase.
- In specifications, plans, API/GUI titles and generated documentation, do not write the product name as `veriq` to pad a
  brand name.
- Log messages must be English, and machine-readable error codes use stable identifiers. Chinese user documentation keeps
  the glossary consistent (Workspace, Run, Attempt, Runtime and similar keep the agreed translation or original).
- Commands in plans may be marked "verified usable" only after they have actually run successfully.
- Do not delete known limitations to manufacture "done on paper".
- Do not write progress and milestones into long-term AGENTS-type contracts.
- Sample configuration must not contain real secrets; use obviously fake data.

### 15.3 Source Contracts and Generation Flow

- Use `contracts/openapi/v1/openapi.yaml` for registered HTTP operations and `contracts/` for wire schemas. Check the shared UI models in `packages/contracts` separately.
- Do not hand-write "temporary fields" in handlers or clients that drift from the contract, and do not change only one
  side's hand-written types or only the implementation without updating the contract.
- APIs are defined by business resource and operation. For the same business semantics, prefer reusing existing
  operations, request/response contracts and server-side use cases, covering authorized calls from each end.
- Differences in authentication, transport or parameters across ends are preferably handled by a protocol adaptation layer.
  The adapter completes trusted context from verified identity, session and resource bindings, checks it against the scope
  explicitly provided by the caller, and then enters unified business authorization and validation.
- When an operation has independent business semantics, authorization boundaries or an execution lifecycle, define an
  independent contract and explain the calling principal, required proof and relationship to existing operations.

1. First change the Schema / OpenAPI source (and necessary normative prose).
2. Run `pnpm contracts:generate` to update `packages/contracts/src/types.generated.ts` and
   `packages/contracts/src/api.generated.ts`. When desktop-allowed operations or their validation references are involved,
   also use `node apps/desktop/scripts/generate-operations.mjs` to synchronize `operations.generated.json`,
   `operations.generated.ts` and `validation.generated.json`. Keep the explicit allowlist; new server endpoints are not
   automatically opened to the desktop.
3. Synchronize shared positive and negative samples with Rust and TypeScript validation and compatibility tests.
   Check the generated diff against the source contracts and keep the server route matrix in sync.
4. Update `contracts/openapi/v1/openapi.yaml` or the specification section that references the contract.

### 15.4 Versions and Compatibility Levels

- Changes to identity fields such as assets, engines, protocols and `schema_version` must be auditable; do not silently
  reuse an old version number.
- Breaking API changes preferably go through a new path or explicit version negotiation; silently changing the semantics of
  an old path is prohibited.

| Change Type | Example | Requirements |
| --- | --- | --- |
| Additive | Adding optional content that old consumers already allow, or sending new values only to consumers that explicitly support the extension | Update contracts and samples, state the compatibility strategy, and verify old/new producer and consumer combinations |
| Behavior tightening | Stricter validation, stricter fail-closed behavior | Explain in the specification and assess old clients and old Runtimes |
| Breaking | Removing fields, changing types, changing authentication, changing idempotency semantics | Requires separate approval, uses a versioning strategy or parallel window, explains the migration strategy, and is explicitly flagged in review |

- Requests, responses, IPC and result documents with fixed structures reject unknown fields per the declared contract.
  Named open mappings and business JSON accept open fields per their Schema. When handling validation failures, return
  diagnosable errors; clients must not crash or pretend success.
- Before adding a new optional field, enum value or union branch, verify that deployed strict consumers can accept it. When
  old consumers would reject it, keep the old transport compatible through explicit version or capability negotiation, or
  treat it as a breaking change. Removing an enum value or changing its meaning is a breaking change.
- Samples and compatibility tests must cover unknown fields, unknown enum values, union discriminants and cross-language
  validation consistency. See [Contract and Generation Decision](https://github.com/baofengbaofeng/VeriQ-Knowledge/blob/dev/架构设计与决策记录/README.md#adr-003).

### 15.5 Authentication and Scope

- Every new endpoint must explicitly declare its authentication method and scope. Workspace-scoped endpoints must verify
  identity and current space authorization. Installation-level or explicitly approved public endpoints must state their
  scope, access conditions and exposable information, such as an approved health probe. Do not fabricate a Workspace for
  installation-level operations.
- Maintenance and trigger interfaces stay idempotent and bounded, and responses include a processing count and `hasMore`
  (if applicable).
- Do not add unauthenticated "debug back doors". Temporary probes must not enter release branches.

### 15.6 Errors and Pagination

- Error codes must be stable and documentable. Changes to the error-code set follow the compatibility levels.
- Pagination, search, filtering and the sorting that determines pagination results for all lists and tables must be done by
  the backend. This applies to business lists, draft fields and data rows, import mappings, message tables, recording
  capture previews, recording draft directories and dynamic selectors, and desktop local history; temporary data and small
  data volumes do not constitute an exception for frontend processing.
- Cloud data and Web temporary queries are handled by the server; desktop local data is handled by the Tauri native
  process or a controlled local service. The frontend and renderer only maintain input, query state and the current page
  display; fetching everything and then using local filtering, slicing or a table library's client-side row model instead
  of backend queries is prohibited.
- List pagination requests uniformly use `page` and `size`, meaning the 1-based current page number and the number per
  page, respectively; defaults are `page=1`, `size=25`, with a maximum `size` of `100`. HTTP, IPC and temporary query
  contexts use the same semantics and must declare default values, integer ranges, per-page caps, invalid-parameter and
  beyond-last-page behavior, and must support requesting a specific page directly.
- Queries must first limit the current principal, Workspace or local data ownership, then perform search, filtering, stable
  sorting and pagination. Sorting includes a unique record identifier as the tie-breaker; fetching a page and then
  filtering is prohibited. The returned total matches the current authorization and filter conditions, and counting and
  page fetching in the same call must have a consistent read view; data changes across requests and snapshot semantics must
  be explicit.
- Search-field, whitespace, case, special-character and enum text matching rules must land in contracts and tests. Search
  and filtering are constrained business parameters; accepting arbitrary SQL, column names or expressions is prohibited.
- When the frontend changes search, filtering or page size, it returns to the first page and cancels or isolates the old
  query. Cache keys must include identity, data scope, query conditions, `page` and `size`; late responses must not
  overwrite the current query or restore revoked data permissions.
- Temporary data must have backend-maintained query context, stable record identifiers, versions, invalidation and cleanup
  rules. Paging and querying must not implicitly save or publish drafts; edit conflicts must be handled explicitly. Respect
  the existing data-body storage boundaries and do not upload desktop local data to the cloud or persist it improperly for
  querying.
- Under slow transport, consecutive edits must merge the pending working copy and limit the number retained; do not queue
  closures one by one while holding complete old bodies. Contexts already created before cancellation must be compensated
  and closed; switching identity, data source or workspace must invalidate old contexts, and switching back to the original
  scope must not restore the old identifier.
- The current-page CSV may be generated from authorized records already returned by the backend; exporting all matching
  results must go through an explicit backend export flow and must not use export as an excuse to restore full frontend
  traversal.
- This section is the established target specification, and the migration status of existing implementations must be
  recorded truthfully. `cursor`/`limit` list migration follows the compatibility strategy; new lists and migrated lists
  uniformly use `page`/`size`, and the frontend must not chase cursors page by page to simulate a specific page. Event-stream
  resume positions, execution event sequence numbers and maintenance batches are not list page parameters and continue to
  follow their own contracts.

### 15.7 IPC and Local Protocols

- The Tauri command API is treated as a public contract. New channels must be typed, validate parameters and sender, and
  have negative tests.
- Local protocol changes must not require undocumented simultaneous hot changes on both ends; they should detect version
  mismatches and fail closed.

### 15.8 ADR Requirements

The following changes must add or update an ADR:

- Locked dependency families or critical pinned versions (Rust, Router, Playwright, Tauri, Node, etc.)
- Security mechanisms (signing, credential storage, IPC model)
- Platform stop semantics or process model
- Release pipeline and static resource ingestion method

An ADR should state the context, decision, consequences and alternatives, and its status (selected / superseded etc.) must
be truthful.

### 15.9 Checklist

- [ ] Behavior changes have landed in the specification or an ADR (if needed)
- [ ] Schema / OpenAPI source, generated artifacts (including generated types and desktop-derived Schemas), implementation
  and samples are consistent
- [ ] Reuse opportunities for existing business operations were checked, and protocol adaptation or the basis for a new
  independent operation is recorded
- [ ] The compatibility level was determined and the impact on old clients and old Runtimes explained. Breaking changes were
  separately approved and have a migration strategy
- [ ] Authentication or public conditions and scope are explicit, and Workspace paths enforce current space authorization
- [ ] Product names and terminology follow the conventions
- [ ] No secrets and no progress written into long-term contract documents

## 16. Error Handling and Observability

Improve fault diagnosability and fail-closed consistency, avoiding silent failures and sensitive information leakage.

### 16.1 Fail Closed First

- Authorization failure, contract validation failure, lease/fencing invalidation, uncertain stop proof, signature/trust-root
  failure: must fail closed; "try to continue as much as possible" is prohibited.
- Partial success must be explicitly modeled (retaining independent facts such as business result, cleanup result and
  evidence integrity) and must not leave only a vague success boolean.
- If an exception cannot be safely recovered after being caught, return a classifiable error upward instead of swallowing it
  and returning empty success.

### 16.2 Error Model

- External APIs: stable error codes / machine-readable `code` + safe human-readable description; do not expose stacks, SQL,
  local paths or secrets.
- Internal domains: distinguish retryable transient errors from non-retryable logic errors; blind replay is prohibited when
  business side effects are unknown.
- Cross-language (Rust ↔ TS ↔ contracts) error codes and result enums keep the same source of truth; do not invent
  synonymous but differently coded values on each end.
- HTTP: unknown APIs return a real 404; authentication failure and insufficient permission semantics are separated;
  maintenance interfaces must not pretend "no work to do" for unauthorized calls.

### 16.3 Logging

- Log messages use English; structured fields carry IDs, phases, outcomes, scopes and similar.
- Mandatory correlation fields (as applicable): `workspace_id`, `run_id` / `job_id` / `attempt_id`, `runtime_id`, request
  idempotency keys and similar—do not omit them when the context is already available.
- Never log: passwords, tokens, Cookies, Authorization, connection-string secrets, unredacted privacy data, offline package
  private key material.
- The same failure path must have exactly one clear primary log point, avoiding both duplicate log spam and the opposite
  extreme of no logging at all.
- Levels: `error` means a failure requiring attention; expected negative cases (such as permission denial) may use
  `warning`/`info` but must be searchable.

### 16.4 Metrics and Health

- The control plane provides separate liveness and readiness. `/health/live` reports only that the process is alive and does
  not depend on the database. `/health/ready` checks key dependencies included in readiness conditions and returns `503` /
  `degraded` on database failure without exposing exceptions or connection strings. See
  [Production Static Hosting and Health Check Decision](https://github.com/baofengbaofeng/VeriQ-Knowledge/blob/dev/架构设计与决策记录/README.md#adr-019).
- Queues, lease reaping and maintenance tasks should expose processing volume, `hasMore` and failure counts; do not rely
  solely on manually reading logs to detect a backlog.
- Desktop/Agent diagnostic information may be exported, but must be redacted and must not automatically upload secrets.

### 16.5 User and Operations Visibility

- The UI/report must distinguish: business failure, cleanup failure, loss of contact, cancellation, incomplete evidence,
  unconfirmed stop and similar; they must not all be displayed as "failed".
- `UNSTABLE`, `INCOMPLETE` and `ERROR` keep the contract-defined outcomes. Loss of contact is `ERROR` and retains the
  `WORKER_LOST` reason code. Display must preserve the result, reason and stop facts, and must not merge them into an
  ordinary `FAILED` or treat a reason code as the outcome.

### 16.6 Checklist

- [ ] New failure paths have explicit codes and English logs, and are redacted
- [ ] Uncertain states enter isolation/fail closed rather than fake success
- [ ] Cross-language error/result enums are synchronized with contracts
- [ ] Critical operations paths are observable (counters or health signals)

## 17. Outbound Network and External Integrations

Constrain external calls and integration points initiated by the control plane/Runtime/desktop, preventing SSRF, credential
leakage and uncontrolled retry storms.

### 17.1 Think in Terms of an Outbound Call Inventory

For any new capability that strongly depends on an external system, state:

- Caller (server / runtime / desktop)
- Target type (AI Provider, object storage, system under test, update source, email, etc.)
- Where authentication material is stored
- Timeout, retry, idempotency and fail-closed behavior
- Whether it may reach the user's internal network (SSRF risk)

### 17.2 SSRF and URL Safety

- URLs configured by users or Workspaces (environment addresses, Webhooks, Provider Endpoints, artifact URLs, etc.) must be
  validated for scheme, origin, connection target and redirects according to the approved policy for that call. Link-local
  and cloud metadata targets must not be opened through deployment configuration. Enterprise private networks are allowed
  only within the scope permitted by the specific specification and after explicit approval per target.
- Do not hand an unvalidated user URL directly to a server-side request library to "fetch on their behalf".
- Redirect-following policies must be restricted; redirects must not be used to bypass the allowlist.
- File/artifact download paths are generated and authenticated by the server; arbitrary local paths or unsigned external
  links must not be accepted as internal artifacts.
- Online datasets are read by the control plane through approved HTTPS connections, connecting to the configured numeric
  address, using the approved domain for TLS verification and setting the Host. Enterprise private-network exceptions cover
  only explicitly approved RFC1918 or ULA targets. Redirects and environment proxies are disabled; only an explicit
  `retry_reads` allows one retry after a GET connection failure. For connection scope, credentials and read budget see the
  [HTTP Data Source Contract](https://github.com/baofengbaofeng/VeriQ-Knowledge/blob/dev/对外接口与集成契约/README.md).

### 17.3 AI and Third-Party Providers

- The main path remains usable when no Provider is configured; tests use no real keys by default.
- Outbound calls are constrained by budgets, timeouts and audit records; failures must not bring down the queue.
- Send only authorized, bounded, task-relevant and redacted content. Device tokens, database passwords, business
  credentials and their references, Provider keys and raw evidence must not enter the model context. Provider keys are used
  only at the approved transport authentication boundary.
- The `/ai` review and generation flow previews the redacted context before sending, and the user reviews any freely
  entered material. Conversational Agent ordinary turns send approved session content and redacted projections under the
  current member identity, session ownership and budget. Before saving a plan or triggering a run, the structured proposal
  must be shown, the user must explicitly confirm the currently reviewed proposal, and session ownership, action permission
  and proposal freshness are re-checked. For details see
  [Workspace Authorization](./security-standard.md#3-workspace-authorization).
- Model output must pass canonical Schema and reference validation. Boundary suggestions and failure analysis are for human
  judgment only. Only explicit human acceptance may create or update a CASE draft through the resource service, with
  permissions, revision and references re-checked. Asset publication still follows the existing authorization, Runtime
  verification and receipt flow; automatic application, automatic publication or rewriting assertion truth at execution
  time is prohibited. See [AI Provider Boundary](https://github.com/baofengbaofeng/VeriQ-Knowledge/blob/dev/架构设计与决策记录/README.md#adr-015) and the
  [AI Usage Guide](https://github.com/baofengbaofeng/VeriQ-Knowledge/blob/dev/开发使用与接入指南/README.md).
- Provider SDKs are integrated through adapters; do not scatter bare SDK calls and hardcoded keys in the business layer.

### 17.4 Object Storage and Artifacts

- S3/compatible storage credentials are stored only in server-side secure configuration; use least-privilege bucket
  policies.
- Upload completion is governed by server-side validation and manifests; clients must not claim "upload succeeded" to bypass
  validation.
- A public-read bucket is not the default. Downloads must check current authorization and object ownership; a device
  pulling frozen execution artifacts must also verify a valid Attempt lease, fencing and closure membership. Use the
  corresponding authorization mechanism and applicable short-lived grants per the contract, and do not expose raw storage
  keys or bypass authorized transfer paths. See
  [Artifact Transfer and Authorization](https://github.com/baofengbaofeng/VeriQ-Knowledge/blob/dev/对外接口与集成契约/README.md).

### 17.5 External Scheduling and Webhooks

- The platform has no internal Cron; external scheduling calls authenticated HTTP interfaces.
- Inbound triggers are constrained by the API specification; if an outbound Webhook is implemented, it must have
  signing/keys, timeouts, limited retries and replay protection.
- Retries must be idempotent; stop retrying and alert when side effects are unknown.

### 17.6 Runtime Access to the System Under Test

- The address of the system under test's frontend/backend comes from the environment snapshot and domain constraints;
  execution must not arbitrarily escalate access to undeclared hosts.
- The first-release local Runtime must connect to both the platform and the system under test; after losing contact with the
  platform, it stops claiming and cancels and cleans up according to the lease. Do not disable domain constraints for
  execution convenience. The system-under-test reachability conditions of the old offline path are for historical
  compatibility only.
- Proxy/certificate configuration must be explicit and diagnosable, and must not weaken TLS verification as a default.

### 17.7 Checklist

- [ ] New outbound calls document timeout/retry/idempotency
- [ ] User-controllable URLs are protected against SSRF
- [ ] Keys are not in the repository or frontend; adapter boundaries are clear
- [ ] Failures do not amplify into retry storms

### Attachment previews

- Use the shared attachment preview dialog for downloaded and staged files. Never send files, names,
  links or tokens to an external viewer. Bundle parsers, workers and viewer assets with the application.
  Do not require an installed office suite, daemon, container or additional service.
- Read a stored file using its existing authorized download operation. Recheck native caller, workspace,
  permission, session generation and digest before returning bytes. Keep local selections in memory.
  Only pass bytes and presentation settings to an isolated renderer. Never pass credentials or paths.
- Bound input, decompression and parser time. Render documents read-only, deny external resources, scripts
  supplied by the file and macros. Keep export and download decisions with the business entry point.
  Cancel reads and release workers, ports and object URLs on dismissal.
- Exercise preview success, malformed input, unauthorized reads, keyboard return, language and theme,
  and verify that no request reaches external hosts. Preserve specialized evidence and trace viewers.
