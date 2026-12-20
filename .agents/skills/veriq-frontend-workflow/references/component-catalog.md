# VeriQ Frontend Component Index

Find components by the action the user wants to complete. "Reuse" in an entry means a VeriQ entry that can be used
directly; "compose" means a local page pattern that can be borrowed. Entries marked "upstream candidate" provide
adaptation references. When an existing approach covers it, read that entry's local implementation and this
invocation. For a new adaptation, or when a specific interaction needs confirmation, check only the corresponding
upstream source file and license.

Upstream links are pinned to commit `486ed748b21e032a4432effeca4ef3684fa223d3` of TailAdmin React Free v2.5.1.
The current TailAdmin React documentation uses React 19, Tailwind CSS 4, and Base UI and can be used to understand
component concepts. Verify free-version components against the source at the pinned commit. VeriQ uses React 18,
Tailwind CSS 3, and pinned Radix and CVA, adapted to the local API, styles, localization, and accessible semantics.
When adopting upstream source, record the commit and files and retain the original copyright and MIT license text.
Dependency changes follow the repository's approval and ADR rules.
[Official React documentation][official] · [Upstream package list][upstream-package] · [MIT text][MIT]
· [Third-party notices][notices] · [ADR 0024][ADR]

## Lists, Filtering, and Record Operations

- **Select a filter value or form value.** Upstream `Select`, `SelectItem`. Reuse the Web `Select` and `SelectItem`;
  display the current value and localize options. The resource list's status filter supports "All" and a single
  status, and the workspace invitation form uses it to select a role. Workspace member roles can be multi-select;
  see the Radix menu checkbox items in `RoleFilter` on the same page.
  [Upstream Select][u-select] · [Web Select][select] · [Resource list][resources]
  · [Workspace members and invitations][workspace]
- **Choose one command from the same entry.** Upstream `DropdownMenu`, `DropdownMenuItem`. Compose the Radix
  Dropdown Menu in Web; see the "More options" menu in the test Agent session and the account menu. Use accessible
  names to indicate the trigger button and target, and offer commands according to the current record and
  permissions. After a command executes, follow the confirmation and result entry described below.
  [Upstream DropdownMenu][u-dropdown] · [Session row menu][Agent] · [Account menu][layout]
- **Edit a group of settings near an anchor.** Upstream `Popover`, `PopoverContent` are upstream candidates, used for
  local forms or panels containing multiple focusable controls. See the existing workspace `RoleFilter` for checkbox
  filtering that can be completed inside a command menu; when adding a floating layer containing an input or a
  complete form, adapt according to its focus semantics. Use `Tooltip` for short help.
  [Upstream Popover][u-popover] · [Workspace filter][workspace] · [Web Tooltip][tooltip]
- **Search-only lists and detail tables.** VQ-C008 adds `TableResetButton` for paged tables with a search label
  and no custom `beforeDownload` controls. A custom filter group owns its own reset. Show exactly one reset
  action per toolbar. Clear the current table’s search and filters, return to page one and keep the page size.
  Declare authorized export columns explicitly for paged detail lists. In narrow drawers place actions below
  page size and search.
- **Display identifiers in lists.** In repeating record columns, dropdown options, their selected labels and vertical record lists, show only the final 12-character UUID group in monospace. Show the complete identifier in horizontal field/value details, receipts and expanded values. Reveal the original UUID in a shared tooltip on hover or focus. Keep adjacent names, versions and separators. Other ID cells use monospace and retain their original value. Options, searches, exports, copy actions and submissions use full identifiers. Reuse `UuidText` from `@veriq/ui`.
- When email and employee display name share a table, distribute the space left after compact columns in proportion to their model limits (254 to 160). Truncate overflowing text and expose its full value on hover and focus.
- Clicking or tapping outside the topmost dismissible dialog closes that layer through its existing cancel/close path. Moving the pointer, shifting focus, or interacting with its own portalled controls keeps it open. Pending writes that already lock dismissal retain their submission guard. For dialogs with a separate body, group the title and introduction with a 6 px gap and leave 20 px before the body. In a confirmation, the consequence is the body: center it vertically between the heading and the action buttons. Center a single line horizontally and start-align wrapped lines. Log evidence uses the document preview size, up to 900 × 640 px within 75% of each viewport dimension. Preserve line breaks and scroll overflowing log lines inside the body.
- **Display system tables.** Web, Tauri, and shared views all reuse `DataTable`, adopting Data Table 3's table
  body, record range, pagination, and XLSX download of all matching rows. Organize toolbars into groups according to Basic Table 5
  for search, filtering, and operations. Unpaginated simple tables reuse the `DataTable` frame and themed surface.
  Use semantic `table` to preserve business columns and row operations. Center
  sequence headings and values, vertically center cells, leave missing values blank, and let long text widen its column. Views
  with complete data reuse `useTableView` for filtering and pagination; server-side cursor views fetch the
  corresponding page and authorized records according to the actual cursor.
  [Data table standards][data-tables] · [Shared table][table-view] · [Resource list][resources]
  · [Workspace table][workspace]
- **Mark status or permission roles.** Upstream `Badge` provides a visual reference. Following the existing patterns
  for member accounts, invitations, and AI providers, use localized text with `data-tone` to convey status. Member
  roles are conveyed with their localized role text, and operation eligibility is determined from workspace
  authorization. For resource lifecycle, see the list's `data-status`. Color aids recognition, while the badge carries
  the information display.
  [Upstream Badge][u-badge] · [Badge styles][admin-styles] · [Members and invitations][workspace]
  · [Provider enabled status][providers] · [Resource status][resources]

## Analytics charts

- Use the shared Web `AnalyticsChart` for audit activity, model usage and quality trends. The page supplies
  authorized series, bucket granularity, applied period and its query action. The chart provides the five-button
  period selector, summary-only header, 250px gradient area plot, explicit empty state and single-point markers.
  [Component source](../../../../apps/web/src/components/AnalyticsChart.tsx) · [TailAdmin Analytics](https://react-demo.tailadmin.com/analytics)
  · Component preview `/component-preview#VQ-C019`.

## Confirmation, Feedback, and Editing

- **Introduce each dialog.** Supply a localized description to `FormDialog` or `DialogHeading`. Show it directly below the title, before fields, tabs or preview content. Confirmation consequences and operation feedback serve as their own descriptions.
- **Perform confirmation and operation feedback.** Upstream `Dialog` is an appearance and structure reference. Use
  the Web-localized `ConfirmDialog` for pre-execution confirmation. Controlled confirmations use the same
  `DialogSurface` confirmation variant, directly or through `FormDialog`. Its minimum size is 400 × 185 px
  with width and height each capped at one third of the corresponding viewport dimension. The cap takes precedence
  in small windows. Use four ninths of ordinary dialog padding on each side (about 10.67px on desktop). Center a single displayed line
  and left-align descriptions that wrap. For VQ-C002 and VQ-C004 use independent dimension limits with
  a scrollable consequence and visible actions. For VQ-C001, VQ-C039 and VQ-C040 prefer 412px width and
  equal indicator space across states. Fit height to the content and scroll only overflowing copy. Treat 5:3
  as a visual reference. Do not stretch a prompt to fit its width. VQ-C003 retains the form sizing rules.
  In-progress and final
  results are presented by the shared `OperationFeedbackProvider` in the same Dialog, receiving real business status
  through `useOperationFeedback`. [Operation standards][standards]
  [Upstream Dialog][u-dialog] · [Web confirmation wrapper][locale-ui] · [Shared confirmation][shared-ui]
  · [Resource archiving][resources] · [Provider deletion][providers] · [Shared results][feedback]
- **Show loading, empty, or read failure.** Upstream `Alert` is suitable for page alerts that need to remain visible,
  and `Skeleton` is a visual placeholder candidate. Follow the resource page's loading `status`, empty table, and
  retryable error area. For known progress values, upstream `Progress` (`progress-bar.tsx`, upstream candidate)
  applies; you can first check the existing resource validation queuing and status text.
  [Upstream Alert][u-alert] · [Upstream Skeleton][u-skeleton] · [Upstream Progress][u-progress-bar]
  · [Resource page][resources]
- **Preserve list context and edit complex content.** Upstream `Sheet`, `SheetContent` provide a drawer structure
  reference. Reuse VeriQ's `Sheet` based on Radix Dialog; see resource editing or dataset duplication. Square corners,
  width presets and left-edge dragging follow VeriQ's shared layout and explicit parameters.
  [Upstream Sheet][u-sheet] · [Web Sheet][sheet] · [Resource drawer][resources] · [UI standards][standards]
- **Input, validation, and help.** Upstream `Field`, `Input`, `Textarea`, and `Tooltip`. Reuse Web `Input` and
  `Textarea` for single-line and multi-line input respectively, and use `Field` to associate descriptions and
  validation. VQ-C200 also covers dynamically revealed fields, nested JSON values and checkboxes. Update the
  visible required marker and the control semantics together when the mode changes. Resource names and key names show ordinary descriptions and long help. For multi-line JSON input, see
  the shared `SourceEditor` for execution plan variables.
  [Upstream Field][u-field] · [Upstream Input][u-input] · [Upstream Textarea][u-textarea]
  · [Upstream Tooltip][u-tooltip] · [Web Field][field] · [Web Input / Textarea][input] · [Web Tooltip][tooltip]
  · [Resource form][resources] · [Execution plan variables][execution-plans]
- **Present submit, edit, and cancel buttons.** Upstream `Button` provides a visual reference. Web's `Button` uses
  blue `primary` for submit and red `danger` for delete. For shared controls used directly on desktop, check
  `@veriq/ui`. Resource list creation and dataset duplication show different action tones. The button group's
  `ButtonGroup` is an upstream candidate, suitable for semantically related and adjacent operations.
  [Upstream Button][u-button] · [Upstream ButtonGroup][u-button-group] · [Web Button][button]
  · [Shared UI][shared-ui] · [Resource actions][resources]
- **Set a standalone item or a group of mutually exclusive items.** Upstream `Checkbox`, `RadioGroup`, and `Switch`
  correspond to standalone checkboxes, a group of mutually exclusive values, and an instant toggle. Use
  `Checkbox` and `Radio` from `@veriq/ui` for Web and desktop forms. Reuse their label and keyboard behavior
  for independent and mutually exclusive choices. The workspace menu uses a Radix radio group for menu selection.
  Use VQ-C035 (`ToggleSwitch`) for a standalone switch. Its 2.2em × 1em track is 26.4 × 12px at the standard
  font size. Use a 1.2em × 0.8em thumb with 0.1em insets. Keep the 44 × 20px pointer target centered on the track.
  The assistant examples retain their own track ratios at the same 1em height.
  [Upstream Checkbox][u-checkbox] · [Upstream RadioGroup][u-radio-group] · [Upstream Switch][u-switch]
  · [Provider form][providers] · [Workspace menu][workspace-menu]

## Page Skeleton and Navigation

- **Show initial page loading.** Use VQ-C020. The shared Web card follows TailAdmin Blank with a themed border and
  rounded corners, centered in the available content area below the breadcrumb. Report pages use the quiet variant.
  Subsequent pagination and filtering use the table’s inline state.
  [Component source](../../../../apps/web/src/components/PageLoading.tsx) · [TailAdmin Blank](https://react-demo.tailadmin.com/blank)
  · Component preview `/component-preview#VQ-C020`.
- **Show an operation in progress.** Use VQ-C021. Center the TailAdmin Spinner 1 indicator on both axes in its
  waiting region. Keep the accessible status name and any operation-specific instructions. Respect reduced motion.
  [Component source](../../../../apps/web/src/components/Spinner.tsx) · [TailAdmin Spinners](https://react-demo.tailadmin.com/spinners)
  · Component preview `/component-preview#VQ-C021`.
- **Locate pages within the console.** Upstream `AppLayout`, header, `Sidebar`, and `PageBreadcrumb` provide visual
  and structural references. Compose VeriQ's `AppShell`, `PageBreadcrumb`, and existing sidebar groups; see the
  account and resource routes. Standalone login uses its own `AuthLayout`.
  [Upstream AppLayout][u-layout] · [Upstream header][u-header] · [Upstream Sidebar][u-sidebar]
  · [Upstream PageBreadcrumb][u-breadcrumb] · [Web shell][layout] · [Web routes][routes]
  · [Standalone login][auth-layout]
- **Organize different content or groups on the same page.** Upstream `Tabs`, `Card`, `ComponentCard` are structural
  and visual references. Workspace settings reuse `SettingsTabList` and `SettingsPanel` to switch between members,
  invitations, and other areas; for page-level titles and actions, see `Panel` and the system user directory; for
  the profile area, see the account page.
  [Upstream Tabs][u-tabs] · [Upstream Card][u-card] · [Upstream ComponentCard][u-component-card]
  · [Workspace tabs][tabs] · [Panel][ui] · [User directory][users] · [Account profile][account]
- **Show identity or expand local details.** Upstream `Avatar` corresponds to Web's name avatar; see the account page
  and header. Upstream `Accordion` provides a design reference for a group of collapsible items; the report page's
  native `details` is suitable for independently expanding step details.
  [Upstream Avatar][u-avatar] · [Upstream Accordion][u-accordion] · [Web Avatar][avatar]
  · [Account profile][account] · [Report details][reports]
- **View events arranged by date.** Upstream candidate. TailAdmin's `CalendarPage` assembles `Calendar` in the main
  content area, suitable as a layout reference for date grids and event scheduling. If this interaction is adopted in
  the future, adapt it according to local dependency and authorization rules.
  [Upstream CalendarPage][u-calendar]

[official]: https://tailadmin.com/docs/components/react
[notices]: ../../../../THIRD_PARTY_NOTICES.md#tailadmin-react-free-interface-source
[ADR]: https://github.com/baofengbaofeng/VeriQ-Knowledge/blob/dev/架构设计与决策记录/README.md#adr-024
[standards]: ui-standards.md
[data-tables]: ui-standards.md#data-tables
[select]: ../../../../apps/web/src/components/Select.tsx
[tooltip]: ../../../../apps/web/src/components/Tooltip.tsx
[sheet]: ../../../../apps/web/src/components/Sheet.tsx
[field]: ../../../../apps/web/src/components/Field.tsx
[input]: ../../../../apps/web/src/components/Input.tsx
[button]: ../../../../apps/web/src/components/Button.tsx
[avatar]: ../../../../apps/web/src/components/Avatar.tsx
[table-view]: ../../../../apps/web/src/components/table-view.tsx
[locale-ui]: ../../../../apps/web/src/i18n/locale-ui.tsx
[shared-ui]: ../../../../packages/ui/src/index.tsx
[ui]: ../../../../apps/web/src/components/ui.tsx
[feedback]: ../../../../apps/web/src/components/operation-feedback.tsx
[layout]: ../../../../apps/web/src/app/layout.tsx
[auth-layout]: ../../../../apps/web/src/app/auth-layout.tsx
[routes]: ../../../../apps/web/src/app/ConsoleApp.tsx
[account]: ../../../../apps/web/src/features/accounts/account.tsx
[users]: ../../../../apps/web/src/features/accounts/users.tsx
[Agent]: ../../../../apps/web/src/features/agent/AgentWorkspaceView.tsx
[resources]: ../../../../apps/web/src/features/resources/ResourcePage.tsx
[execution-plans]: ../../../../apps/web/src/features/runs/ExecutionPlansPage.tsx
[admin-styles]: ../../../../apps/web/src/styles/admin.css
[workspace]: ../../../../apps/web/src/features/workspaces/WorkspacePage.tsx
[workspace-menu]: ../../../../apps/web/src/features/workspaces/WorkspaceControls.tsx
[tabs]: ../../../../apps/web/src/features/workspaces/SettingsTabs.tsx
[providers]: ../../../../apps/web/src/features/ai/ProviderControls.tsx
[reports]: ../../../../apps/web/src/features/reports/ReportPage.tsx
[upstream-package]:
    https://github.com/TailAdmin/free-react-tailwind-admin-dashboard/blob/486ed748b21e032a4432effeca4ef3684fa223d3/package.json
[MIT]:
    https://github.com/TailAdmin/free-react-tailwind-admin-dashboard/blob/486ed748b21e032a4432effeca4ef3684fa223d3/LICENSE.md
[u-layout]:
    https://github.com/TailAdmin/free-react-tailwind-admin-dashboard/blob/486ed748b21e032a4432effeca4ef3684fa223d3/src/components/layout/app-layout/index.tsx
[u-header]:
    https://github.com/TailAdmin/free-react-tailwind-admin-dashboard/blob/486ed748b21e032a4432effeca4ef3684fa223d3/src/components/layout/app-layout/header/index.tsx
[u-breadcrumb]:
    https://github.com/TailAdmin/free-react-tailwind-admin-dashboard/blob/486ed748b21e032a4432effeca4ef3684fa223d3/src/components/shared/page-breadcrumb.tsx
[u-component-card]:
    https://github.com/TailAdmin/free-react-tailwind-admin-dashboard/blob/486ed748b21e032a4432effeca4ef3684fa223d3/src/components/shared/component-card.tsx
[u-calendar]:
    https://github.com/TailAdmin/free-react-tailwind-admin-dashboard/blob/486ed748b21e032a4432effeca4ef3684fa223d3/src/pages/main/calendar/index.tsx
[u-select]:
    https://github.com/TailAdmin/free-react-tailwind-admin-dashboard/blob/486ed748b21e032a4432effeca4ef3684fa223d3/src/components/ui/select.tsx
[u-dropdown]:
    https://github.com/TailAdmin/free-react-tailwind-admin-dashboard/blob/486ed748b21e032a4432effeca4ef3684fa223d3/src/components/ui/dropdown.tsx
[u-popover]:
    https://github.com/TailAdmin/free-react-tailwind-admin-dashboard/blob/486ed748b21e032a4432effeca4ef3684fa223d3/src/components/ui/popover.tsx
[u-badge]:
    https://github.com/TailAdmin/free-react-tailwind-admin-dashboard/blob/486ed748b21e032a4432effeca4ef3684fa223d3/src/components/ui/badge.tsx
[u-dialog]:
    https://github.com/TailAdmin/free-react-tailwind-admin-dashboard/blob/486ed748b21e032a4432effeca4ef3684fa223d3/src/components/ui/dialog.tsx
[u-alert]:
    https://github.com/TailAdmin/free-react-tailwind-admin-dashboard/blob/486ed748b21e032a4432effeca4ef3684fa223d3/src/components/ui/alert.tsx
[u-skeleton]:
    https://github.com/TailAdmin/free-react-tailwind-admin-dashboard/blob/486ed748b21e032a4432effeca4ef3684fa223d3/src/components/ui/skeleton.tsx
[u-progress-bar]:
    https://github.com/TailAdmin/free-react-tailwind-admin-dashboard/blob/486ed748b21e032a4432effeca4ef3684fa223d3/src/components/ui/progress-bar.tsx
[u-sheet]:
    https://github.com/TailAdmin/free-react-tailwind-admin-dashboard/blob/486ed748b21e032a4432effeca4ef3684fa223d3/src/components/ui/sheet.tsx
[u-field]:
    https://github.com/TailAdmin/free-react-tailwind-admin-dashboard/blob/486ed748b21e032a4432effeca4ef3684fa223d3/src/components/ui/field.tsx
[u-input]:
    https://github.com/TailAdmin/free-react-tailwind-admin-dashboard/blob/486ed748b21e032a4432effeca4ef3684fa223d3/src/components/ui/input.tsx
[u-textarea]:
    https://github.com/TailAdmin/free-react-tailwind-admin-dashboard/blob/486ed748b21e032a4432effeca4ef3684fa223d3/src/components/ui/textarea.tsx
[u-tooltip]:
    https://github.com/TailAdmin/free-react-tailwind-admin-dashboard/blob/486ed748b21e032a4432effeca4ef3684fa223d3/src/components/ui/tooltip.tsx
[u-button]:
    https://github.com/TailAdmin/free-react-tailwind-admin-dashboard/blob/486ed748b21e032a4432effeca4ef3684fa223d3/src/components/ui/button.tsx
[u-button-group]:
    https://github.com/TailAdmin/free-react-tailwind-admin-dashboard/blob/486ed748b21e032a4432effeca4ef3684fa223d3/src/components/ui/button-group.tsx
[u-checkbox]:
    https://github.com/TailAdmin/free-react-tailwind-admin-dashboard/blob/486ed748b21e032a4432effeca4ef3684fa223d3/src/components/ui/checkbox.tsx
[u-radio-group]:
    https://github.com/TailAdmin/free-react-tailwind-admin-dashboard/blob/486ed748b21e032a4432effeca4ef3684fa223d3/src/components/ui/radio-group.tsx
[u-switch]:
    https://github.com/TailAdmin/free-react-tailwind-admin-dashboard/blob/486ed748b21e032a4432effeca4ef3684fa223d3/src/components/ui/switch.tsx
[u-sidebar]:
    https://github.com/TailAdmin/free-react-tailwind-admin-dashboard/blob/486ed748b21e032a4432effeca4ef3684fa223d3/src/components/ui/sidebar.tsx
[u-tabs]:
    https://github.com/TailAdmin/free-react-tailwind-admin-dashboard/blob/486ed748b21e032a4432effeca4ef3684fa223d3/src/components/ui/tabs.tsx
[u-card]:
    https://github.com/TailAdmin/free-react-tailwind-admin-dashboard/blob/486ed748b21e032a4432effeca4ef3684fa223d3/src/components/ui/card.tsx
[u-avatar]:
    https://github.com/TailAdmin/free-react-tailwind-admin-dashboard/blob/486ed748b21e032a4432effeca4ef3684fa223d3/src/components/ui/avatar.tsx
[u-accordion]:
    https://github.com/TailAdmin/free-react-tailwind-admin-dashboard/blob/486ed748b21e032a4432effeca4ef3684fa223d3/src/components/ui/accordion.tsx
