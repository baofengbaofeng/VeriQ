import { Checkbox } from "@veriq/ui";
import type { StepPhase } from "../../../shared/recording-draft.js";
import { SourceControls, useSourcePage } from "./source-choices";
import { ChoiceControls, useWorkingChoices } from "./working-choices";
import { Button, useAppLocale, RecordingStepConfiguration, type RecordingVersionOption } from "@veriq/web/desktop";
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
    const revealed = useRef("");
    useEffect(() => {
        if (
            props.revealStepId &&
            props.revealStepId !== revealed.current &&
            props.steps.at(-1)?.step.id === props.revealStepId
        ) {
            revealed.current = props.revealStepId;
            page.view.revealLastPage();
        }
    }, [props.revealStepId, props.steps, page.view]);
    return (
        <>
            <RecordingStepList {...props} visibleIds={page.view.rows.map((row) => row.id)} />
            {props.steps.length > 0 && (
                <ChoiceControls state={page} label={phases[props.phase][language === "zh" ? 0 : 1]} />
            )}
        </>
    );
}

export function RecordingStepList({
    phase,
    steps,

    catalog,
    versions,
    update,
    propose,

    revealStepId,
    visibleIds,
}: StepListProps & { visibleIds: readonly string[] }) {
    const { language } = useAppLocale();
    const [opened, setOpened] = useState<Record<string, boolean>>({});
    const targets = useWorkingChoices(
        useMemo(() => catalog?.document.elements.map(({ key: id }) => ({ id, label: id })) ?? [], [catalog]),
        !!catalog && steps.some((item) => requiresTarget(item.step)),
    );
    const reveal = useCallback((element: HTMLDetailsElement | null) => {
        if (!element) return;
        element.open = true;
        element.querySelector("summary")?.focus();
    }, []);
    function replace(id: string, updateItem: (item: DraftStep) => DraftStep) {
        update(steps.map((item) => (item.step.id === id ? updateItem(item) : item)));
    }
    const heading = useId();
    return (
        <section className="recording-phase" aria-labelledby={heading}>
            <div className="recording-phase-header">
                <h3 id={heading}>{phases[phase][language === "zh" ? 0 : 1]}</h3>
                <Button
                    tone="secondary"
                    type="button"
                    disabled={steps.length >= 500}
                    onClick={() =>
                        update([...steps, { step: { id: `step_${crypto.randomUUID()}`, action: "goto", path: "/" } }])
                    }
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
                            {index + 1}. {step.action}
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
                                    onClick={() => replace(step.id, (current) => ({ ...current, step: editable }))}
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
                                    update(reordered);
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
                                    update(reordered);
                                }}
                            >
                                {language === "zh" ? "下移" : "Move down"}
                            </Button>
                            <Button
                                tone="danger"
                                type="button"
                                onClick={() => update(steps.filter(({ step: candidate }) => candidate.id !== step.id))}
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
    const pages = useSourcePage({ ...selector, field: "pages" });
    const afterPages = useSourcePage({ ...selector, field: "afterPages" });
    const assertions = step.afterAssertions ?? [];
    const needsRequests = assertions.some((a) => a.type.startsWith("request"));
    const needsResponses = assertions.some((a) => a.type.startsWith("response") || a.type === "httpStatus");
    const needsSources = !!step.extract?.length || assertions.some((a) => a.type === "duration");
    const network = useSourcePage({ ...selector, field: "network" });
    const requests = useSourcePage({ ...selector, field: "requests" }, undefined, needsRequests);
    const responses = useSourcePage({ ...selector, field: "responses" }, undefined, needsResponses);
    const sources = useSourcePage({ ...selector, field: "sources" }, undefined, needsSources);
    const locators = useSourcePage({ ...selector, field: "stepLocators" }, undefined, !!item.recording);
    const ids = (page: typeof pages) => page.data?.items.map((row) => row.id) ?? [];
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
                step={step}
                versions={versions}
                preceding={[]}
                bindings={ids(bindings)}
                recordingPages={{
                    before: ids(pages),
                    after: ids(afterPages),
                    network: ids(network),
                    sources: { both: ids(sources), request: ids(requests), response: ids(responses) },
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
