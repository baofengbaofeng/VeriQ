/**
 * Stage the bounded expression separately so incomplete operands never enter the live dataset.
 */
import { useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { type DatasetSignatureInput, validateSchema } from "@veriq/contracts";
import { StatusTag } from "../../../components/StatusTag";
import { DialogActions, Radio, Tooltip } from "@veriq/ui";
import { AddIcon, Button, IconButton } from "../../../components/Button";
import { Field } from "../../../components/Field";
import { Sheet } from "../../../components/Sheet";
import { tx } from "../../../i18n/locale";
import icons from "../../../styles/admin-icons.svg?no-inline";
import { RequestParameterSelect } from "../editor-choices";
import { ResourceSelectField, ResourceSelectItem } from "../ResourceSelect";

type Op = DatasetSignatureInput["op"];
// Generated bounded arrays are tuple unions. Check their exact sizes again at the Apply boundary.
type Expression =
    | Exclude<DatasetSignatureInput, { op: "JOIN" | "SORTED_QUERY" | "SHA256" | "BASE64" | "PERCENT_ENCODE" }>
    | { op: "JOIN"; separator: string; parts: Expression[] }
    | { op: "SORTED_QUERY"; names?: string[] }
    | { op: "SHA256" | "BASE64" | "PERCENT_ENCODE"; input: Expression };

const labels = {
    QUERY: "Signature query",
    PATH: "HTTP path",
    METHOD: "HTTP method",
    BODY: "Signature body",
    TIMESTAMP: "Signature timestamp",
    PARAMETER: "Signature parameter",
    LITERAL: "Signature literal",
    SORTED_QUERY: "Signature sorted query",
    JOIN: "Signature join",
    SHA256: "SHA-256",
    BASE64: "Base64",
    PERCENT_ENCODE: "Signature encode",
} satisfies Record<Op, string>;

const groups = [
    { label: "Signature request data", ops: ["QUERY", "PATH", "METHOD", "BODY", "TIMESTAMP", "PARAMETER"] },
    { label: "Signature processing", ops: ["JOIN", "SORTED_QUERY", "LITERAL", "SHA256", "BASE64", "PERCENT_ENCODE"] },
] as const;

// Describe the source without reading or rendering any request values.
function preview(value: Expression) {
    switch (value.op) {
        case "QUERY":
            return tx("Signature query explanation");
        case "PATH":
            return tx("Signature path explanation");
        case "METHOD":
            return tx("Signature method explanation");
        case "BODY":
            return tx("Signature body explanation");
        case "TIMESTAMP":
            return tx("Signature time explanation");
        default:
            return summary(value);
    }
}

function SourceOptions({ label, op, select }: { label: string; op: Op; select: (next: Op) => void }) {
    const name = useId();
    return (
        <div className="vq-signature-options" role="radiogroup" aria-label={label} aria-required="true">
            {groups.map((group) => (
                <div key={group.label}>
                    <strong>{tx(group.label)}</strong>
                    <div className="vq-signature-choices">
                        {group.ops.map((option) => (
                            <label key={option}>
                                <Radio
                                    name={name}
                                    value={option}
                                    checked={op === option}
                                    onChange={() => select(option)}
                                />
                                {tx(labels[option])}
                            </label>
                        ))}
                    </div>
                </div>
            ))}
        </div>
    );
}

function initial(op: Op): Expression {
    switch (op) {
        case "JOIN":
            return { op, separator: "", parts: [{ op: "QUERY" }] };
        case "PARAMETER":
            return { op, name: "" };
        case "LITERAL":
            return { op, value: "" };
        case "SHA256":
        case "BASE64":
        case "PERCENT_ENCODE":
            return { op, input: { op: "QUERY" } };
        default:
            return { op };
    }
}

function summary(value: Expression): string {
    const name = tx(labels[value.op]);
    if ("input" in value) return name + " (" + summary(value.input) + ")";
    if (value.op === "JOIN") return name + " (" + value.parts.length + ") · " + value.parts.map(summary).join(" + ");
    if (value.op === "PARAMETER" && value.name) return name + " · " + value.name;
    if (value.op === "LITERAL") return tx("Signature literal length", { length: Array.from(value.value).length });
    if (value.op === "SORTED_QUERY") {
        const scope = value.names
            ? value.names.filter(Boolean).join(", ") || tx("Signature selected keys")
            : tx("Signature all keys");
        return name + " · " + scope;
    }
    return name;
}

// Match the server's expression traversal limits without evaluating any signing material in the browser.
function withinBudget(value: Expression, budget = { left: 64 }, depth = 1): boolean {
    if (depth > 8 || --budget.left < 0) return false;
    if ("input" in value) return withinBudget(value.input, budget, depth + 1);
    return value.op !== "JOIN" || value.parts.every((part) => withinBudget(part, budget, depth + 1));
}

function Remove({ label, run }: { label: string; run: () => void }) {
    return (
        <IconButton tone="danger" aria-label={label} tooltip={label} onClick={run}>
            <svg aria-hidden="true" width="16" height="16">
                <use href={`${icons}#trash`} />
            </svg>
        </IconButton>
    );
}

function MovePart({ direction, label, move }: { direction: "up" | "down"; label: string; move?: () => void }) {
    const action = tx(direction === "up" ? "Move up" : "Move down");
    return (
        <IconButton aria-label={action + " · " + label} tooltip={action} disabled={!move} onClick={move}>
            <svg
                aria-hidden="true"
                width="16"
                height="16"
                style={{ transform: direction === "up" ? "rotate(-90deg)" : "rotate(90deg)" }}
            >
                <use href={`${icons}#chevron-right`} />
            </svg>
        </IconButton>
    );
}

function swap<T>(rows: T[], a: number, b: number) {
    const next = [...rows];
    [next[a], next[b]] = [rows[b], rows[a]];
    return next;
}

// Only data is recursive. Every visible step has the same width and shares one detail editor.
type Step = {
    path: string;
    label: string;
    value: Expression;
    update: (next: Expression) => void;
    actions?: ReactNode;
};

function Operand({
    value: root,
    change,
    label,
}: {
    value: Expression;
    change: (value: Expression) => void;
    label: string;
}) {
    const id = useId();
    const [selected, setSelected] = useState<Expression>(root);
    const history = useRef(new WeakMap<Expression, Partial<Record<Op, Expression>>>());
    const list = useRef<HTMLFieldSetElement>(null);
    const addPart = useRef<HTMLButtonElement>(null);
    const focusStep = useRef(false);
    const steps: Step[] = [];
    function collect({ update: write, ...descriptor }: Step) {
        const { value, path } = descriptor;
        const step: Step = {
            ...descriptor,
            update(next) {
                const previous = history.current.get(value) ?? {};
                if (next.op !== value.op) previous[value.op] = value;
                history.current.set(next, previous);
                write(next);
            },
        };
        steps.push(step);
        if ("input" in value) {
            collect({
                path: path + ".1",
                label: tx("Signature operand", { operation: tx(labels[value.op]) }),
                value: value.input,
                update: (input) => step.update({ ...value, input }),
            });
        }
        if (value.op !== "JOIN") return;
        value.parts.forEach((part, index) => {
            const title = tx("Signature part") + " " + (index + 1);
            function move(to: number) {
                if (value.op !== "JOIN") return;
                focusStep.current = true;
                step.update({ ...value, parts: swap(value.parts, index, to) });
                setSelected(part);
            }
            collect({
                path: path + "." + (index + 1),
                label: title,
                value: part,
                update: (next) =>
                    step.update({ ...value, parts: value.parts.map((item, i) => (i === index ? next : item)) }),
                actions: (
                    <>
                        {value.parts.length > 1 && (
                            <>
                                <MovePart
                                    direction="up"
                                    label={title}
                                    move={index ? () => move(index - 1) : undefined}
                                />
                                <MovePart
                                    direction="down"
                                    label={title}
                                    move={index < value.parts.length - 1 ? () => move(index + 1) : undefined}
                                />
                            </>
                        )}
                        <Remove
                            label={tx("Remove entry") + " · " + title}
                            run={() => {
                                const parts = value.parts.filter((_, i) => i !== index);
                                const next = { ...value, parts };
                                focusStep.current = true;
                                step.update(next);
                                setSelected(parts[index] ?? parts[index - 1] ?? next);
                            }}
                        />
                    </>
                ),
            });
        });
    }

    collect({ path: "1", label, value: root, update: change });
    const current = steps.find((step) => step.value === selected) ?? steps[0];
    const { value, path } = current;
    const depth = path.split(".").length;
    const names = value.op === "SORTED_QUERY" ? value.names : undefined;
    function update(next: Expression) {
        current.update(next);
        setSelected(next);
    }
    function select(op: Op) {
        if (op !== value.op) update(history.current.get(value)?.[op] ?? initial(op));
    }
    useLayoutEffect(() => {
        if (steps.length > 1) {
            list.current?.querySelector(`[data-step="${path}"]`)?.scrollIntoView({ block: "nearest" });
        }
    }, [path, steps.length]);
    useLayoutEffect(() => {
        if (!focusStep.current) return;
        focusStep.current = false;
        const target = list.current?.querySelector<HTMLButtonElement>('[aria-pressed="true"]') ?? addPart.current;
        target?.focus();
    });
    return (
        <>
            {steps.length > 1 && (
                <fieldset ref={list} className="vq-signature-steps" aria-label={tx("Signature steps")}>
                    {steps.map((step, index) => (
                        <div key={step.path} className="vq-signature-line">
                            <Button
                                tone="ghost"
                                data-step={step.path}
                                aria-pressed={step === current}
                                className="vq-signature-step"
                                onClick={() => setSelected(step.value)}
                            >
                                <span>{index + 1}</span>
                                <span>{step.label}</span>
                                <strong>{tx(labels[step.value.op])}</strong>
                            </Button>
                            {step.actions}
                        </div>
                    ))}
                </fieldset>
            )}
            <div className="vq-signature-operand" key={path}>
                {depth === 1 ? (
                    <SourceOptions label={label} op={value.op} select={select} />
                ) : (
                    <ResourceSelectField
                        label={current.label}
                        value={value.op}
                        required
                        onValueChange={(next) => select(next as Op)}
                    >
                        {(Object.keys(labels) as Op[]).map((op) => (
                            <ResourceSelectItem
                                key={op}
                                value={op}
                                disabled={depth >= 8 && (op === "JOIN" || "input" in initial(op))}
                            >
                                {tx(labels[op])}
                            </ResourceSelectItem>
                        ))}
                    </ResourceSelectField>
                )}
                {value.op === "PARAMETER" && (
                    <Field label={tx("Parameter name")} htmlFor={id} required hint={tx("Signature parameter hint")}>
                        <RequestParameterSelect
                            id={id}
                            value={value.name}
                            onChange={(name) => update({ ...value, name })}
                        />
                    </Field>
                )}
                {value.op === "LITERAL" && (
                    <Field label={tx("Signature literal")} htmlFor={id} hint={tx("Signature literal hint")}>
                        <textarea
                            id={id}
                            rows={2}
                            maxLength={1024}
                            value={value.value}
                            onChange={(e) => update({ ...value, value: e.target.value })}
                        />
                    </Field>
                )}
                {value.op === "SORTED_QUERY" && (
                    <>
                        <ResourceSelectField
                            label={tx("Signature query scope")}
                            value={names ? "selected" : "all"}
                            onValueChange={(choice) =>
                                update(choice === "all" ? { op: value.op } : { op: value.op, names: [] })
                            }
                        >
                            <ResourceSelectItem value="all">{tx("Signature all keys")}</ResourceSelectItem>
                            <ResourceSelectItem value="selected">{tx("Signature selected keys")}</ResourceSelectItem>
                        </ResourceSelectField>
                        {names && (
                            <Field htmlFor={id} label={tx("Signature keys")} required hint={tx("Signature keys hint")}>
                                <textarea
                                    id={id}
                                    rows={4}
                                    value={names.join("\n")}
                                    onChange={(e) => update({ op: value.op, names: e.target.value.split("\n") })}
                                />
                            </Field>
                        )}
                    </>
                )}
                {value.op === "JOIN" && (
                    <>
                        <Field label={tx("Signature separator")} htmlFor={id} hint={tx("Signature separator hint")}>
                            <textarea
                                id={id}
                                rows={1}
                                maxLength={64}
                                value={value.separator}
                                onChange={(e) => update({ ...value, separator: e.target.value })}
                            />
                        </Field>
                        <Button
                            ref={addPart}
                            tone="secondary"
                            disabled={value.parts.length >= 16 || depth >= 8 || steps.length >= 64}
                            onClick={() => {
                                const part = initial("QUERY");
                                focusStep.current = true;
                                current.update({ ...value, parts: [...value.parts, part] });
                                setSelected(part);
                            }}
                        >
                            <AddIcon />
                            {tx("Signature add part")}
                        </Button>
                    </>
                )}
            </div>
        </>
    );
}

function inputIssue(value: Expression): string | undefined {
    if (
        value.op === "SORTED_QUERY" &&
        value.names &&
        (!value.names.length ||
            value.names.length > 64 ||
            value.names.some((name) => !name.trim() || Array.from(name).length > 128))
    )
        return tx("Signature keys hint");
    if (value.op === "JOIN") {
        if (!value.parts.length) return tx("Signature part required");
        for (const part of value.parts) {
            const issue = inputIssue(part);
            if (issue) return issue;
        }
    }
    if ("input" in value) return inputIssue(value.input);
}

export function SignatureInput({
    value,
    onApply,
    readOnly,
}: {
    value: DatasetSignatureInput;
    onApply: (value: DatasetSignatureInput) => void;
    readOnly: boolean;
}) {
    const [draft, setDraft] = useState<Expression>();
    const valid = !validateSchema("DatasetSignatureInput", value).length;
    const current = valid ? summary(value) : tx("Signature invalid");
    const summaryRef = useRef<HTMLSpanElement>(null);
    const [tooltip, setTooltip] = useState<string | null>(null);
    // Focus returns here after Apply. Avoid covering the confirmation with a duplicate tooltip.
    useLayoutEffect(() => {
        const node = summaryRef.current;
        if (!node) return;
        const measure = () => setTooltip(node.scrollWidth > node.clientWidth ? current : null);
        const observer = new ResizeObserver(measure);
        observer.observe(node);
        measure();
        return () => observer.disconnect();
    }, [current]);
    const [applied, setApplied] = useState(false);
    useEffect(() => {
        if (!applied) return;
        const timer = window.setTimeout(() => setApplied(false), 4000);
        return () => window.clearTimeout(timer);
    }, [applied]);
    const id = useId();
    const edit = tx("Edit signature input");
    const changed = !!draft && JSON.stringify(value) !== JSON.stringify(draft);
    const issue =
        draft &&
        (!withinBudget(draft)
            ? tx("Signature limits")
            : (inputIssue(draft) ??
              (validateSchema("DatasetSignatureInput", draft).length ? tx("Signature incomplete") : undefined)));
    return (
        <div
            className="vq-signature-summary"
            data-complex={valid && (value.op === "JOIN" || value.op === "SORTED_QUERY" || "input" in value)}
        >
            <Field
                htmlFor={id}
                required
                label={
                    <>
                        {tx("Signature input expression")}
                        <span role="status">
                            {applied && <StatusTag tone="success">{tx("Signature applied")}</StatusTag>}
                        </span>
                    </>
                }
            >
                <Tooltip side="bottom" content={tooltip}>
                    <Button
                        id={id}
                        className="vq-signature-trigger"
                        tone="secondary"
                        aria-label={edit}
                        aria-describedby={id + "-summary"}
                        aria-haspopup="dialog"
                        aria-expanded={!!draft}
                        disabled={readOnly}
                        onClick={() => {
                            setApplied(false);
                            setDraft(valid ? value : { op: "QUERY" });
                        }}
                    >
                        <svg width="16" height="16" aria-hidden="true">
                            <use href={`${icons}#braces`} />
                        </svg>
                        <span ref={summaryRef} id={id + "-summary"} className="vq-signature-value">
                            {current}
                        </span>
                        <span className="vq-signature-edit">
                            <svg width="16" height="16" aria-hidden="true">
                                <use href={`${icons}#edit`} />
                            </svg>
                            {tx("Signature edit")}
                        </span>
                    </Button>
                </Tooltip>
            </Field>
            <Sheet
                open={!!draft}
                resizable
                title={edit}
                onOpenChange={(open) => {
                    if (!open) setDraft(undefined);
                }}
            >
                {draft && (
                    <form
                        className="vq-signature-form"
                        onSubmit={(event) => {
                            event.preventDefault();
                            event.stopPropagation();
                            if (readOnly || issue || !changed) return;
                            onApply(draft as DatasetSignatureInput);
                            setApplied(true);
                            setDraft(undefined);
                        }}
                    >
                        <div className="vq-signature-editor">
                            <Operand label={tx("Signature source")} value={draft} change={setDraft} />
                        </div>
                        <div className="vq-signature-footer">
                            {issue ? (
                                <p role="alert">{issue}</p>
                            ) : (
                                <div className="vq-signature-preview">
                                    <strong>{tx("Signature preview")}</strong>
                                    <span aria-live="polite">{preview(draft)}</span>
                                </div>
                            )}
                            <DialogActions>
                                <span className="vq-field-hint">{tx("Signature apply hint")}</span>
                                <Button tone="secondary" onClick={() => setDraft(undefined)}>
                                    {tx("Cancel")}
                                </Button>
                                <Button type="submit" disabled={readOnly || !!issue || !changed}>
                                    {tx("Apply")}
                                </Button>
                            </DialogActions>
                        </div>
                    </form>
                )}
            </Sheet>
        </div>
    );
}
