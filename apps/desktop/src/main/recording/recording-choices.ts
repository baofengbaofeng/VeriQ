import { requirePresent } from "@veriq/contracts/required";
import type { DatasetV1, DatasetV2 } from "@veriq/contracts";
import { object } from "../../shared/ipc-payload.js";
import { locatorLabel, type RecordingCandidate } from "../../shared/recording";
import type { DraftStep } from "../../shared/recording-draft";
import type { ChoiceSelector, RecordingChoiceSource } from "../../shared/local-query";

export function selectableColumns(document: DatasetV1 | DatasetV2): string[] {
    const rows =
        document.schemaVersion === "1.0"
            ? document.rows
            : document.source.kind === "STATIC"
              ? document.source.rows
              : [];
    if (!rows.length) return [];
    const fields = document.schemaVersion === "1.0" ? document.columns : document.fields;
    return Object.entries(fields)
        .filter(
            ([key, field]) =>
                /^[A-Za-z_][A-Za-z0-9_]*$/.test(key) &&
                (typeof field === "string" ? field === "string" : field.type === "string" && !field.nullable) &&
                rows.every(({ values }) => Object.hasOwn(values, key) && typeof values[key] === "string"),
        )
        .map(([key]) => key);
}
const choices = (items: string[]) => [...new Set(items)].map((id) => ({ id, label: id }));
function locators(items: RecordingCandidate[]) {
    return items.map(({ locator, matches }, i) => ({
        id: String(i),
        label: locatorLabel(locator) + " · " + matches,
        disabled: matches !== 1,
    }));
}
/**
 * The host decides the page scope from the current step's stable identifier and original editing order, and disabled
 * steps and listeners after the insertion point do not become candidates.
 */
export function stepChoices(steps: DraftStep[], currentId: string, field: ChoiceSelector["field"]) {
    const index = steps.findIndex((entry) => entry.step.id === currentId);
    if (index < 0) throw new Error("RECORDING_STEP_NOT_FOUND");
    const current = requirePresent(steps[index]);
    if (field === "stepLocators") return locators(current.recording?.candidates ?? []);
    if (["network", "requests", "responses", "sources"].includes(field)) {
        const ids = (current.step.observers ?? []).flatMap((o) => ("kind" in o ? [] : [o.id]));
        if (field === "network") return choices(ids);
        return choices(
            ids.flatMap((id) =>
                field === "requests"
                    ? ["request:" + id]
                    : field === "responses"
                      ? ["response:" + id]
                      : ["request:" + id, "response:" + id],
            ),
        );
    }
    const list = steps.slice(0, index).filter((entry) => !entry.disabled);
    if (field === "afterPages") list.push(current);
    return choices(
        list.flatMap((entry) =>
            (entry.step.observers ?? []).flatMap((o) =>
                "kind" in o && o.kind === "newPage" && typeof o.pageKey === "string" ? [o.pageKey] : [],
            ),
        ),
    );
}
/**
 * Recording candidate input is the immutable source document rather than a front-end-filtered array, and column
 * eligibility, page priority, and search hits are all computed on the same host revision.
 */
export function sourceChoices(source: RecordingChoiceSource, selector?: ChoiceSelector) {
    if (source.type === "columns") return choices(selectableColumns(source.document));
    if (!selector) throw new Error("INVALID_CHOICE_SELECTOR");
    object(selector, ["field", "phase", "stepId"]);
    if (selector.field === "locators") return locators(source.candidates);
    if (selector.field === "bindings") {
        const doc = source.document;
        const columns = doc ? Object.keys(doc.schemaVersion === "1.0" ? doc.columns : doc.fields) : [];
        let vars: unknown;
        try {
            vars = JSON.parse(source.variables ?? "{}");
        } catch {
            vars = {};
        }
        const keys = vars && typeof vars === "object" && !Array.isArray(vars) ? Object.keys(vars) : [];
        return choices([...columns.map((id) => "{{data." + id + "}}"), ...keys.map((id) => "{{vars." + id + "}}")]);
    }
    if (
        !["pages", "afterPages", "network", "requests", "responses", "sources", "stepLocators"].includes(
            selector.field,
        ) ||
        !selector.phase ||
        !Object.hasOwn(source.phases, selector.phase) ||
        typeof selector.stepId !== "string"
    )
        throw new Error("INVALID_CHOICE_SELECTOR");
    const steps =
        selector.phase === "steps" ? [...source.phases.prepare, ...source.phases.steps] : source.phases[selector.phase];
    return stepChoices(steps, selector.stepId, selector.field);
}
