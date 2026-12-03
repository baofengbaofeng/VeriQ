# VeriQ Frontend UI Standards

## Font Sizes, Viewports, and Layout

- UI text is at most 16px, menus 14px, body text, table headers, and cells 12px, and field input hints 10px. Set
  the size of regular action buttons explicitly and check their actual footprint and click area. If these conflict
  with existing font-size preferences, explain the impact and how it will be handled in the plan. Obtain the user's
  explicit consent before adjusting font-size preferences.
- The minimum supported Web viewport is 1280 × 800 CSS pixels. Preserve the font-size requirements at that size and
  check the impact of existing compact breakpoints on the changed areas. Keep UI and table text on a single line;
  handle long dropdown option copy according to component rules. Set table header and content column widths first;
  if truncation is still needed, provide an entry to access the full value via the keyboard. Wide tables scroll
  horizontally within their own area, and the page as a whole keeps a stable width without horizontal overflow.
- Arrange the title, page actions, filter area, and table within the existing page shell. Keep table headers and
  column alignment when filtering or changing pages. Indicate hierarchy through breadcrumbs and the current
  navigation state, and clarify the scope of primary actions and row actions. [Component index][components]
- Shared views must also be verified at Electron's existing standalone window sizes, preserving host window size
  rules. [Electron window]

## Data Tables

- All tables reuse VeriQ's `DataTable`, and the table body and footer use only Data Table 3. This applies to Web and
  Electron shared views, read-only details, editing or preview tables in dialogs and drawers, and data tables
  actually rendered in messages. Preserve existing font sizes, themes, and control styles.
  [TailAdmin React example][Data Table 3] · [Shared table][DataTable]
- Toolbars use Basic Table 5's grouping. On the left, place only the page size; on the right, place the
  always-visible standalone search box, filter, see all, and download, in that order. The download icon and text are
  vertically centered within the button. Collect business filters in the filter entry, preserving query semantics and
  permissions. Tables without business filters omit the filter button. Existing create and row actions follow their
  own responsibilities and authorization. Place the add-member plus button to the right of the Invitations block
  title.
  [TailAdmin React example][Basic Table 5]
- See all clears this table's search and filters and returns to the first page, preserving page size and the
  authorization scope of currently visible data. The filter panel and toolbar preserve existing font sizes and
  light/dark themes. The filter entry supports keyboard opening and operation, and focus returns to the trigger
  button after closing.
- Pagination, search, filtering, and sorting for all lists, selectors, and temporary previews are performed by a
  trusted backend; the frontend only submits conditions and renders the current page. HTTP, IPC, and temporary
  queries use `page` and `size` uniformly, with defaults `1` and `25` and a maximum `size` of `100`. Do not fetch
  everything and query locally.
- Data Table 3's footer shows the backend-returned current record range and actual total match count on the left, and
  previous page, page numbers, and next page on the right. Support specifying a page directly; return to the first
  page after changing page size, search, or filters. In narrow containers, the toolbar and footer may wrap, and the
  table body scrolls horizontally on its own. Pagination uses body font size; page-number button height grows
  naturally from line height and vertical padding, and supports keyboard value selection, page changes, and visible
  focus.
- Download writes the currently visible and authorized business columns of the current page to CSV, with the caller
  explicitly declaring exported fields. Filtering, pagination, and read permissions follow the scope currently shown
  on screen. Exclude the action column and hidden internal fields, and correctly escape delimiters, quotes, newlines,
  and text that might be treated as formulas. Workspace tables enable export according to the current workspace's
  download permission; disable download when authorization is unconfirmed, there are no downloadable rows, or data is
  not ready.
- When a table has no records or filters match nothing, keep the `thead`, column header semantics, toolbar, and
  footer. In one row of `tbody`, use a single cell spanning all visible columns to display the corresponding empty
  state centered. Loading and read failures follow the prompt of the page they are on.

## Operations, States, and Authorization

- Submit buttons use blue `primary`; delete entries and delete confirmation buttons use red `danger`. Choose colors
  for other buttons according to their operation purpose.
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

- All dialogs (form, confirmation, operation feedback, and detail dialogs) must have equal left and right padding in
  the content area, consistent across Web, Electron, and shared components.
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
- This requirement covers all badges in Web, Electron, and shared views.

## Fields, Keyboard, and Localization

- Form fields are arranged in the order label, control, hint. Show a red `*` to the left of the label text according
  to the business or control's required rule; required fields with default values or preselected options are marked
  the same way. Optional fields and optional filter controls omit the asterisk. Required controls retain required
  semantics, and the asterisk is hidden from the accessible name. Associate a visible label with the control, and
  associate its visible hint below through `aria-describedby`. Dense layouts may use a `?` help entry below the
  control associated with the field, supporting keyboard focus and expanding full instructions. Both short hints and
  expanded input instruction copy use 10px. Placeholders only add input examples. Field validation errors use a
  reserved area or floating layer to avoid form content jumping with feedback. [Field entry][Field]
- Search and filters in list toolbars omit the `?` help entry. The search box uses a short placeholder and an
  accessible name, and the filter's visible label is on the same line as the control. Dropdown values and expanded
  options inherit the font size of the adjacent label or body text. [Member toolbar][member-toolbar]
- Dropdown menu width takes the larger of the trigger control width and the width required by the options, capped at
  the available width in the viewport. Menus with short options stay compact; long options may widen the menu and
  wrap at the width limit. Single-line options are the same height as the collapsed trigger control, with text
  vertically centered. Multi-line options grow with content, and the menu's top and bottom edges and adjacent options
  stay compact. Shared dropdowns use the TailAdmin default background and mark the selected item with a checkmark.
  Use a subtle background color change on mouse hover and a distinguishable separate background color when arrow
  keys move focus.
- Web and desktop controls usually present focus and selection through background color changes, and a selected
  control's background can still indicate focus entering. When ordinary inputs and text areas are focused, keep the
  TailAdmin default background and indicate focus through their own brand-color border. Omit extra gray outer borders
  or shadow outlines. Visible keyboard focus must be preserved in light and dark themes and in system forced colors;
  forced colors use system colors. Preserve borders used to identify control boundaries and express validation state.
  [Web styles][web-styles] · [Desktop styles][desktop-styles]
- Tabs use the Line Variant. Horizontal tabs mark the current item with a brand-color underline at the bottom and use
  a background color change to indicate keyboard focus. The current tab keeps its underline when focused, and the tab
  returns to its normal background after focus leaves. Omit extra gray outer borders or shadow outlines.
- Provide accessible names for icon buttons, and use the keyboard to complete activation, selection, closing, and
  focus return. Escape in nested floating layers closes the topmost layer first. After closing, focus returns to an
  operable entry still on the page. When the entry has been removed, use an appropriate focus target of the current
  page or list.
- All product copy is provided in Simplified Chinese and English, including menus, help, operation feedback,
  accessible names, display names of enums and states, type and dictionary labels, dropdown options, and error copy.
  Reuse `tx`, `useAppLocale`, and existing i18n dictionaries in Web and shared views. The Electron renderer follows
  the existing bilingual entry. Clear domain terms, identifiers, and raw user data may be kept according to business
  meaning. Product enum values should be mapped to the current language at the display layer.
  [Web localization] · [Electron copy]

## Right-Side Drawer

- The right-side drawer uses square corners, has an initial width of one third of the current viewport, and can be
  dragged from the left edge. The top button toggles between full width and one-third width, preserving edited
  content. `Sheet` requires explicitly passing `size="third"` and `resizable`; returning to one third via the top
  button clears the dragged width. Existing invocations may use other initial sizes; check the scenarios involved in
  this change. [Drawer entry][Sheet]

[components]: component-catalog.md
[Field]: ../../../../web/src/components/Field.tsx
[member-toolbar]: ../../../../web/src/features/workspaces/WorkspacePage.tsx
[Data Table 3]: https://react-demo.tailadmin.com/data-tables
[Basic Table 5]: https://react-demo.tailadmin.com/basic-tables
[DataTable]: ../../../../web/src/components/table-view.tsx
[Sheet]: ../../../../web/src/components/Sheet.tsx
[web-styles]: ../../../../web/src/styles/admin.css
[desktop-styles]: ../../../../desktop/src/renderer/style.css
[Web localization]: ../../../../web/src/i18n/locale.ts
[Electron copy]: ../../../../desktop/src/renderer/app/App.tsx
[Electron window]: ../../../../desktop/src/main/index.ts
[Public contracts]: ../../../../docs/公共契约.md
