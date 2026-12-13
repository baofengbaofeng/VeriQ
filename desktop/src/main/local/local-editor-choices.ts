/**
 * The offline case editor submits only the raw working copy, and the main process registers options in declared order
 * and verifies the page and network origin visible at each step.
 */
import { requirePresent } from "@veriq/contracts/required";
import { createHash } from "node:crypto";
import { canonicalBytes } from "@veriq/contracts";
import { object } from "../../shared/ipc-payload.js";
import type { TablePageQuery } from "../../shared/local-query";

type Choice = { id: string; category: string; step: number; value: string; term: string };
export function projectEditorChoices(input: { id: string; value: unknown }[], capacity: number) {
    if (input.length !== 1 || input[0]?.id !== "editor") throw new Error("INVALID_CHOICE_SOURCE");
    const raw = object(input[0].value);
    const parameters = Object.hasOwn(raw, "parameters") ? object(object(raw, ["parameters"]).parameters) : {};
    const source = Object.hasOwn(raw, "parameters")
        ? { fields: {}, variables: {}, steps: [] }
        : object(raw, ["fields", "variables", "steps"]);
    if (!Array.isArray(source.steps)) throw new Error("INVALID_CHOICE_SOURCE");
    const rows: Choice[] = [],
        seen = new Set<string>();
    let bytes = 0;
    function add(category: string, step: number, value: unknown) {
        if (typeof value !== "string" || !value) return;
        const key = canonicalBytes([category, category === "page" || category === "checkpoints" ? -1 : step, value]);
        const id = createHash("sha256").update(key).digest("hex");
        if (seen.has(id)) return;
        const term = value.toLowerCase();
        bytes += canonicalBytes([category, step, value]).length + Buffer.byteLength(term) + 64;
        if (bytes > capacity || Buffer.byteLength(term) > 16777215 || rows.length >= 500000)
            throw new Error("TABLE_QUERY_CAPACITY");
        seen.add(id);
        rows.push({ id, category, step, value, term });
    }
    for (const name of Object.keys(parameters)) add("parameters", -1, name);
    for (const [key, prefix] of [
        ["fields", "data"],
        ["variables", "vars"],
    ] as const)
        for (const name of Object.keys(object(source[key]))) add("bindings", -1, "{{" + prefix + "." + name + "}}");
    source.steps.forEach((raw, index) => {
        const step = object(raw);
        add("checkpoints", index, step.id);
        const observers = step.observers === undefined ? [] : step.observers;
        if (!Array.isArray(observers)) throw new Error("INVALID_CHOICE_SOURCE");
        for (const raw of observers) {
            const observer = object(raw);
            if (observer.kind === "newPage") add("page", index, observer.pageKey);
            else if (!Object.hasOwn(observer, "kind") && typeof observer.id === "string" && observer.id) {
                add("network", index, observer.id);
                add("requests", index, "request:" + observer.id);
                add("responses", index, "response:" + observer.id);
            }
        }
    });
    return { rows, bytes, stepCount: source.steps.length };
}

export function pageEditorChoices(
    source: ReturnType<typeof projectEditorChoices>,
    options: TablePageQuery,
    page: number,
    size: number,
    q: string,
) {
    const { choiceField: field, stepIndex: index, exactChoice: exact } = options;
    if (
        !field ||
        ![
            "parameters",
            "bindings",
            "checkpoints",
            "pages",
            "afterPages",
            "network",
            "requests",
            "responses",
            "sources",
        ].includes(field) ||
        ["parameters", "bindings", "checkpoints"].includes(field) !== (index === undefined) ||
        (index !== undefined &&
            (!Number.isSafeInteger(index) || index < 0 || index > 500000 || index >= source.stepCount)) ||
        (exact !== undefined && (typeof exact !== "string" || !exact || exact.length > 65535))
    )
        throw new Error("INVALID_FILTER");
    const matches = source.rows.filter((row) => {
        if ((exact !== undefined && row.value !== exact) || !row.term.includes(q)) return false;
        if (field === "pages" || field === "afterPages")
            return (
                row.category === "page" &&
                (field === "pages" ? row.step < requirePresent(index) : row.step <= requirePresent(index))
            );
        if (index !== undefined && row.step !== index) return false;
        return field === "sources"
            ? row.category === "requests" || row.category === "responses"
            : row.category === field;
    });
    return {
        page,
        size,
        total: matches.length,
        totalPages: Math.ceil(matches.length / size),
        items: matches.slice((page - 1) * size, page * size).map(({ id, value }) => ({ id, value })),
    };
}
