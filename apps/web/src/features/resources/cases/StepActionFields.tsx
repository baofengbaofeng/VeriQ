import { useId, useLayoutEffect, useMemo, useRef } from "react";
import { useTranslation } from "react-i18next";
import { useQuery } from "@tanstack/react-query";
import type { StepV1 } from "@veriq/contracts";
import { Field } from "../../../components";
import { AddIcon, IconButton } from "../../../components/Button";
import { PagedSearchCombobox } from "../../../components/PagedSearchCombobox";
import { tx } from "../../../i18n/locale";
import type { PageQuery } from "../../../lib/page-query";
import { useTemporaryTable, type TemporaryRow } from "../../temporary-tables/temporary-table";
import { usePrimitiveRows } from "../datasets/row-identity";
import { EditorBindingCombobox } from "../editor-choices";
import { DraftFieldTarget, Field as DraftField, useSet, useValue } from "../fields";
import { useEditorTranslationOptions } from "../i18n";
import { ResourceSelect, ResourceSelectItem } from "../ResourceSelect";
import { useVersionSource } from "../version-selection";

import { StepFileField } from "./StepFileField";

type Choice = { terms: [string] };
const choiceText = (row: TemporaryRow<Choice>) => row.value.terms[0];

// Only synchronize the strings needed for server-side search, never locators or the files themselves.
function useStepChoices(rows: Choice[]) {
    const { shared } = useTemporaryTable(rows, { kind: "FORM_ROWS", enabled: !!rows.length });
    const { ready } = shared;
    const available = !!ready && ready.lifetime === shared.lifetime && ready.source === shared.source;
    return {
        queryKey: ["step-choices", ready?.context.id, ready?.context.revision],
        signal: ready?.lifetime.controller.signal,
        read: ({ page = 1, size = 100, q = "" }: PageQuery, request: AbortSignal) => {
            if (!ready) throw new Error("Unable to query the table.");
            return ready.lifetime.transport.query<Choice>(
                ready.context.id,
                ready.context.revision,
                page,
                size,
                q,
                request,
            );
        },
        rowId: choiceText,
        rowLabel: choiceText,
        enabled: available,
        sourceLoading: !!rows.length && !available && !shared.error,
        sourceError: shared.error,
        retrySource: shared.retry,
        loadingLabel: tx("Loading…"),
        portal: true,
        required: true,
    };
}

export function StepElementKey({ name }: { name: string }) {
    const id = useId();
    const value = useValue<string>(name) ?? "";
    const set = useSet();
    const version = useValue<string>("content.document.catalogVersionId");
    const { workspaceId, adapter, signal } = useVersionSource();
    const pinned = !!version && !/^00000000-0000-(0000-0000|4000-8000)-000000000000$/.test(version);
    const catalog = useQuery({
        queryKey: ["workspace", workspaceId, "version-option", version],
        queryFn: ({ signal: request }) => adapter.versionOption(version, AbortSignal.any([signal, request])),
        enabled: pinned,
        retry: false,
    });
    const content = catalog.data?.content;
    const rows = useMemo<Choice[]>(
        () =>
            content?.kind === "ELEMENT_CATALOG" ? content.document.elements.map(({ key }) => ({ terms: [key] })) : [],
        [content],
    );
    const choices = useStepChoices(rows);
    const label = tx("元素 Key / Element key");
    return (
        <DraftFieldTarget name={name} group>
            <Field
                label={label}
                htmlFor={id}
                required
                hint={!pinned ? tx("Choose a catalog first") : tx("Step element hint")}
            >
                <PagedSearchCombobox
                    {...choices}
                    id={id}
                    disabled={!pinned}
                    value={value}
                    fallbackLabel={value}
                    sourceLoading={catalog.isLoading || choices.sourceLoading}
                    sourceError={catalog.error ?? choices.sourceError}
                    retrySource={catalog.error ? () => void catalog.refetch() : choices.retrySource}
                    onChange={(key) => set(name, key)}
                    toggleLabel={label}
                    placeholder={tx("Search catalog keys")}
                    emptyLabel={tx("No matching rows.")}
                />
            </Field>
        </DraftFieldTarget>
    );
}

function ValueRows({
    fieldLabel,
    describedBy,
    values,
    onChange,
}: {
    fieldLabel: string;
    describedBy: string;
    values: string[];
    onChange: (items: string[]) => void;
}) {
    const rows = usePrimitiveRows(values.length);
    const container = useRef<HTMLDivElement>(null);
    const focusRow = useRef<number>();
    useLayoutEffect(() => {
        if (focusRow.current === undefined) return;
        const index = Math.min(focusRow.current, values.length - 1);
        focusRow.current = undefined;
        container.current?.children[index]?.querySelector("input")?.focus();
    }, [values]);
    return (
        <div ref={container} className="vq-step-value-rows">
            {values.map((value, index) => {
                const label = `${fieldLabel} ${index + 1}`;
                const add = tx("Insert value after {{position}}", { position: index + 1 });
                const remove = tx("Remove value at {{position}}", { position: index + 1 });
                const update = (text: string) => {
                    const next = [...values];
                    next[index] = text;
                    onChange(next);
                };
                return (
                    <div key={rows.keys[index]} className="vq-step-value-row">
                        <EditorBindingCombobox
                            label={label}
                            value={value}
                            onChange={update}
                            describedBy={describedBy}
                            hideHint
                        />
                        <IconButton
                            tone="ghost"
                            aria-label={add}
                            tooltip={add}
                            onClick={() => {
                                const next = [...values];
                                next.splice(index + 1, 0, "");
                                rows.insert(index + 1);
                                focusRow.current = index + 1;
                                onChange(next);
                            }}
                        >
                            <AddIcon />
                        </IconButton>
                        <IconButton
                            tone="ghost"
                            className="vq-step-remove-value"
                            aria-label={remove}
                            tooltip={remove}
                            disabled={values.length === 1 && !value}
                            onClick={() => {
                                focusRow.current = index;
                                if (values.length === 1) return update("");
                                const next = [...values];
                                next.splice(index, 1);
                                rows.remove(index);
                                onChange(next);
                            }}
                        >
                            <svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="none">
                                <path
                                    d="M4 7h16M9 7V4h6v3m-9 0 1 13h10l1-13M10 11v5m4-5v5"
                                    stroke="currentColor"
                                    strokeWidth="1.6"
                                    strokeLinecap="round"
                                    strokeLinejoin="round"
                                />
                            </svg>
                        </IconButton>
                    </div>
                );
            })}
        </div>
    );
}

export function StepElementValue({
    name,
    step,
}: {
    name: string;
    step: Extract<StepV1, { action: "fill" | "press" | "upload" | "selectOption" }>;
}) {
    const id = useId();
    const set = useSet();
    const { t } = useTranslation(undefined, useEditorTranslationOptions);
    const label = t("stepAction.elementValue");
    if (step.action === "fill" || step.action === "press")
        return (
            <DraftField
                name={name}
                label={label}
                hint={step.action === "press" ? tx("Step key hint") : tx("Step text hint")}
            />
        );
    if (step.action === "upload")
        return (
            <DraftFieldTarget name={name} group>
                <StepFileField id={id} label={label} values={step.value} change={(paths) => set(name, paths)} />
            </DraftFieldTarget>
        );
    const { value } = step;
    const array = Array.isArray(value);
    const hintId = id + "-hint";
    const change = (next: string | string[]) => set(name, next);
    return (
        <DraftFieldTarget name={name} group>
            <Field label={label} htmlFor={id} required>
                <div className="vq-step-option">
                    <ResourceSelect
                        id={id}
                        aria-describedby={hintId}
                        aria-label={tx("{{value0}} 类型 / Type", { value0: label })}
                        value={array ? "array" : "string"}
                        onValueChange={(type) => {
                            if (type === "array" && !array) change([value]);
                            if (type === "string" && array) change(value[0] ?? "");
                        }}
                    >
                        <ResourceSelectItem value="string">{t("stepAction.singleOption")}</ResourceSelectItem>
                        <ResourceSelectItem value="array">{t("stepAction.multipleOptions")}</ResourceSelectItem>
                    </ResourceSelect>
                    {array ? (
                        <ValueRows
                            describedBy={hintId}
                            fieldLabel={label}
                            values={value.length ? value : [""]}
                            onChange={change}
                        />
                    ) : (
                        <EditorBindingCombobox
                            label={label}
                            value={value}
                            onChange={change}
                            describedBy={hintId}
                            hideHint
                        />
                    )}
                </div>
                <small id={hintId} className="vq-field-hint">
                    {tx("Step option hint")}
                </small>
            </Field>
        </DraftFieldTarget>
    );
}
