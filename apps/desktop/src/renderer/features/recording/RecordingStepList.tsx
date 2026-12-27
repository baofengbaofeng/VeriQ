import { Checkbox } from "@veriq/ui";
import type { StepPhase } from "../../../shared/recording-draft.js";
import { SourceControls, useSourcePage } from "./source-choices";
import { ChoiceControls, useWorkingChoices } from "./working-choices";
import { Button, tx, useAppLocale, RecordingStepConfiguration, type RecordingVersionOption } from "@veriq/web/desktop";
import type { LocatorV1 } from "@veriq/contracts";
import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import {
    editRecordingStep,
    editorStep,
    missingFillValue,
    requiresTarget,
    type CatalogVersion,
    type DraftStep,
} from "./draft-model";

const phases: Record<StepPhase, readonly [string, string]> = {
    prepare: ["准备", "Prepare"],
    steps: ["操作", "Actions"],
    SUCCESS: ["成功后清理", "Cleanup after success"],
    FAILURE: ["失败后清理", "Cleanup after failure"],
    CANCELLED: ["取消后清理", "Cleanup after cancellation"],
};

interface StepListProps {
    phase: StepPhase;
    steps: DraftStep[];

    catalog: CatalogVersion | undefined;
    versions: RecordingVersionOption[];
    update(items: DraftStep[]): void;
    propose(locator: LocatorV1): void;

    revealStepId?: string;
}

export function PagedRecordingStepList(props: StepListProps) {
    const { language } = useAppLocale();
    const page = useWorkingChoices(
        useMemo(
            () =>
                props.steps.map((entry, index) => ({
                    id: entry.step.id,
                    label: [
                        index + 1,
                        entry.step.action,
                        tx(`Case action ${entry.step.action}`),
                        entry.note,
                        entry.disabled ? (language === "zh" ? "已停用" : "disabled") : "",
                    ]
                        .filter(Boolean)
                        .join(" "),
                })),
            [props.steps, language],
        ),
        props.steps.length > 0,
    );
    const [pendingStep, setPendingStep] = useState("");
    const revealed = useRef("");
    useEffect(() => {
        if (
            props.revealStepId &&
            props.revealStepId !== revealed.current &&
            props.steps.at(-1)?.step.id === props.revealStepId
        ) {
            revealed.current = props.revealStepId;
            setPendingStep(props.revealStepId);
            page.view.revealLastPage();
        }
    }, [props.revealStepId, props.steps, page.view]);
    return (
        <>
            <RecordingStepList
                {...props}
                visibleIds={page.view.rows.map((row) => row.id)}
                revealStepId={pendingStep}
                setPendingStep={setPendingStep}
                append={(id) => {
                    props.update([...props.steps, { step: { id, action: "goto", path: "/" } }]);
                    setPendingStep(id);
                    page.view.revealLastPage();
                }}
                move={(id, destination, reordered) => {
                    props.update(reordered);
                    setPendingStep(id);
                    if (!page.view.search) page.view.setPage(Math.floor(destination / page.view.pageSize) + 1);
                }}
            />
            {props.steps.length > 0 && (
                <ChoiceControls state={page} label={phases[props.phase][language === "zh" ? 0 : 1]} />
            )}
        </>
    );
}

function RecordingStepList({
    phase,
    steps,

    catalog,
    versions,
    update,
    propose,

    revealStepId,
    visibleIds,
    setPendingStep,
    append,
    move,
}: StepListProps & {
    visibleIds: readonly string[];
    setPendingStep(id: string): void;
    append(id: string): void;
    move(id: string, destination: number, reordered: DraftStep[]): void;
}) {
    const { language } = useAppLocale();
    const [opened, setOpened] = useState<Record<string, boolean>>({});
    const targets = useWorkingChoices(
        useMemo(() => catalog?.document.elements.map(({ key: id }) => ({ id, label: id })) ?? [], [catalog]),
        !!catalog && steps.some((item) => requiresTarget(item.step)),
    );
    const addButton = useRef<HTMLButtonElement>(null);
    const reveal = useCallback(
        (element: HTMLDetailsElement | null) => {
            if (!element) return;
            element.open = true;
            element.querySelector("summary")?.focus();
            setPendingStep("");
        },
        [setPendingStep],
    );
    function replace(id: string, updateItem: (item: DraftStep) => DraftStep) {
        update(steps.map((item) => (item.step.id === id ? updateItem(item) : item)));
    }
    const heading = useId();
    return (
        <section className="recording-phase" aria-labelledby={heading}>
            <div className="recording-phase-header">
                <h3 id={heading}>{phases[phase][language === "zh" ? 0 : 1]}</h3>
                <Button
                    ref={addButton}
                    tone="secondary"
                    type="button"
                    disabled={steps.length >= 500}
                    onClick={() => append(`step_${crypto.randomUUID()}`)}
                >
                    {language === "zh" ? "添加步骤" : "Add step"}
                </Button>
            </div>
            {catalog && steps.some((item) => requiresTarget(item.step)) && (
                <ChoiceControls state={targets} label={language === "zh" ? "目录元素" : "Catalog elements"} />
            )}
            {visibleIds.map((id) => {
                const index = steps.findIndex((entry) => entry.step.id === id);
                const item = steps[index];
                if (!item) return null;
                const { step, target } = item;
                const editable = editorStep(step);
                return (
                    <details
                        key={step.id}
                        onToggle={(event) => {
                            const open = event.currentTarget.open;
                            setOpened((previous) =>
                                previous[step.id] === open ? previous : { ...previous, [step.id]: open },
                            );
                        }}
                        ref={step.id === revealStepId ? reveal : undefined}
                        data-testid={`recording-step-${step.id}`}
                        className="recording-step"
                    >
                        <summary>
                            {index + 1}. {tx(`Case action ${step.action}`)}
                            {missingFillValue(step) &&
                                (language === "zh" ? " · 待补业务值" : " · Business value required")}
                            {item.disabled ? (language === "zh" ? " · 已停用" : " · disabled") : ""}
                            {item.note ? ` · ${item.note}` : ""}
                        </summary>
                        <label>
                            <Checkbox
                                checked={!item.disabled}
                                onChange={(event) =>
                                    replace(step.id, (current) => ({ ...current, disabled: !event.target.checked }))
                                }
                            />
                            {language === "zh" ? "启用" : "Enabled"}
                        </label>
                        <label>
                            {language === "zh" ? "备注" : "Note"}
                            <input
                                maxLength={160}
                                value={item.note ?? ""}
                                onChange={(event) =>
                                    replace(step.id, (current) => ({ ...current, note: event.target.value }))
                                }
                            />
                        </label>
                        {requiresTarget(step) && (
                            <label>
                                {language === "zh" ? "确认目录元素" : "Confirm catalog element"}
                                <select
                                    value={target?.catalogVersionId === catalog?.versionId ? (target?.key ?? "") : ""}
                                    onChange={(event) => {
                                        const key = event.target.value;
                                        replace(step.id, (current) => {
                                            const { target: _previous, ...rest } = current;
                                            return key && catalog
                                                ? { ...rest, target: { key, catalogVersionId: catalog.versionId } }
                                                : rest;
                                        });
                                    }}
                                >
                                    <option value="">
                                        {language === "zh" ? "从唯一候选匹配" : "Match unique recorded locator"}
                                    </option>
                                    {target?.key &&
                                        target.catalogVersionId === catalog?.versionId &&
                                        !targets.view.rows.some((row) => row.id === target.key) && (
                                            <option value={target.key}>{target.key}</option>
                                        )}
                                    {targets.view.rows.map(({ id: key }) => (
                                        <option key={key} value={key}>
                                            {key}
                                        </option>
                                    ))}
                                </select>
                            </label>
                        )}
                        {opened[step.id] && (
                            <StepOptions
                                phase={phase}
                                item={item}
                                versions={versions}
                                propose={propose}
                                onChange={(next) => {
                                    if (JSON.stringify(next) !== JSON.stringify(editable))
                                        replace(step.id, (current) => ({
                                            ...current,
                                            step: editRecordingStep(current.step, JSON.parse(JSON.stringify(next))),
                                        }));
                                }}
                            />
                        )}
                        <div className="header-actions">
                            {missingFillValue(step) && (
                                <Button
                                    tone="secondary"
                                    type="button"
                                    onClick={() => {
                                        replace(step.id, (current) => ({ ...current, step: editable }));
                                        setPendingStep(step.id);
                                    }}
                                >
                                    {language === "zh" ? "将业务值设为空字符串" : "Use empty string"}
                                </Button>
                            )}
                            <Button
                                tone="secondary"
                                type="button"
                                disabled={index === 0}
                                onClick={() => {
                                    const reordered = steps.slice();
                                    reordered.splice(index - 1, 2, item, ...reordered.slice(index - 1, index));
                                    move(step.id, index - 1, reordered);
                                }}
                            >
                                {language === "zh" ? "上移" : "Move up"}
                            </Button>
                            <Button
                                tone="secondary"
                                type="button"
                                disabled={index === steps.length - 1}
                                onClick={() => {
                                    const reordered = steps.slice();
                                    const following = reordered[index + 1];
                                    if (following) reordered.splice(index, 2, following, item);
                                    move(step.id, index + 1, reordered);
                                }}
                            >
                                {language === "zh" ? "下移" : "Move down"}
                            </Button>
                            <Button
                                tone="danger"
                                type="button"
                                onClick={(event) => {
                                    const row = event.currentTarget.closest("details");
                                    const next =
                                        row?.nextElementSibling?.querySelector("summary") ??
                                        row?.previousElementSibling?.querySelector("summary");
                                    (next ?? addButton.current)?.focus();
                                    update(steps.filter(({ step: candidate }) => candidate.id !== step.id));
                                }}
                            >
                                {language === "zh" ? "移除" : "Remove"}
                            </Button>
                        </div>
                    </details>
                );
            })}
        </section>
    );
}

/**
 * An expanded step submits only the current phase and stable identifier to query pages, bindings, and locators; a
 * collapsed step creates no query and shows no full candidate set.
 */
function StepOptions({
    phase,
    item,
    versions,
    propose,
    onChange,
}: {
    phase: StepPhase;
    item: DraftStep;
    versions: RecordingVersionOption[];
    propose: (locator: LocatorV1) => void;
    onChange: (value: ReturnType<typeof editorStep>) => void;
}) {
    const { language } = useAppLocale();
    const step = editorStep(item.step),
        selector = { phase, stepId: step.id };
    const binds = ["fill", "press", "selectOption"].includes(step.action);
    const bindings = useSourcePage({ field: "bindings" }, undefined, binds);
    const assertions = step.afterAssertions ?? [];
    const pageKeys = (rows: typeof assertions) => rows.map((a) => ("pageKey" in a ? a.pageKey : undefined));
    const pages = useSourcePage({ ...selector, field: "pages" }, undefined, true, [
        "pageKey" in step ? step.pageKey : undefined,
        ...pageKeys(step.beforeAssertions ?? []),
    ]);
    const afterPages = useSourcePage({ ...selector, field: "afterPages" }, undefined, true, pageKeys(assertions));
    const selected: Record<"requests" | "responses" | "sources", (string | undefined)[]> = {
        requests: [],
        responses: [],
        sources: step.extract?.map((item) => item.source) ?? [],
    };
    for (const rule of assertions) {
        const source = "source" in rule ? rule.source : undefined;
        if (rule.type.startsWith("request")) selected.requests.push(source);
        if (rule.type.startsWith("response") || rule.type === "httpStatus") selected.responses.push(source);
        if (rule.type === "duration") selected.sources.push(source);
    }
    const network = useSourcePage({ ...selector, field: "network" });
    const needsRequests = selected.requests.length > 0;
    const needsResponses = selected.responses.length > 0;
    const needsSources = selected.sources.length > 0;
    const requests = useSourcePage({ ...selector, field: "requests" }, undefined, needsRequests, selected.requests);
    const responses = useSourcePage({ ...selector, field: "responses" }, undefined, needsResponses, selected.responses);
    const sources = useSourcePage({ ...selector, field: "sources" }, undefined, needsSources, selected.sources);
    const locators = useSourcePage({ ...selector, field: "stepLocators" }, undefined, !!item.recording);
    return (
        <div className="recording-step-fields">
            {item.recording && (
                <>
                    {(locators.data?.items ?? []).map((row) => (
                        <p key={row.id}>
                            {row.label}
                            {!row.disabled && (
                                <Button
                                    tone="secondary"
                                    type="button"
                                    onClick={() => {
                                        const candidate = item.recording?.candidates[Number(row.id)];
                                        if (candidate) propose(candidate.locator);
                                    }}
                                >
                                    {language === "zh" ? "加入目录草稿" : "Add to catalog draft"}
                                </Button>
                            )}
                        </p>
                    ))}
                    <SourceControls page={locators} label={language === "zh" ? "步骤定位候选" : "Step locators"} />
                </>
            )}
            <RecordingStepConfiguration
                key={step.action}
                step={step}
                versions={versions}
                preceding={[]}
                bindings={bindings.optionIds}
                optionChecks={[pages, afterPages, sources, requests, responses]}
                recordingPages={{
                    before: pages.optionIds,
                    after: afterPages.optionIds,
                    network: network.optionIds,
                    sources: { both: sources.optionIds, request: requests.optionIds, response: responses.optionIds },
                }}
                onChange={onChange}
            />
            {binds && <SourceControls page={bindings} label={language === "zh" ? "冻结字段" : "Frozen fields"} />}
            <SourceControls
                page={pages}
                label={language === "zh" ? "动作与前置断言页面" : "Action and before-assertion pages"}
            />
            <SourceControls page={afterPages} label={language === "zh" ? "后置断言页面" : "After-assertion pages"} />
            {needsRequests && (
                <SourceControls page={requests} label={language === "zh" ? "请求观测来源" : "Request sources"} />
            )}
            {needsResponses && (
                <SourceControls page={responses} label={language === "zh" ? "响应观测来源" : "Response sources"} />
            )}
            {needsSources && (
                <SourceControls page={sources} label={language === "zh" ? "网络观测来源" : "Network sources"} />
            )}
        </div>
    );
}
