import { pendingRequest, startRequest } from "../../lib/request-intent";
import { requirePresent } from "@veriq/contracts/required";
import { useContext } from "react";
import type { PlatformComponents } from "@veriq/contracts";
import { Auth } from "../accounts/auth-context";
import { request } from "../../transport/api";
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
    act: ReturnType<typeof useAction>["submit"],
    onReceipt: (result: S["TriggerReceipt"]) => void,
) {
    const { user } = useContext(Auth);
    const account = requirePresent(user).id;
    const target = (plan: Plan) => workspace + "/" + plan.id;
    const pending = (plan: Plan) => pendingRequest(account, target(plan));
    const trigger = (plan: Plan, waitingFrom: HTMLElement) =>
        act(
            async (complete) => {
                const intent = startRequest(account, target(plan), plan.revision);
                const result = await request<S["TriggerReceipt"]>(
                    `/workspaces/${workspace}/execution-plans/${plan.id}/trigger`,
                    "POST",
                    {},
                    signal,
                    { "Idempotency-Key": intent.key },
                );
                if (signal.aborted) return;
                if (!result?.runId || !Object.hasOwn(TRIGGER_MESSAGES, result.decision))
                    throw new Error("INVALID_TRIGGER_RECEIPT");
                intent.finish();
                complete(TRIGGER_MESSAGES[result.decision], () => onReceipt(result));
            },
            { waitingFrom, signal },
        );
    return { pending, trigger };
}
