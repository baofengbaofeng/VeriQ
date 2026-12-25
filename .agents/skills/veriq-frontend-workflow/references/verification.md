# VeriQ Frontend Verification Guide

## Real Entry Points and Fixtures

Look up the page's primary spec in the [Web page inventory](../../../../tests/e2e/WEB-PAGES.md) to locate browser
coverage. Run focused checks for individual changes. Update the E2E specs and run consolidated regression when
requested by the user. Web and desktop GUI tests are discovered independently from `tests/e2e/browser` and `tests/e2e/desktop`.

- Enter the actual page through the corresponding Web route. Resource lists, menus, drawers, and writes can be
  verified from `/resources/datasets` or the changed resource route. Workspace members, invitations, and permissions
  are verified from the actual tabs at `/workspaces`. Admin tables and standalone login are verified from
  `/admin/users` and `/login` respectively. Use real pages, a logged-in role with appropriate authorization, and
  isolated MySQL fixtures.
  [Web routes][routes] · [Playwright business config][business-config] · [Development guide][development]
- When a full business stack cannot or need not be started, standalone component fixtures can verify rendering,
  dragging, field help, nested closing, and focus of production components. Component fixtures only prove the
  component interactions actually tested. Persistence, permissions, business receipts, and real routes are verified
  with the full business suite.
  [Component test config][component-config] · [Component interaction cases][component-interactions]
- When a shared view affects desktop, or the Tauri renderer is changed, walk the affected interactions from a real
  desktop window. `@veriq/web/desktop` exposes shared views, and the Tauri renderer entry uses
  `AppLocaleProvider`, which mounts the shared result dialog. Check the actual window's default and minimum sizes,
  host focus, closing, and shared feedback. When production workflows are involved, prepare fixtures such as the
  matching engine and browser according to the desktop guide.
  [Web shared entry][shared] · [Tauri renderer entry][renderer] · [Window sizes][window] · [Desktop guide][desktop]

## Browser Evidence

- Verify Web in Simplified Chinese and English at 1280 × 800 CSS pixels. In the relevant case, set
  `await page.setViewportSize({ width: 1280, height: 800 })`. Use long copy and long data to read the actual computed
  font sizes, button click dimensions, and scroll ranges of the page and table containers. Verify 12px and the shared
  font stack for titles, menus, tables, fields, hints, dialogs, and buttons. Verify the shared source editor retains its monospace font and original size. Verify below-minimum whole-page scrolling
  independently of feature checks. Exercise table overflow using the table's own container at a supported viewport.
  [Layout case][layout] · [UI standards][standards]
- In forms, verify required marks and that semantics include required controls that already have default values, such
  as a dropdown with a preselected role in the invitation dialog. The red asterisk is to the left of the label text,
  and optional fields and optional filter controls omit the asterisk. Both short hints and long help entries are
  below the corresponding control. Verify that the control's accessible name is the label text, that the short hint
  can be read as a description, and that long help can be opened with the keyboard. Check that the actual computed
  font size of both short hints and expanded input instruction copy is 12px. [Field standards][fields]
- In affected toolbars such as the Members list in Workspace settings, verify that both search and filter omit the
  `?` help entry, and verify the search box's accessible name, placeholder, and the alignment of the filter label
  with its control. Read the actual computed font sizes of the dropdown value, expanded options, and adjacent label
  or body text, and confirm they are consistent. [Field standards][fields]
- Inventory tables in pages, details, dialogs, drawers, and messages one by one, including desktop shared entries.
  In light and dark themes, verify that the Basic Table 5 toolbar has only the page size on the
  left and, in order, always-visible search, filter, see all, and download on the right. Verify that the invitation
  plus button is to the right of the Invitations block title and that the download icon and text are vertically
  centered. Operate the filter panel with the keyboard and check focus after closing. After changing pages with
  search and filters active, click see all and verify that it returns to the first page, that search and filters are
  cleared, and that page size and authorization scope remain in effect.
- Verify the shared 12px size in the Data Table 3 body and footer, the record range on the left of the footer, and
  the page numbers on the right. Compare visible rows and counts when changing page size, search, or page, and for
  cursor tables verify the actual range at the last page and when the total is undetermined. Check column header
  semantics, keyboard access to truncated values, and horizontal scrolling inside the table body.
  [Data table standards][data-tables] · [Table and resource menus][resource-menus] · [Workspace table][workspace-table]
- Download from the second page and read the XLSX cells. Check the filename date and time, authorized columns,
  all matching rows in server order, and the unchanged current page. Check commas, quotes, newlines, leading zeroes
  and formula-like text. Verify empty results, loading, loss of permission and incomplete reads produce no file.
  [Component interaction cases][component-interactions]
- Verify no records and no filter matches separately. In both cases, verify that the header remains visible and
  retains column header semantics, that the empty-state cell in `tbody` spans all currently visible columns, and that
  the hint text is centered within the cell and consistent with the current state. [Table empty state][empty-state]
- At the shared font size and supported browser zoom, compare the actual computed font sizes of
  previous page, page numbers, next page, and body text. Verify that the current page button box grows naturally with
  the text line height and vertical padding, that text is fully displayed, and use Tab and Enter to verify visible
  focus and page changes. [Data table standards][data-tables]
- Measure 24px padding on all four sides, including forms. Check the 5:3 outer ratio and 400 × 240px
  action and confirmation frames on desktop. Clear the sensitive data checkbox, inspect the wrapped warning,
  then cancel. Verify stable 420 × 252px feedback across pending and terminal states. Exercise single lines,
  wrapping, manual line breaks and scrolling with visible actions. Check that forms size independently.
- Verify that submit is blue and delete entries and delete confirmation are red. Verify success, rejection or failure,
  cancellation, and applicable shortcuts for modification actions. Delay business responses and confirm that the same
  shared Dialog switches from in progress to the final result, that acceptance or queuing still shows progress, and
  that the result appears only once. Compare the position and size of background forms, toolbars, and lists before
  and after the dialog, verify that input is preserved on failure, and that list loading announces its state
  independently. [Result cases][operation-results] · [Resource write cases][resource-results]
- Locate controls by role, accessible name, and label. Use Tab, arrow keys, Enter, Space, and Escape to check the
  relevant help, value selection, menu navigation, and topmost floating layer closing, and verify that focus returns
  to the original entry or a reasonable fallback position. For drawers, verify square corners, the 425px width
  on open and reopen, left-edge dragging back to the 425px minimum, the absence of a header width switch, and draft preservation.
  Check viewport coverage and top bar divider
  alignment in both themes and on both sides of the 1920 CSS pixel breakpoint.
  [Drawer width case][drawer] · [Component interaction cases][component-interactions]
- Under light, dark, and system forced colors, verify with keyboard and pointer the background changes for control
  selection, focus, and re-focus while selected. Verify that ordinary inputs and text areas keep the same TailAdmin
  default background before and after focus, with their own border color showing focus. Confirm that control content
  is readable, that extra gray outer borders or shadow outlines are omitted, and that normal-state boundaries and
  validation feedback remain distinguishable. [Focus standards][fields]
- Operate horizontal page tabs with the keyboard and verify the variant per level: a page-level or sole tab group
  uses Icon Tabs (VQ-C048, icons with a 2px selected underline), while a second, nested tab group inside its panel
  uses Default tabs (VQ-C038, rounded options with a selected surface). When selected and focused at the same time,
  the selection cue remains visible, and focus neither changes the resting cue nor adds an extra gray outer border.
  [Workspace tabs and roles][workspace-permissions] · [Focus standards][fields]
- Measure the width of the trigger control and dropdown menu at default and compact viewports. Use short copy to
  verify that the menu fits the trigger control and the width required by the options, and long copy to verify that
  the menu widens with content and is limited to the viewport's available width. Verify that single-line options are
  the same height as the collapsed trigger control with text vertically centered, and that the menu's top and bottom
  edges and option spacing are compact. At the width limit, wrapped options grow naturally in height with text fully
  displayed. [Dropdown standards][fields]
- Use mouse hover and arrow-key focus on dropdown options separately, and verify that hover has a subtle background
  change and keyboard focus has a separate background color. Selected options remain distinguishable on hover or
  focus, and the three states can be distinguished. [Dropdown standards][fields]
- When permissions are involved, verify visible menus, operable items, and real business responses with an
  appropriately authorized role and a restricted role. After switching workspaces, archiving, or losing access,
  verify that old data and old operations do not appear in the current view. For status badges, also confirm contrast
  under the text and theme.
  [Workspace tabs and roles][workspace-permissions] · [Status badges][badges]

## Run Entry Points and Delivery

Run task-related commands from the repository root. Locate with existing cases first, then choose the corresponding
full suite. The following uses the resource menu as an example; component cases are configured separately.
[Web package commands][web-package] · [Testing standard][testing-standard]

```sh
pnpm --filter @veriq/web check
pnpm --filter @veriq/web exec playwright test --config playwright.interactions.config.ts resource-menus.spec.ts
pnpm --filter @veriq/web exec playwright test --config playwright.interactions.config.ts
pnpm --filter @veriq/web test:e2e
```

When desktop is involved, prepare the pinned toolchain, test database, and host environment according to the desktop
guide, then run the applicable desktop commands.
[Desktop package commands][desktop-package] · [Desktop guide][desktop]

```sh
pnpm --filter @veriq/desktop check
pnpm --filter @veriq/desktop build
pnpm desktop:test
```

In delivery, record actual commands, environment, entry points, CSS viewport, language, role, and observed states.
Report pass, fail, and blocked items one by one. When matching browsers, databases, engines, or desktop host fixtures
are missing, state the affected acceptance items. Keep redacted evidence when sensitive data is involved.

[standards]: ui-standards.md
[fields]: ui-standards.md#fields-keyboard-and-localization
[data-tables]: ui-standards.md#data-tables
[development]: ../../../../README.md#quickstart
[desktop]: ../../../../guides/desktop/overview.html
[testing-standard]: ../../../policy/testing-standard.md
[routes]: ../../../../apps/web/src/app/ConsoleApp.tsx
[shared]: ../../../../apps/web/src/desktop.ts
[renderer]: ../../../../apps/desktop/src/renderer/src.tsx
[window]: ../../../../apps/desktop/src-tauri/src/main.rs
[web-package]: ../../../../apps/web/package.json
[desktop-package]: ../../../../apps/desktop/package.json
[business-config]: ../../../../apps/web/playwright.config.ts
[component-config]: ../../../../apps/web/playwright.interactions.config.ts
[component-interactions]: ../../../../tests/e2e/browser/components/interactions.spec.ts
[layout]: ../../../../tests/e2e/browser/components/admin-layout.spec.ts
[resource-menus]: ../../../../tests/e2e/browser/components/resource-menus.spec.ts
[workspace-table]: ../../../../tests/e2e/browser/components/workspace-table-views.spec.ts
[empty-state]: ../../../../tests/e2e/browser/pages/admin-users.spec.ts
[operation-results]: ../../../../tests/e2e/browser/components/operation-feedback.spec.ts
[resource-results]: ../../../../tests/e2e/browser/components/resource-operation-feedback.spec.ts
[drawer]: ../../../../tests/e2e/browser/components/sheet-width.spec.ts
[workspace-permissions]: ../../../../tests/e2e/browser/components/workspace-tabs.spec.ts
[badges]: ../../../../tests/e2e/browser/components/workspace-status-badges.spec.ts
