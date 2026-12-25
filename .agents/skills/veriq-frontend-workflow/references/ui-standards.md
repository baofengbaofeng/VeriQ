# VeriQ Frontend UI Standards

## Font Sizes, Viewports, and Layout

- Compare visible borders of single-line controls in the same row and repeated columns within 1 CSS px.
  Keep label and hint starts aligned with the field and center action icons on the control, even with wrapped help.
  Check column allocation in both narrow and wide containers. Verify add and existing rows and nested dialogs
  with open menus following the [UI polish procedure](../../veriq-ui-polish/SKILL.md).

- Interface text uses the font stack and 12px size from `@veriq/ui/typography.css`. Source code content retains the editor's original monospace typography. Use font weight and color
  to establish hierarchy. Standalone error, coming-soon and maintenance views share the same text size.
  Keep artwork dimensions independent of heading size. Pages and components inherit typography and set their interaction dimensions independently.
- Size switch tracks to the adjacent label's font size (1em). Scale width, thumb, insets and travel together
  using the original proportions. Keep the pointer target, keyboard focus and disabled behavior intact.
- The minimum supported Web viewport is 1280 × 800 CSS pixels. Below 1280 pixels wide, retain the desktop layout and
  scroll the page horizontally. Check wide tables inside supported viewports with long content or constrained table
  containers. Scroll within the table when its columns exceed the container width.
- Arrange the title, page actions, filter area, and table within the existing page shell. Keep table headers and
  column alignment when filtering or changing pages. Indicate hierarchy through breadcrumbs and the current
  navigation state, and clarify the scope of primary actions and row actions. [Component index][components]
- The outer Web page content container is transparent and has zero padding, no border, and no shadow in either
  theme. Nested tables, cards, dialogs, and form controls keep their own component styles.
- Shared views must also be verified at Tauri's existing standalone window sizes, preserving host window size
  rules. [Tauri window]

## Popover (VQ-C084)

- Use the shared 12px text size (`--vq-text-size`) for both the title and body of `TopPopover` in light and dark
  themes. Use weight 600 for the title and 400 for body text, including Markdown previews.
- Verify computed sizes in Chinese and English. The title stays visible while long content scrolls in the body.

## Data Tables

- In repeating record columns, dropdown options, their selected labels and vertical record lists, show only the final 12-character UUID group in monospace. Show the complete identifier in horizontal field/value details, receipts and expanded values. Reveal the original UUID in a shared tooltip on hover or focus. Keep adjacent names, versions and separators. Other ID cells use monospace and retain their original value. Options, searches, exports, copy actions and submissions use full identifiers.
- When email and employee display name share a table, distribute the space left after compact columns in proportion to their model limits (254 to 160). Truncate overflowing text and expose its full value on hover and focus.
- Clicking or tapping outside the topmost dismissible dialog closes that layer through its existing cancel/close path. Moving the pointer, shifting focus, or interacting with its own portalled controls keeps it open. Pending writes that already lock dismissal retain their submission guard. For dialogs with a separate body, group the title and introduction with a 6 px gap and leave 20 px before the body. In a confirmation, the consequence is the body: center it vertically between the heading and the action buttons. Center a single line horizontally and start-align wrapped lines. Log evidence uses the document preview size, up to 900 × 540 px within 75% of each viewport dimension. Preserve line breaks and scroll overflowing log lines inside the body.

- All tables reuse VeriQ's `DataTable`, with Data Table 3 as the default body and footer. This applies to Web and
  Tauri shared views, read-only details, editing or preview tables in dialogs and drawers, and data tables
  actually rendered in messages. Use shared typography and preserve themes and control styles.
  [TailAdmin React example][Data Table 3] · [Shared table][DataTable]
- Device sharing uses the Basic Table 2 member-selection presentation in the shared table shell. Put the select-all
  checkbox before the row numbers and use a shared avatar beside the display name. Select-all applies to the current page.
- Center the heading and values of row-number and explicit sequence columns horizontally. Vertically center all header
  and data cells. Leave missing values blank and show meaningful values such as zero. Long values stay on one line and
  expand their columns. Use the table viewport for horizontal scrolling.
- Toolbars use Basic Table 5's grouping. On the left, place only the page size; on the right, place the
  always-visible standalone search box, filter, see all, sort, and download, in that order. The download icon and text are
  vertically centered within the button. Collect business filters in the filter entry, preserving query semantics and
  permissions. Search-only toolbars keep See all and omit the filter button. In narrow drawers, group the
  page size and search on one row above reset, sort, download and domain actions. Apply download authorization
  and explicit column selection to system logs. In the requirement drawer, keep linked case search, page size
  and the link action on one line. Use an inline clear button in place of All, omit Sort and Download, and
  keep the count and pagination controls together on one line. Existing create and row actions follow their
  own responsibilities and authorization. Place the add-member plus button to the right of the Invitations block
  title.
  [TailAdmin React example][Basic Table 5]
- The rows-per-page trigger is transparent and borderless in both themes. The table surface shows through in the resting, hovered, focused, and expanded states. The open options use the same surface as the table.
- Table-body buttons and icon links show the cell background through their transparent surface in both themes,
  including on hovered rows. Apply a tint only while the pointer is directly over an enabled action. Retain the
  foreground color that communicates the action's intent.
- When a trailing column has several action icons, give each action the same horizontal position in every row.
  Use `RowActionSlot` for icons that may be absent for a row. An empty slot has no visible control or keyboard stop.
- See all clears this table's search and filters and returns to the first page, preserving page size and the
  authorization scope of currently visible data. The filter panel and toolbar preserve existing font sizes and
  light/dark themes. The filter entry supports keyboard opening and operation, and focus returns to the trigger
  button after closing.
- Fit each VQ-C008 filter menu to its widest row and align the submenu arrows in a trailing column. Open a submenu on
  the side that fits, or overlap the parent if neither side has enough room. Keep text on one line until it reaches the
  full viewport limit, then wrap it so all text stays visible.
  The shared menu shows the selected count for every nonempty multiselect category and marks the selected options.
- Use the shared Sort menu for paginated tables. Show ordered field choices with ascending and descending submenus,
  a way to remove each term, and a separate reset to the default. Sort before paging and return to page one.
  On complete unpaged tables, use the shared sortable header buttons with arrow icons and aria-sort.
  Offer stored dates, states and quantities. Exclude text and calculated fields. Default to creation time descending.
  Keep the source order for data without creation timestamps. Preserve row identities during editing.
- Pagination, search, filtering and sorting for paged lists, selectors and temporary previews are performed by a
  trusted backend; the frontend only submits conditions and renders the current page. HTTP, IPC, and temporary
  queries use `page` and `size` uniformly, with API defaults `1` and `25` and a maximum `size` of `100`. The
  shared table initially requests 10 rows. Do not fetch
  everything and query locally.
- Data Table 3's footer shows the backend-returned current record range and actual total match count on the left, and
  first page, previous page, page numbers, next page, and last page on the right. Support specifying a page directly; return to the first
  page after changing page size, search, or filters. In narrow containers, the toolbar and footer may wrap, and the
  table body scrolls horizontally on its own. Pagination uses body font size; page-number button height grows
  naturally from line height and vertical padding. Focus retains the resting appearance.
- Download writes all rows matching the active search and filters in server order to an XLSX workbook. Keep the
  current page in place. Append the download date and time in the selected display time zone to the filename
  (`YYYYMMDD-HHmmss`). Include only explicitly declared, authorized business columns. Exclude actions and hidden
  internal fields. Preserve formula-like text as literal text. Workspace tables enable export according to the current workspace's
  download permission; disable download when authorization is unconfirmed, there are no downloadable rows, or data is
  not ready.
- When a table has no records or filters match nothing, keep the `thead`, column header semantics, toolbar, and
  footer. In one row of `tbody`, use a single cell spanning all visible columns to display the corresponding empty
  state centered. During loading, place the shared Spinner in a cell spanning the table. Show read failures as errors.

## Loading and Progress

- Use VQ-C021 Spinner 1 throughout Web, Tauri, and shared views. Center it on both axes of the affected region,
  including tables, dropdowns, charts, dialogs, previews, and standalone screens. Provide a localized accessible status
  and render just the spinner for generic loading. Use the standard blue fill of the primary button for the arc.
  Honor reduced motion and retain any operation-specific instructions.
- Host the same spinner in the VQ-C020 TailAdmin Blank-style card for first Web page reads. Center the card in the
  main region below the breadcrumb. Keep subsequent filters, pagination, and partial reads within their own regions.

## Operations, States, and Authorization

- Use the shared `DialogDescription` for confirmation and feedback text, including confirmation prompts in
  `FormDialog`. Center a single rendered line and start-align wrapped or explicitly separated lines.
- Set the height of non-form dialogs first and maintain a 5:3 border box within the available viewport.
  Action and confirmation prompts use a 240px target height with 8px row gaps. Keep each dimension within
  one third of the corresponding viewport dimension. Scroll long descriptions between the heading and actions.
- Pending, success and failure feedback share a 252px target height. Keep the frame stable across state
  changes and scroll overflowing messages and details together with the actions visible. Forms keep their
  width presets, intrinsic height and alignment. Drawers have their own layout.
- Submit buttons use blue `primary`; delete entries and delete confirmation buttons use red `danger`. Choose colors
  for other buttons according to their operation purpose.
- In Web and Tauri Agent messages, use VQ-C010 transparent (`ghost`) buttons for message actions, including report
  navigation, background tasks, proposal confirmation, workspace form entry, and message table actions. Align action
  groups to the right and wrap long groups within the message. Keep report navigation as a link in Web. Composer
  submission and dialog actions use their respective component styles.
- Every new Agent session receives a title at creation. Contextual shortcuts use the localized context type and the
  target name or a short reference. A session without context starts with a generated creation-time title and can pick
  up its topic after the first substantive reply. Resuming a notification keeps the existing session and its title.
- Show read-only field values at regular weight (400) in summary and detail views. Apply this to identifiers, gate
  text, and reason lists in Agent context cards. Headings, field labels, and dedicated metric displays retain their hierarchy.
- Use `ConfirmDialog` for pre-execution confirmation. Operations initiated by the user that require waiting show in
  progress in a single shared Dialog, and after the final result arrives, switch to success or failure in the same
  dialog. Acceptance or queuing is displayed as progress. While the dialog is open, the background form, list, and
  toolbar keep their original layout. Keyboard shortcuts follow the same feedback path, and each operation publishes
  its result only once. List loading follows the page's `status`.
- Navigation, opening drawers, and pure view switching are reflected through the corresponding UI state. Distinguish
  loading, no records, no filter matches, failure, and unauthorized access, and preserve states that allow retry or
  continued editing. Record status is shown with localized text, with color aiding recognition.
- Menus, bulk operations, and confirmation entries follow the permission determination of the current workspace,
  resource, and role; express the current scope with observable disabled or read-only states. Restricted entries,
  data reads, and write operations must respect the corresponding server-side authorization. After switching
  workspaces, check the current selection and operable items in sync. [Public contracts]

## Dialog Padding

- Open compact record details and short management forms in shared centered dialogs. Choose the width from the standard
  presets to fit the fields and actions.
- Shared borderless detail tables use 36px rows for single-line values. Field names use semibold and values use regular weight.
- Place one brief, localized sentence immediately below each visible dialog title. Explain the purpose or a dialog-wide instruction. Keep form introductions left-aligned and associate them with the dialog for assistive technology. Reuse the specific consequence in confirmations and the actual outcome in feedback. Field guidance stays with its control.
- Apply 24px padding on all four sides of every centered Web and desktop dialog, including forms, action
  prompts, confirmations, operation feedback and detail views.
- Use the same horizontal padding value; the title, body, form, and bottom action area follow the same left and right
  content boundaries; inner forms must not add an extra one-sided margin or a one-sided patch for alignment.
- Dialogs and drawers with vertical scrolling use `scrollbar-gutter: stable both-edges` or an equivalent symmetric
  layout for the body. During acceptance, compare the actual left and right distances both when content does not
  overflow and when a traditional scrollbar appears; measure the title, form input area, and action area together,
  not just the title or two CSS padding values. Check whether inner forms still have fixed column widths or a
  one-sided empty column, so the outer frame is not symmetric while inputs lean to one side.

## Badges

- All badges use localized text, text color, and background color to distinguish status or role, and do not show a
  dot before the text.
- Remove the dot before the text, including pseudo-elements, standalone elements, dot characters, and the placeholder
  and extra spacing left after removing the dot.
- This requirement covers all badges in Web, Tauri, and shared views.

## Fields, Keyboard, and Localization

- Display hover and keyboard-focus hints with the shared `Tooltip`, using TailAdmin's Default Tooltip treatment.
  After the 300 ms hover delay, anchor the tooltip to the pointer and follow its movement within the trigger. Keep the bubble within the viewport. Keyboard focus shows it immediately at the focused control.
  Use a dark rounded surface, white 12px text and a matching arrow in either theme. Use an accessible name for
  icon-only controls, and reserve native `title` for elements such as iframes where it supplies an accessible name.
  [TailAdmin Default Tooltip](https://react-demo.tailadmin.com/tooltips)

- Form fields are arranged in the order label, control, hint. Show a red `*` to the left of the label text according
  to the business or control's required rule; required fields with default values or preselected options are marked
  the same way. Optional fields and optional filter controls omit the asterisk. Required controls retain required
  semantics, and the asterisk is hidden from the accessible name. Associate a visible label with the control, and
  associate its visible hint below through `aria-describedby`. Required fields retain their hints when they have a
  default or preselected value. Dense layouts may use a `?` help entry below the
  control associated with the field, supporting keyboard focus and expanding full instructions. Both short hints and
  expanded input instruction copy inherit the shared 12px. Placeholders only add input examples. Field validation errors use a
  reserved area or floating layer to avoid form content jumping with feedback. [Field entry][Field]
- Apply hint and required semantics again when the field list or the selected mode changes. Check both directions
  of the READ/WRITE switch, dataset queries, HTTP request bindings, field options and nested schema editors.
  Distinguish a missing field from an explicit null. Preserve help when clearing a validation error.
- Search and filters in list toolbars omit the `?` help entry. The search box uses a short placeholder and an
  accessible name, and the filter's visible label is on the same line as the control. Dropdown values and expanded
  options inherit the font size of the adjacent label or body text. [Member toolbar][member-toolbar]
- Dropdown menu width takes the larger of the trigger control width and the width required by the options, capped at
  the available width in the viewport. Menus with short options stay compact; long options may widen the menu and
  wrap at the width limit. Single-line options are the same height as the collapsed trigger control, with text
  vertically centered. Multi-line options grow with content, and the menu's top and bottom edges and adjacent options
  stay compact. Shared dropdowns use the TailAdmin default background and mark the selected item with a checkmark.
  Use a subtle background color change on mouse hover.
- Web and desktop controls keep their resting border, background, text, and shadow when focus changes. Mouse hover,
  active selections, and validation have their own styles. In the expanded Web sidebar, the account and question-mark help controls
  share one padded row, with equal space to the side edges and space above and below. The row uses the current
  theme's neutral hover color while hovered or open, including when the pointer enters the menu. The menu matches the
  row width. In the collapsed sidebar, center the avatar above Help and retain the sidebar background on hover and
  while the account menu is open.
  Theme, language, and time zone share the same submenu pattern. The time-zone submenu keeps a search field above
  its scrollable options. Store these settings and sorting by table in the authenticated employee's preferences.
  [Web styles][web-styles] · [Desktop styles][desktop-styles]
- Page-level tab navigation uses the Icon Tabs variant (VQ-C048): 16px icons with a 2px selected underline and 32px gaps. When a page's tab panel contains a second tab group, that nested group uses the Default tabs variant (VQ-C038): horizontal rounded options in a tinted track, with the active tab highlighted by its own surface rather than an underline. The Line Variant (VQ-C014) remains in the component preview's tab examples.
- Opening a page leaves focus where the user put it. Dialogs, drawers, and operation feedback anchor keyboard
  navigation on the named container when opened. Tab moves to the first available control. Keep focus on a
  surviving control as feedback updates and retain explicit navigation, validation, and close-time focus handling.
- Provide accessible names for icon buttons, and use the keyboard to complete activation, selection, closing, and
  focus return. Escape in nested floating layers closes the topmost layer first. After closing, focus returns to an
  operable entry still on the page. When the entry has been removed, use an appropriate focus target of the current
  page or list.
- All product copy is provided in Simplified Chinese and English, including menus, help, operation feedback,
  accessible names, display names of enums and states, type and dictionary labels, dropdown options, and error copy.
  Reuse `tx`, `useAppLocale`, and existing i18n dictionaries in Web and shared views. The Tauri renderer follows
  the existing bilingual entry. Clear domain terms, identifiers, and raw user data may be kept according to business
  meaning. Product enum values should be mapped to the current language at the display layer.
  [Web localization] · [Tauri copy]

## Form Selection Controls

- Use the shared `Checkbox` and `Radio` in Web and desktop forms. Their TailAdmin Form Elements appearance has a
  16px mark, distinct checked, unchecked and disabled states in both themes, and an indeterminate checkbox state.
  Keep label activation, exclusive group keyboard navigation and normal form submission behavior.
- Execution plans use a browser multi-select dropdown, an overlap policy single-select dropdown, and a numeric field
  for zero or one case retry. The version selector fills the right column of each resource row, and its label, input,
  and hint share a left edge. The resource selector fills the remaining width. Version popups show the version number
  and identifier on one line. The execution device table shows a select-all checkbox followed by the two name parts
  separated by `·` and the device trust state. It has no search or pagination. The header checkbox reflects partial
  selection and respects the plan's device limit.

## Right-Side Drawer

- Web drawers meet the top, right, and bottom viewport edges in both themes. Align the drawer header divider with
  the actual console top bar in floating and push modes. Choose colors through theme tokens and keep
  dimensions and coverage consistent.
- Use square corners. Every Sheet opens at its minimum width of 425px. A resizable
  drawer drags from the left edge and preserves form input. The header has no width switch.
  Below 1920 CSS pixels the drawer floats. At 1920 and above the drawer reserves space beside the main content
  while the sidebar keeps its width. [Drawer entry][Sheet]

[components]: component-catalog.md
[Field]: ../../../../apps/web/src/components/Field.tsx
[member-toolbar]: ../../../../apps/web/src/features/workspaces/WorkspacePage.tsx
[Data Table 3]: https://react-demo.tailadmin.com/data-tables
[Basic Table 5]: https://react-demo.tailadmin.com/basic-tables
[DataTable]: ../../../../apps/web/src/components/table-view.tsx
[Sheet]: ../../../../apps/web/src/components/Sheet.tsx
[web-styles]: ../../../../apps/web/src/styles/admin.css
[desktop-styles]: ../../../../apps/desktop/src/renderer/style.css
[Web localization]: ../../../../apps/web/src/i18n/locale.ts
[Tauri copy]: ../../../../apps/desktop/src/renderer/app/App.tsx
[Tauri window]: ../../../../apps/desktop/src-tauri/src/main.rs
[Public contracts]: https://github.com/baofengbaofeng/VeriQ-Knowledge/blob/dev/对外接口与集成契约/README.md

## Analytics charts

Reuse `AnalyticsChart` for audit, quality and model call trends. Its 250px plot reserves space during loading,
errors and empty results. Keep the chart name accessible and use the visible header for a summary such as the matching count. Use bright series colors with 1.5px lines. Use the theme’s normal text color for loading and empty labels and omit their final period. A single bucket has a visible marker. Period buttons use a light-gray track with a white
selected button, or the corresponding dark surfaces. A period change applies to every view of the same result set
and returns a linked table to its first page. Check the visible records and matching total with data on both sides
of a time boundary. [TailAdmin Analytics](https://react-demo.tailadmin.com/analytics)
