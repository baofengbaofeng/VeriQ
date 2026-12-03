---
name: veriq-frontend-workflow
description: >-
    Use when planning, adjusting, implementing, or optimizing VeriQ's Web console, Electron renderer, or shared UI,
    including the frontend portion of mixed tasks.
    Applies to the design, adjustment, implementation, and optimization of the VeriQ web console, Electron renderer,
    and shared UI.
---

# VeriQ Frontend Workflow

## Reuse Confirmed Preferences

First read [Confirmed UI Preferences](references/user-preferences.md). For coverage of similar features, see the
[UI Consistency Record](references/consistency-coverage.md). When the user has authorized consistency changes, derive
similar pages from confirmed patterns and implement them directly; do not repeat the option selection page by page.
Different code implementations do not constitute a new product trade-off; the next section applies only when results
or business semantics differ materially.

## Ask the User to Choose Among Multiple Options First

When there are two or more materially different feasible options, compare them first, then ask the user directly to
choose one. Retain all feasible options the user raises. If a clear constraint makes an option infeasible, state the
basis. Recommending one option, a smaller change, or a tight schedule does not affect the feasibility of the others.

"Either is acceptable", "whatever works", "just go ahead", and silence do not constitute a choice. The user must
explicitly select one option. Until then, do only read-only research and comparison, and defer file changes or
dispatching implementation tasks. Make option confirmation a prerequisite for other general skills and implementation
workflows. When the current environment is read-only, still compare and ask the user to choose. When write permission
is needed, wait until the option is settled and implementation is authorized.

Use a concise table to explain each approach and its key trade-offs, and give one recommendation with the reason.
End the reply with a direct multiple-choice question. Use record details as an example.

| Option | Approach | Main trade-offs |
| --- | --- | --- |
| A | Show details in a drawer on the current list | Retains list context; detail space varies with drawer width |
| B | Show details on a separate page | Fits more content and direct links; returning requires restoring list state |

We recommend A because this work requires checking records back and forth in the list. Do you choose A (drawer) or
B (separate page)?

## Review the Current State and Prepare a Plan

Read the repository root `AGENTS.md`, `README.md`, the task brief, and the relevant pages, components, styles, and
tests. Use the rule and documentation indexes to find applicable standards, contracts, and platform material. When
dependencies, desktop rendering boundaries, or public behavior are involved, check the relevant ADRs.
[Rule index][rules] · [Documentation index][docs]

- When designing or reviewing UI, read the rules for font size, viewport, layout, interaction, localization, and
  permissions. [UI standards][standards]
- No badge shows a leading dot, and no badge reserves space or extra spacing for the dot; badges such as status and
  role follow the same rule. Use text, text color, and background color to convey status, consistently across Web,
  Electron, and shared views. [UI standards][standards]
- When implementing forms, mark a red asterisk to the left of the label text according to the field's required rule;
  required fields that already have default values are marked the same way. Place 10px input hints below the control.
  [Field standards][fields]
- Search and filters in list toolbars omit the `?` help entry, and the font size of dropdown values and options
  matches adjacent text. [Field standards][fields]
- Dropdown menu width adjusts to the trigger control and option content, and single-line options are the same height
  as the collapsed trigger control. Use a subtle background tint on mouse hover and a separate background color for
  keyboard focus. [Dropdown standards][fields]
- Web, Electron, and shared views all reuse `DataTable`, with the table body and footer following Data Table 3. This
  applies to tables on pages, details, dialogs, editing drawers, and messages, preserving the original font size,
  empty state, and business columns. [Data table standards][tables]
- Organize table toolbars according to Basic Table 5: page size on the left, then always-visible search, filter, see
  all, and download on the right in that order. Other filters are collected in the filter entry; tables without
  business filters omit that button. [Table toolbar standards][tables]
- All dialogs must have equal left and right padding in the content area; the title, body, form, and action area
  follow symmetric horizontal boundaries. Reserve equal space on both sides for the vertical scrollbar so one side is
  not wider than the other; Web, Electron, and shared dialogs are consistent. [Dialog padding][standards]
- Use a blue button to submit and a red button to delete. Operations initiated by the user that require waiting show
  progress and the final result in the same shared Dialog, keeping the background layout stable.
  [Operation standards][operations]
- Web and desktop controls usually indicate focus and selection with background color. When ordinary inputs and text
  areas are focused, keep the TailAdmin default background and indicate focus with their own brand-color border.
  Tabs use the Line Variant, and horizontal tabs mark the current item with a brand-color underline at the bottom.
  Omit extra gray outer borders or shadow outlines. [Focus standards][fields]
- When choosing a component, look it up in the index according to the action the user wants to complete. When an
  existing approach covers it, check the VeriQ source for that entry and this invocation. Only when a new adaptation
  is needed or there is doubt should you open the corresponding TailAdmin React Free pinned-commit source file and
  license. [Component index][components]
- When planning acceptance or preparing a delivery, choose Web, component, or Electron verification according to the
  actual entry points affected. [Verification guide][verification]

Explain to the user the scope of changes, page layout, reusable components and their sources, key interactions, files
to change, and verification approach. Control length according to the actual task. When adjusting an existing plan,
explain only the impact of this change.

- When there is only one reasonable path, or the user has already chosen explicitly and the scope has not changed
  materially, implementation is authorized and may proceed once a brief plan is visible. When a new material
  trade-off emerges, compare options as above and wait for a choice.
- When only a plan, assessment, or design adjustment opinion is requested, deliver it in the conversation and keep the
  repository read-only. Enter implementation only after implementation authorization is obtained.

Implementation follows the division of labor in the root `AGENTS.md`. In delivery, record the actually verified UI,
language, viewport, states, and interactions, and note items that could not be verified due to missing environments or
fixtures.

[rules]: ../../policy/README.md
[docs]: ../../../docs/README.md
[standards]: references/ui-standards.md
[fields]: references/ui-standards.md#fields-keyboard-and-localization
[tables]: references/ui-standards.md#data-tables
[operations]: references/ui-standards.md#operations-states-and-authorization
[components]: references/component-catalog.md
[verification]: references/verification.md
