/**
 * The desktop window uses a local in-memory router to mount the same set of management forms. Employee profile and
 * member details are each verified through existing host operations, and every open holds its own query cache.
 */
import { useQuery } from "@tanstack/react-query";
import { MemoryRouter } from "react-router-dom";
import { Spinner } from "../../components/Spinner";
import { accountApi } from "../../features/accounts/adapters";
import { Auth } from "../../features/accounts/auth-context";
import { tx, useAppLocale } from "../../i18n/locale";
import type { ReportAdapter } from "../../features/reports/adapters";
import { PinnedFormWorkspace } from "../../features/workspaces/WorkspaceContext";
import { PinnedFormDirectory } from "../../features/workspaces/WorkspaceDirectory";
import { InlineFormRouter } from "./InlineFormRouter";
import type { WorkspaceFormReference } from "../../features/agent/forms/workspace-forms";
import { formDestination } from "./form-destination";

type Props = {
    employeeId: string;
    href: string;
    reference: WorkspaceFormReference;
    signal: AbortSignal;
    reports: ReportAdapter;
};

export function DesktopManagementForm(props: Props) {
    const { reference, signal, href } = props;
    const target = formDestination({ type: "OPEN_WORKSPACE_FORM", ...reference }, "desktop");
    if (signal.aborted || target?.platform !== "desktop" || target.tab !== "management" || target.href !== href)
        return null;
    return (
        <PinnedFormWorkspace selected={reference.workspaceId} signal={signal}>
            <DesktopFormIdentity {...props} />
        </PinnedFormWorkspace>
    );
}

/**
 * The host login summary is used only to compare the current employee identity; role and account state both come from
 * the current employee profile. When the identity is invalid or the response does not match, the domain page is not
 * mounted.
 */
function DesktopFormIdentity({ employeeId, href, reference, signal, reports }: Props) {
    const { language } = useAppLocale();
    const account = useQuery({
        queryKey: ["agent-form-employee", employeeId],
        queryFn: ({ signal: querySignal }) => accountApi.account(AbortSignal.any([querySignal, signal])),
    });
    if (signal.aborted) return null;
    if (account.isPending) return <Spinner label={tx("Loading VeriQ…")} />;
    if (!account.isSuccess || !account.data || account.data.id !== employeeId || account.data.disabled)
        return (
            <p role="alert">
                {language === "zh" ? "无法验证当前员工身份。" : "Unable to verify the current employee."}
            </p>
        );
    return (
        <Auth.Provider
            value={{
                user: account.data,
                refresh: async () => {
                    await account.refetch();
                },
                setupComplete: () => {},
            }}
        >
            <PinnedFormDirectory id={reference.workspaceId} signal={signal}>
                <MemoryRouter>
                    <InlineFormRouter href={href} reference={reference} signal={signal} nativeReportAdapter={reports} />
                </MemoryRouter>
            </PinnedFormDirectory>
        </Auth.Provider>
    );
}
