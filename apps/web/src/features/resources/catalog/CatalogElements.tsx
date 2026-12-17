/**
 * The element catalog and datasets reuse table browsing, submitting stable row IDs and searchable locator
 * projections to the query API to obtain the current page.
 * A short form maintains a separate copy and writes it back to the draft on apply; cancel, query, and paging never
 * save or publish the resource.
 */
import { RowActions, TableActionCell, TableActionHeader } from "../../../components/TableActions";
import { DialogActions } from "@veriq/ui";
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { FormProvider, useFieldArray, useForm, useFormContext, type Control, type FieldValues } from "react-hook-form";
import { validateSchema, type CatalogElementV1 } from "@veriq/contracts";
import { IconButton, Button } from "../../../components/Button";
import { FormDialog } from "../../../components/FormDialog";
import icons from "../../../styles/admin-icons.svg?no-inline";
import { tx, useAppLocale } from "../../../i18n/locale";
import { TableViewport, Table, TableStateCell, DataTable, TableBody } from "../../../components/table-view";
import { TableFilters } from "../../../components/TableFilters";
import { TemporaryTableStatus, useTemporaryTable } from "../../temporary-tables/temporary-table";
import { ResourceSelectField, ResourceSelectItem } from "../ResourceSelect";
import { AriaRoleCombobox } from "./AriaRoleCombobox";
import { formJson } from "../datasets/dataset-import";
import { Field, useSet, useValue, type EditorValues } from "../fields";

const locatorKinds = ["veriqId", "role", "css", "text", "label", "placeholder", "xpath"] as const;
const path = "content.document.elements";
const rowId = (row: { id: string }) => row.id;
const locatorLabel = (by: string, language?: string) =>
    by === "css"
        ? "CSS"
        : by === "xpath"
          ? "XPath"
          : by === "veriqId"
            ? "VeriQ-ID"
            : tx(`Locator ${by}`, { lng: language });
const locatorValue = (element: CatalogElementV1) =>
    element.locator.by === "role"
        ? [element.locator.role, element.locator.name].filter(Boolean).join(" · ")
        : element.locator.value;
const exactValue = (element: CatalogElementV1) => {
    const locator = element.locator;
    if (locator.by === "role") return locator.name ? (locator.exact ? tx("Yes") : tx("No")) : null;
    if (locator.by === "text" || locator.by === "label" || locator.by === "placeholder")
        return locator.exact !== false ? tx("Yes") : tx("No");
    return null;
};

type Edit = { id?: string; element: CatalogElementV1 };

export function CatalogElements({
    readOnly = false,
    allowTableExport = false,
    actions,
}: {
    readOnly?: boolean;
    allowTableExport?: boolean;
    actions?: ReactNode;
}) {
    const { language } = useAppLocale();
    const values = useValue<CatalogElementV1[]>(path) ?? [];
    const { control } = useFormContext<EditorValues>();
    const array = useFieldArray({
        control: control as unknown as Control<FieldValues>,
        name: path,
        keyName: "_formId",
    });
    const addElementButton = useRef<HTMLButtonElement>(null);
    const [editing, setEditing] = useState<Edit>();
    const [removal, setRemoval] = useState<{ id: string; key: string }>();
    const [locatorType, setLocatorType] = useState("");
    useEffect(() => {
        if (readOnly) {
            setEditing(undefined);
            setRemoval(undefined);
        }
    }, [readOnly]);
    const indexed = useMemo(
        () =>
            array.fields.map((item, index) => {
                const element = values[index];
                return {
                    id: item._formId,
                    index,
                    exact: element && "exact" in element.locator ? element.locator.exact : undefined,
                    type: element?.locator.by ?? "",
                    terms: element
                        ? [
                              element.key,
                              element.locator.by,
                              locatorLabel(element.locator.by, language),
                              locatorValue(element),
                              element.scope ?? "",
                              element.recordKey ?? "",
                          ]
                        : [],
                };
            }),
        [array.fields, values, language],
    );
    const table = useTemporaryTable(indexed, {
        kind: "FORM_ROWS",
        sorting: {
            table: "catalogElements",
            fields: { type: tx("定位方式 / Locator"), exact: tx("精确匹配 / Exact"), position: tx("Original order") },
        },
        rowId,
        rowType: locatorType || undefined,
    });
    const title = tx("页面元素 / Elements");
    return (
        <section className="vq-section vq-catalog-elements">
            <div className="vq-catalog-elements-heading">
                <h3>{title}</h3>
                <div className="vq-catalog-heading-actions">
                    <Button
                        ref={addElementButton}
                        disabled={readOnly}
                        aria-label={tx("Add element")}
                        tooltip={tx("Add element")}
                        onClick={() =>
                            setEditing({
                                element: {
                                    key: "element_" + crypto.randomUUID().slice(0, 8),
                                    locator: { by: "veriqId", value: "" },
                                },
                            })
                        }
                    >
                        <svg aria-hidden="true" width="16" height="16">
                            <path
                                d="M8 3v10M3 8h10"
                                fill="none"
                                stroke="currentColor"
                                strokeWidth="1.5"
                                strokeLinecap="round"
                            />
                        </svg>
                        {title}
                    </Button>
                    {actions}
                </div>
            </div>
            <DataTable
                label={title}
                view={table.view}
                busy={table.busy}
                searchLabel={tx("Search elements")}
                exportAllowed={allowTableExport}
                beforeDownload={
                    <TableFilters
                        filters={[
                            {
                                label: tx("定位方式 / Locator"),
                                value: locatorType,
                                choices: [
                                    ["", tx("全部 / All")],
                                    ...locatorKinds.map((kind) => [kind, locatorLabel(kind)] as const),
                                ],
                                onChange: (value) => {
                                    setLocatorType(value);
                                    table.view.setPage(1);
                                },
                            },
                        ]}
                        onReset={() => {
                            setLocatorType("");
                            table.view.setSearch("");
                        }}
                    />
                }
                exportColumns={[
                    { label: tx("元素 Key / Element key"), value: ({ index }) => values[index]?.key },
                    { label: tx("定位方式 / Locator"), value: ({ index }) => locatorLabel(values[index].locator.by) },
                    { label: tx("Locator value"), value: ({ index }) => locatorValue(values[index]) },
                    { label: tx("父作用域 Key / Parent scope"), value: ({ index }) => values[index]?.scope },
                    { label: tx("记录 Key / Record key"), value: ({ index }) => values[index]?.recordKey },
                    { label: tx("精确匹配 / Exact"), value: ({ index }) => exactValue(values[index]) },
                ]}
            >
                {table.error && <TemporaryTableStatus state={table} />}
                <TableViewport className="vq-resource-table-scroll">
                    <Table className="vq-catalog-elements-table" aria-label={title}>
                        <thead>
                            <tr>
                                <th scope="col">{tx("元素 Key / Element key")}</th>
                                <th scope="col">{tx("定位方式 / Locator")}</th>
                                <th scope="col">{tx("Locator value")}</th>
                                <th scope="col">{tx("父作用域 Key / Parent scope")}</th>
                                <th scope="col">{tx("记录 Key / Record key")}</th>
                                <th scope="col">{tx("精确匹配 / Exact")}</th>
                                <TableActionHeader scope="col" />
                            </tr>
                        </thead>
                        <TableBody columns={7} loading={table.busy && !table.error && !table.view.rows.length}>
                            {!table.busy && !table.error && !table.view.rows.length && (
                                <tr>
                                    <TableStateCell colSpan={7}>
                                        {tx(values.length ? "No matching elements." : "No elements.")}
                                    </TableStateCell>
                                </tr>
                            )}
                            {table.view.rows.map(({ id, index }) => {
                                const element = values[index];
                                if (!element) return null;
                                return (
                                    <tr key={id}>
                                        <td>
                                            <code>{element.key}</code>
                                        </td>
                                        <td>{locatorLabel(element.locator.by)}</td>
                                        <td>
                                            <code>{locatorValue(element)}</code>
                                        </td>
                                        <td>{element.scope ? <code>{element.scope}</code> : null}</td>
                                        <td>{element.recordKey ? <code>{element.recordKey}</code> : null}</td>
                                        <td>{exactValue(element)}</td>
                                        <TableActionCell>
                                            <RowActions className="vq-catalog-element-actions">
                                                <IconButton
                                                    tone="secondary"
                                                    disabled={readOnly}
                                                    aria-label={tx("Edit element")}
                                                    tooltip={tx("Edit element")}
                                                    onClick={() =>
                                                        setEditing({ id, element: structuredClone(element) })
                                                    }
                                                >
                                                    <svg aria-hidden="true" width="16" height="16">
                                                        <use href={`${icons}#edit`} />
                                                    </svg>
                                                </IconButton>
                                                <IconButton
                                                    tone="danger"
                                                    aria-label={tx("Remove element")}
                                                    tooltip={tx("Remove element")}
                                                    disabled={readOnly}
                                                    onClick={() => setRemoval({ id, key: element.key })}
                                                >
                                                    <svg aria-hidden="true" width="16" height="16">
                                                        <path
                                                            d="M3 4h10M6 4V2h4v2M4 4l1 10h6l1-10M7 7v4M9 7v4"
                                                            fill="none"
                                                            stroke="currentColor"
                                                            strokeWidth="1.5"
                                                            strokeLinecap="round"
                                                            strokeLinejoin="round"
                                                        />
                                                    </svg>
                                                </IconButton>
                                            </RowActions>
                                        </TableActionCell>
                                    </tr>
                                );
                            })}
                        </TableBody>
                    </Table>
                </TableViewport>
            </DataTable>
            <FormDialog
                confirmation
                open={!!removal && !readOnly}
                onOpenChange={(open) => {
                    if (!open) setRemoval(undefined);
                }}
                title={tx("Remove element")}
                description={
                    <>
                        {tx("Remove element prompt")}
                        {removal && (
                            <>
                                <br />
                                <code>{removal.key}</code>
                            </>
                        )}
                    </>
                }
                onAfterClose={() => {
                    if (document.activeElement === document.body)
                        addElementButton.current?.focus({ preventScroll: true });
                }}
            >
                <DialogActions>
                    <Button tone="secondary" size="regular" onClick={() => setRemoval(undefined)}>
                        {tx("Cancel")}
                    </Button>
                    <Button
                        tone="danger"
                        size="regular"
                        disabled={readOnly || !removal}
                        onClick={() => {
                            if (readOnly || !removal) return;
                            const current = array.fields.findIndex((item) => item._formId === removal.id);
                            setRemoval(undefined);
                            if (current >= 0) array.remove(current);
                        }}
                    >
                        {tx("Remove element")}
                    </Button>
                </DialogActions>
            </FormDialog>
            {editing && !readOnly && (
                <ElementDialog
                    editing={editing}
                    close={() => setEditing(undefined)}
                    apply={(element) => {
                        if (readOnly) return;
                        if (editing.id) {
                            const index = array.fields.findIndex((item) => item._formId === editing.id);
                            if (index < 0) return;
                            array.update(index, element);
                        } else {
                            array.append(element);
                            setLocatorType("");
                            table.view.revealPage(Math.floor(values.length / table.view.pageSize) + 1);
                        }
                        setEditing(undefined);
                    }}
                    duplicate={(key) =>
                        values.some(
                            (element, index) => element.key === key && array.fields[index]?._formId !== editing.id,
                        )
                    }
                />
            )}
        </section>
    );
}

function ElementDialog({
    editing,
    close,
    apply,
    duplicate,
}: {
    editing: Edit;
    close(): void;
    apply(element: CatalogElementV1): void;
    duplicate(key: string): boolean;
}) {
    const form = useForm({
        defaultValues: { content: { kind: "ELEMENT_CATALOG", document: { elements: [editing.element] } } },
    });
    const [error, setError] = useState("");
    return (
        <FormDialog
            open
            onOpenChange={(open) => {
                if (!open) close();
            }}
            title={tx(editing.id ? "Edit element" : "Add element")}
            description={tx("Set the element key and how the test should locate the element.")}
        >
            <FormProvider {...form}>
                <form
                    className="stack vq-catalog-element-form"
                    onSubmit={(event) => {
                        event.preventDefault();
                        event.stopPropagation();
                        form.clearErrors();
                        setError("");
                        void form.handleSubmit((data) => {
                            const element = formJson(data.content.document.elements[0]);
                            const issues = validateSchema("CatalogElementV1", element, true);
                            if (issues.length) {
                                const fields = [
                                    "/key",
                                    "/scope",
                                    "/recordKey",
                                    element.locator.by === "role" ? "/locator/name" : "/locator/value",
                                ];
                                for (const { path: pointer } of issues) {
                                    if (!fields.includes(pointer)) continue;
                                    const field = `${path}.0${pointer.replaceAll("/", ".")}`;
                                    form.setError(field as Parameters<typeof form.setError>[0], { type: "validate" });
                                }
                                return;
                            }
                            if (duplicate(element.key)) {
                                setError(tx("Element key already exists."));
                                return;
                            }
                            apply(element);
                        })(event);
                    }}
                >
                    <ElementFields path={`${path}.0`} />
                    {error && <p role="alert">{error}</p>}
                    <DialogActions>
                        <Button tone="secondary" onClick={close}>
                            {tx("Cancel")}
                        </Button>
                        <Button type="submit">{tx("Apply")}</Button>
                    </DialogActions>
                </form>
            </FormProvider>
        </FormDialog>
    );
}

function ElementFields({ path }: { path: string }) {
    const element = useValue<CatalogElementV1>(path),
        set = useSet();
    const locator = element?.locator;
    const by = locator?.by ?? "veriqId";
    const textLocator = by === "text" || by === "label" || by === "placeholder";
    return (
        <>
            <Field name={`${path}.key`} label={tx("元素 Key / Element key")} hint={tx("Element key guidance")} />
            <Field
                name={`${path}.scope`}
                label={tx("父作用域 Key / Parent scope")}
                optional
                hint={tx("Catalog scope hint")}
            />
            <Field
                name={`${path}.recordKey`}
                label={tx("记录 Key / Record key")}
                optional
                hint={tx("Catalog record hint")}
            />
            <ResourceSelectField
                label={tx("定位方式 / Locator")}
                hint={tx("Locator method guidance")}
                required
                value={by}
                onValueChange={(selection) =>
                    set(
                        `${path}.locator`,
                        selection === "role"
                            ? { by: "role", role: "button", exact: true }
                            : {
                                  by: selection,
                                  value: "",
                                  ...(["text", "label", "placeholder"].includes(selection) ? { exact: true } : {}),
                              },
                    )
                }
            >
                {locatorKinds.map((value) => (
                    <ResourceSelectItem key={value} value={value}>
                        {locatorLabel(value)}
                    </ResourceSelectItem>
                ))}
            </ResourceSelectField>
            {locator?.by === "role" ? (
                <>
                    <AriaRoleCombobox
                        value={locator.role}
                        onValueChange={(role) => set(`${path}.locator.role`, role)}
                    />
                    <Field
                        name={`${path}.locator.name`}
                        label={tx("可访问名称 / Accessible name")}
                        hint={tx("Accessible name guidance")}
                        optional
                    />
                    <Field
                        name={`${path}.locator.exact`}
                        label={tx("精确匹配 / Exact")}
                        check
                        disabled={!locator.name}
                        hint={tx("Catalog role exact hint")}
                    />
                </>
            ) : (
                <>
                    <Field
                        name={`${path}.locator.value`}
                        label={
                            by === "text"
                                ? tx("Text")
                                : by === "label"
                                  ? tx("Label text")
                                  : by === "placeholder"
                                    ? tx("Placeholder text")
                                    : by === "css"
                                      ? "CSS"
                                      : by === "xpath"
                                        ? "XPath"
                                        : "VeriQ-ID"
                        }
                        hint={
                            by === "css" || by === "xpath" ? tx("Catalog selector hint") : tx("Locator value guidance")
                        }
                    />
                    {textLocator && (
                        <Field
                            name={`${path}.locator.exact`}
                            label={tx("精确匹配 / Exact")}
                            check
                            defaultChecked
                            hint={tx("Locator exact guidance")}
                        />
                    )}
                </>
            )}
        </>
    );
}
