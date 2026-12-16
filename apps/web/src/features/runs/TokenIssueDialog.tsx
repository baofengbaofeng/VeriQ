import { AuthorizedPlanTable, RequiredChoices } from "./PlanChoices";
import { DialogActions } from "@veriq/ui";
import { tx } from "../../i18n/locale";
import { useState } from "react";
import type { PlatformComponents } from "@veriq/contracts";
import { request } from "../../transport/api";
import { Button } from "../../components/Button";
import { Sheet } from "../../components/Sheet";
import { Field } from "../../components/Field";
import { FilterMultiSelect } from "../../components/CollectionFilterFields";
import { Select, SelectItem } from "../../components/Select";
import { useAction } from "../../components/ui";

type S = PlatformComponents["schemas"];
export function TokenIssueDialog({
    workspace,
    account,
    signal,
    executionOnly,
    canIssueExecution,
    open,
    setIssueOpen,
    issueTokenTrigger,
    refetch,
    setDelivery,
}: {
    workspace: string;
    account: string;
    signal: AbortSignal;
    executionOnly: boolean;
    canIssueExecution: boolean;
    open: boolean;
    setIssueOpen: (open: boolean) => void;
    issueTokenTrigger: React.RefObject<HTMLButtonElement>;
    refetch: () => Promise<unknown>;
    setDelivery: React.Dispatch<React.SetStateAction<{ id: string; secret: string; visible: boolean } | undefined>>;
}) {
    const base = "/workspaces/" + workspace + "/service-accounts";
    const { busy, submit: act } = useAction();
    const [purpose, setPurpose] = useState<"EXECUTION" | "RUNTIME_ENROLLMENT">(
            canIssueExecution ? "EXECUTION" : "RUNTIME_ENROLLMENT",
        ),
        [scopes, setScopes] = useState<string[]>(["trigger", "read", "cancel"]),
        [planIds, setPlanIds] = useState<string[]>([]);
    const purposes = canIssueExecution ? ["EXECUTION", "RUNTIME_ENROLLMENT"] : ["RUNTIME_ENROLLMENT"];
    const [issueErrors, setIssueErrors] = useState({ operations: false, plans: false });
    const clearIssueError = (key: keyof typeof issueErrors) =>
        setIssueErrors((current) => (current[key] ? { ...current, [key]: false } : current));
    const operationChoices = ["trigger", "read", "cancel"].map(
        (operation) => [operation, tx(`Token scope: ${operation}`)] as const,
    );
    const expiryHint =
        purpose === "RUNTIME_ENROLLMENT"
            ? tx("10 分钟内一次登记 / One enrollment within 10 minutes")
            : tx("有效期 24 小时，可立即吊销 / Expires in 24 hours; revocable");
    const purposeHint =
        purpose === "RUNTIME_ENROLLMENT"
            ? `${tx("Select the permitted use before issuing a token.")} ${expiryHint}`
            : tx("Token purpose and validity hint");
    return (
        <Sheet
            title={tx("签发令牌 / Issue token")}
            open={open}
            size="narrow"
            resizable
            fallbackFocus={issueTokenTrigger}
            onOpenChange={(open) => !busy && setIssueOpen(open)}
            onAfterClose={() => setDelivery((current) => (current ? { ...current, visible: true } : current))}
        >
            <form
                className="vq-plan-section vq-plan-editor"
                onSubmit={(e) => {
                    e.preventDefault();
                    if (purpose === "EXECUTION" && !canIssueExecution) return;
                    const invalid = {
                        operations: purpose !== "RUNTIME_ENROLLMENT" && !scopes.length,
                        plans: purpose === "EXECUTION" && !planIds.length,
                    };
                    setIssueErrors(invalid);
                    if (invalid.operations || invalid.plans) return;
                    void act(
                        async (complete) => {
                            const { id, token } = await request<S["ServiceTokenDTO"]>(
                                base + "/" + account + "/tokens",
                                "POST",
                                {
                                    purpose,
                                    ...(purpose !== "RUNTIME_ENROLLMENT" ? { operations: scopes } : {}),
                                    ...(purpose === "EXECUTION" ? { planIds: planIds } : {}),
                                },
                                signal,
                            );
                            if (signal.aborted) return;
                            // The shared receipt is associated only with the token ID; the secret
                            // delivered for the first time is held in local delivery state. After
                            // confirmation, expose the stored one-time value by the current token ID.
                            setDelivery({ id, secret: token, visible: false });
                            complete("Service token issued.", () => {
                                if (signal.aborted) return;
                                setIssueOpen(false);
                            });
                            await refetch();
                        },
                        {
                            waitingFrom: (e.nativeEvent as SubmitEvent).submitter,
                            signal,
                            dismissible: false,
                        },
                    );
                }}
            >
                {!executionOnly && (
                    <Field label={tx("Token purpose")} hint={purposeHint} htmlFor="plan-token-purpose" required>
                        <Select
                            id="plan-token-purpose"
                            appearance="default-dropdown"
                            escapeClosesSelectOnly
                            required
                            disabled={busy}
                            value={purpose}
                            onValueChange={(next) => {
                                if (next === "RUNTIME_ENROLLMENT" || (next === "EXECUTION" && canIssueExecution))
                                    setPurpose(next);
                                setScopes([]);
                                setIssueErrors({ operations: false, plans: false });
                                setDelivery(undefined);
                            }}
                        >
                            {purposes.map((value) => (
                                <SelectItem key={value} value={value}>
                                    {tx(`Token purpose: ${value}`)}
                                </SelectItem>
                            ))}
                        </Select>
                    </Field>
                )}
                {executionOnly && <small className="vq-field-hint">{expiryHint}</small>}
                {purpose !== "RUNTIME_ENROLLMENT" && (
                    <Field
                        label={tx("操作 / Operations")}
                        hint={tx("Select one or more permitted operations.")}
                        htmlFor="plan-token-operations"
                        invalid={issueErrors.operations}
                        required
                    >
                        <FilterMultiSelect
                            id="plan-token-operations"
                            label={tx("操作 / Operations")}
                            placeholder={tx("Select token operations")}
                            choices={operationChoices}
                            value={scopes}
                            onChange={setScopes}
                            onFocus={() => clearIssueError("operations")}
                            disabled={busy}
                            portal
                            required
                        />
                    </Field>
                )}
                {purpose === "EXECUTION" && (
                    <RequiredChoices
                        label={tx("授权计划 / Allowed plans")}
                        hint={tx("Select one or more execution plans.")}
                        invalid={issueErrors.plans}
                        clearError={() => clearIssueError("plans")}
                        disabled={busy}
                    >
                        <small className="vq-field-hint">
                            {tx(
                                "服务仅能使用自己拥有或所有者共享到空间的设备。 / " +
                                    "Service-owned or explicitly Workspace-shared Runtimes only.",
                            )}
                        </small>
                        <AuthorizedPlanTable
                            workspace={workspace}
                            signal={signal}
                            selected={planIds}
                            onChange={setPlanIds}
                            disabled={busy}
                        />
                    </RequiredChoices>
                )}
                <DialogActions>
                    <Button size="regular" tone="secondary" disabled={busy} onClick={() => setIssueOpen(false)}>
                        {tx("Cancel")}
                    </Button>
                    <Button size="regular" type="submit" disabled={busy}>
                        {tx("签发令牌 / Issue token")}
                    </Button>
                </DialogActions>
            </form>
        </Sheet>
    );
}
