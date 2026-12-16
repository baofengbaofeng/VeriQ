# Consistency Coverage Record for Non-Dataset UI

Applies to the overall optimization on 2026-11-29; see [user-preferences.md](user-preferences.md) for the preference
basis. Check all similar entry points by task, and do not pass off passing component fixtures as acceptance on
installed native systems.

| Feature scope | Handling in this round | Business boundaries retained |
| --- | --- | --- |
| Fixtures, assertions, environments, flows, cases, suites | Unified list toolbar, create dialog, standalone details with workspace identity, four tabs (form/JSON/versions/settings and references), return with restored query | Original resource contract, permissions, backend pagination, and compilation/publish fencing |
| Element catalog | Reuse the four tabs, navigate only after confirming successful creation, unified feedback for rename/archive | Locating policy, body text, and execution protocol |
| Execution plans | Plan/service account/token by task tabs; create/edit, account, issuance, and one-time delivery dialogs; plan dialog widened by content | Original plan deep links, trigger receipts, direct Agent capability access, token permissions |
| Devices | Device/approval/deployment account sections; approval, shared management and authorization, account creation, and enrollment token dialogs | Trust, owner/member authorization, credential delivery, and one-time secret cleanup |
| Accounts and authentication | Password change dialog with consistent submission wait and final receipt; authentication keeps its original standalone layout | Login/reset/installation and session revocation flows |
| Admin users | New user short form in a unified dialog, input preserved on failure, write disabled when read-only | System administrator permissions and account status |
| Workspaces and invitations | Unified asynchronous feedback for create, rename, archive, and invite; private invitation link delivered after confirmation | Member/Owner roles, private links, and authorization scope |
| Model providers | Configuration dialog; connection, save wait, and result; localized table status and filters | Provider secrets, model budgets, and backend calls |
| AI assistance | Localized purpose/status display, unified feedback for generate/review/cancel, cleanup on exit for long tasks | Distinction between real RUNNING and terminal states; do not treat acceptance as successful generation |
| Test Agent | Unified dialog, required markers, wait, and focus for model settings and session rename; resource details support restricted internal navigation | Employee/workspace identity, capability scope, and message/background task responsibilities |
| Reports | Unified Web evidence download and screenshot decoding feedback | Original report sections, execution terminal states, evidence permissions, and native download paths |
| Notifications | Verify backend filters, empty states, read actions, and details navigation; keep the dedicated inbox layout that already complies | Private visibility, workspace, and report/form targets |
| Example import, invitation acceptance, landing, and error pages | Inventory existing entry points and feedback; keep normal business wizards and dedicated authentication flows | Original import transactions and invitation identity boundaries |
| Desktop workbench and settings | Device binding dialog; native action/diagnostics/retention wait through to result; danger-color cleanup, required markers, and host font size/enums | Local IPC, credentials, real native stop and cleanup |
| Desktop recording, resources, reports, AI, and Agent | Save/publish feedback in the same window, localized required markers and status; verify shared/local partitioning | Dedicated recording and Run task flows; execution acceptance continues to be tracked through real report subscriptions |
| Datasets | Serve as a stable reference and only regress isolation around shared changes | Do not modify dataset functionality, models, or import/body protocol |

## Reusable Entry Points

- Short forms: `apps/web/src/components/FormDialog.tsx`.
- Shared operation receipts: `apps/web/src/components/operation-feedback.tsx` and `ui.tsx`.
- Resource routes: `apps/web/src/features/resources/resource-routes.ts`; the same mapping is used by the main router,
  breadcrumbs, and workspace selection.
- Tabs: existing `SettingsTabList`/`SettingsPanel`; tables: existing `DataTable`.

## Verification and Knowledge Base Synchronization

Verification results are recorded by this delivery as the actually executed commands, browser, language, viewport,
and unexecuted target environments.
The knowledge base document "Model-Assisted Feature Configuration and Usage Guide"
(《模型辅助功能配置与使用指南》) still describes provider configuration as `/ai`, while the actual entry is the AI
providers tab in workspace settings; this needs later synchronization. The knowledge base was not modified in this
round.

### Actual Results for This Round

- `pnpm --filter @veriq/web check`, `build`, `build:desktop`, and `pnpm --filter @veriq/desktop check` passed.
- Web unit tests: 131; full component interactions: 76; new resource Chinese/English matrix: 12.
- Execution/device isolation interactions: 10; admin/assistance isolation interactions: 24, plus 1 supplementary
  test for the original account layout.
- Desktop isolated rendering interactions: 11; local targeted unit tests: 20; source column-width check and skill
  validation passed.
- The real HTTP suite against dedicated MySQL/API/Web passed 25/29 on the first run; two outdated UI assertions were
  synchronized and passed as targeted tests. Eight supplementary tests passed for real compilation/publish across the
  eight form types, JSON recovery, theme/keyboard, detail drafts, and standard Case.
- Two real Runtime CLI enrollments are still limited by the current source environment's OS/architecture self-check;
  Node, browser sandbox, and control-plane network checks all passed. Native admission conditions were not relaxed,
  and no Runtime/server/contract code was changed.
- Browser coverage mainly used 1280×800 in Chinese and English, plus existing narrow-screen, dark-mode, and
  forced-colors cases. Browser rendering fixtures were not equated with acceptance on installed Tauri or native
  Windows/Linux releases; no real paid models or mail services were connected.
