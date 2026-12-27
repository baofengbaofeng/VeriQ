import { pendingRequest, startRequest } from "../../lib/request-intent";
import { requirePresent } from "@veriq/contracts/required";
import { useContext, useEffect, useState } from "react";
import type { PlatformComponents } from "@veriq/contracts";
import { tx } from "../../i18n/locale";
import { Auth } from "../accounts/auth-context";
import { uploadStepFile, type StepManifest, type StepFileReplacement } from "../../transport/step-files";
import { request, ApiError } from "../../transport/api";
import type { useAction } from "../../components/ui";

type S = PlatformComponents["schemas"];
type Plan = S["ExecutionPlanDTO"];
// The trigger API's receipt says how this submission was handled; the result wording does not misreport enqueue,
// reuse, or skip as actual execution completion.
const TRIGGER_MESSAGES = {
    ENQUEUED: "Run enqueued.",
    REUSED: "Existing run reused.",
    SKIPPED: "Run trigger skipped.",
} satisfies Record<S["TriggerReceipt"]["decision"], string>;

export function usePlanTrigger(
    workspace: string,
    signal: AbortSignal,
    canExecute: boolean,
    act: ReturnType<typeof useAction>["submit"],
    onReceipt: (result: S["TriggerReceipt"]) => void,
) {
    const { user } = useContext(Auth);
    const account = requirePresent(user).id;
    const target = (plan: Plan) => workspace + "/" + plan.id;
    const pending = (plan: Plan) => pendingRequest(account, target(plan));
    const [selection, setSelection] = useState<{ plan: Plan; files: StepManifest; trigger: HTMLElement }>();
    // A defaults request can settle after the directory has revoked execution access.
    useEffect(() => {
        if (!canExecute && selection) setSelection(undefined);
    }, [canExecute, selection]);
    const trigger = (plan: Plan, waitingFrom: HTMLElement, replacements?: Map<string, StepFileReplacement>) =>
        act(
            async (complete) => {
                const url = `/workspaces/${workspace}/execution-plans/${plan.id}`;
                const retry = pending(plan);
                if (!retry && !replacements) {
                    const defaults = await request<{ revision: number; files: StepManifest }>(
                        url + "/step-files",
                        "GET",
                        undefined,
                        signal,
                    );
                    signal.throwIfAborted();
                    if (defaults.revision !== plan.revision)
                        throw new ApiError("PLAN_REVISION_CONFLICT", tx("Refresh the plan and try again."), 409, "");
                    if (Object.keys(defaults.files).length) {
                        setSelection({ plan, files: defaults.files, trigger: waitingFrom });
                        return;
                    }
                }
                const overrides = [];
                if (!retry && replacements) {
                    for (const [defaultId, file] of replacements) {
                        const versionId =
                            "id" in file ? file.id : (await uploadStepFile(workspace, file, signal)).versionId;
                        overrides.push({ defaultId, versionId });
                    }
                }
                signal.throwIfAborted();
                const intent = startRequest(account, target(plan), plan.revision, replacements ? overrides : undefined);
                const result = await request<S["TriggerReceipt"]>(
                    `/workspaces/${workspace}/execution-plans/${plan.id}/trigger`,
                    "POST",
                    intent.fileOverrides ? { revision: intent.revision, fileOverrides: intent.fileOverrides } : {},
                    signal,
                    { "Idempotency-Key": intent.key },
                ).catch((error: unknown) => {
                    if (error instanceof ApiError && [400, 403, 404, 409, 422].includes(error.status)) intent.finish();
                    else setSelection(undefined);
                    throw error;
                });
                if (signal.aborted) return;
                if (!result?.runId || !Object.hasOwn(TRIGGER_MESSAGES, result.decision))
                    throw new Error("INVALID_TRIGGER_RECEIPT");
                setSelection(undefined);
                intent.finish();
                complete(TRIGGER_MESSAGES[result.decision], () => onReceipt(result));
            },
            { waitingFrom, signal },
        );
    return { pending, trigger, selection, closeSelection: () => setSelection(undefined) };
}
