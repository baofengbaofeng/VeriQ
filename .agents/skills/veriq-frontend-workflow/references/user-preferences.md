# Confirmed VeriQ UI Preferences

Source: the UI standards already adopted by this project, plus the 2026-11-29 element catalog acceptance and the
overall optimization request. Update this page when new explicit requirements appear; do not present inferences as
the user's own words.

## Confirmed Direction
- Reuse the localized sign-in tagline in Web and desktop titles. Show `VeriQ · workspace name · tagline`
  in each browser tab with an active workspace. Desktop always uses `VeriQ · tagline`.
- Give every centered dialog 24px of padding on all four sides, including forms. For dialogs without forms,
  set the height first and keep the outer frame at 5:3. Center one rendered line of descriptive text and
  align multiple lines to the start. Forms retain their own sizing and text alignment.
- Use the resizable right-side Sheet for details of every registered device. Keep short device management
  actions and other compact read-only details in centered dialogs.
- Every place that uses a badge style removes the dot before the text; workspace status and other badges follow the
  same requirement.
- Similar features should follow the same operation structure. The user explicitly required element catalog details
  to follow datasets, organized into form, JSON, versions, settings, and references sections.
- The user requested a dialog for resource creation instead of a permanent standalone creation area on the list page.
  Complex resource editing uses a refreshable, shareable details page.
- The user wants improvements derived proactively from confirmed preferences for similar pages and verified as a
  whole, and does not accept relying on manual page-by-page discovery and repeated descriptions of the same issue.
- Use one shared font stack and 12px for interface text. Use font weight and color for hierarchy. Source editor content retains its original monospace typography and size.
- Treat 1280 × 800 CSS pixels as the minimum supported Web viewport. Keep a 1280-pixel desktop page
  horizontally scrollable below that width. Do routine browser checks at supported viewport sizes.
- Continue the TailAdmin/Radix components, line-style tabs, table toolbars, required markers,
  bilingual support, and focus standards; see ui-standards.md for details.
- Expand each filter menu to fit its widest row, with submenu arrows aligned in one trailing column. Reposition a
  wide submenu to keep its text visible. Wrap text only when its full width exceeds the viewport limit.
- Use the standard VQ-C021 Spinner for loading throughout Web and Tauri. Center it on both axes of the region being
  loaded and provide the loading label to assistive technology.
- Place contextual help to the right of the account name in the Web sidebar footer. Truncate the name as space requires.
  Highlight both controls as one row with equal side spacing, and match the account menu to its full width in the
  expanded sidebar. When collapsed, show the avatar above Help, both centered, with the sidebar background on hover.
  Theme and language open the same way as time zone. Place the time-zone search above its
  options. Save the employee's time zone, language, theme and per-table sorting on the server across browsers.
- Place Sort after Filter and All on paged tables. Support multiple conditions, choosing a field and then its direction.
  On complete unpaged tables, sort in the frontend with header arrows. Include stored timestamps, states and
  quantities, exclude text and calculated values, and default to descending creation time where available.
- Use TailAdmin Default Tooltip for pointer and focus hints. Shared tables start at 10 rows and include first and last
  page controls.

- Center the shared TailAdmin Blank-style page loader in the right-side main content area. Reports omit visible
  loading and completion text for automatic reads, including case executions.

## Consistency Guidelines Adopted from the Direction Above
- Use VQ-C010 transparent buttons in Agent messages and align the actions to the right, including in VeriQ System messages.
- Use regular weight (400) for read-only field values such as IDs, gate decisions, and reasons in Agent context cards.
- Lists handle finding and selection, short create/edit forms use controlled dialogs, and complex details are
  partitioned by task; do not pile all auxiliary settings and history into the same long page.
- The same feedback dialog shows both waiting and the final result, and input is preserved on failure. Switching tabs
  preserves drafts, and returning to the list preserves the query position.
- After fixing a shared pattern, check all similar invocations and verify Chinese and English, 1280×800, keyboard,
  empty/failure states, read-only/archived states, and workspace switching.
- Distinguish business differences explicitly: recordings, reports, and AI sessions are organized by their own tasks
  and do not mechanically copy the resource editor.

- Apply the [UI polish workflow](../../veriq-ui-polish/SKILL.md) to authorized system-wide reviews. Preserve
  50px row-number and standalone select-all columns, column-wide badge alignment, and icon-only preview loading.

## Execution and Boundaries
Optimizations already authorized by the user are implemented directly without repeatedly seeking confirmation for
similar cases page by page. Only new business semantics or new material trade-offs are explained collectively.
In the overall optimization on 2026-11-29, datasets serve as a stable reference without changing functionality; this
scope constraint does not permanently forbid later changes to datasets.
This page does not grant permission for future pushes, merges, or releases, which are still handled according to the
instructions of each occasion.
