import { PageLoading } from "../../components/PageLoading";
import { Tooltip } from "../../components/Tooltip";
import { useTableTimestamp } from "../../i18n/display-time-zone";
import { TableActionCell, TableActionHeader } from "../../components/TableActions";
import { ActionDialog } from "../../components/ActionDialog";
import { useCollectionPage } from "../../components/collection-page";
/**
 * The account page shows the current account profile and session summary and supports revoking other sessions
 * after confirmation; switching accounts immediately clears the list and cancels unfinished requests.
 */

import { tx, useAppLocale } from "../../i18n/locale";
import { useState, useContext, useLayoutEffect, useRef } from "react";
import { Navigate } from "react-router-dom";
import { PersonalSkills } from "../agent/SkillLibrary";
import { accountApi, type AccountSessions } from "./adapters";
import { ApiError } from "../../transport/api";
import { Avatar, Button } from "../../components";
import { Auth } from "./auth-context";
import adminIcons from "../../styles/admin-icons.svg?no-inline";
import { Notice, Field, useAction, values } from "../../components/ui";
import { TableViewport, Table, TableStateCell, DataTable, TableBody } from "../../components/table-view";
import { ConfirmDialog } from "../../i18n/locale-ui";
import { FormDialog } from "../../components/FormDialog";
import "./account-management.css";

type AccountSession = AccountSessions["items"][number];
const noSessions: AccountSessions["items"] = [];
const sessionRevokeClass = "vq-icon-button vq-danger vq-account-session-revoke";
const browserNames: Record<NonNullable<AccountSession["browser"]>, string> = {
    CHROME: "Chrome",
    CHROMIUM: "Chromium",
    EDGE: "Microsoft Edge",
    FIREFOX: "Firefox",
    SAFARI: "Safari",
    OPERA: "Opera",
    OTHER: "Other browser",
};
const systemNames: Record<NonNullable<AccountSession["operatingSystem"]>, string> = {
    WINDOWS: "Windows",
    MACOS: "macOS",
    LINUX: "Linux",
    IOS: "iOS",
    ANDROID: "Android",
    CHROMEOS: "ChromeOS",
    OTHER: "Other operating system",
};

/**
 * The table and download share the device name and available versions returned by the server.
 */
function sessionDevice(session: AccountSession) {
    const browser =
        session.browser &&
        `${tx(browserNames[session.browser])}${session.browserVersion ? ` ${session.browserVersion}` : ""}`;
    const system =
        session.operatingSystem &&
        tx(systemNames[session.operatingSystem]) +
            (session.operatingSystemVersion ? ` ${session.operatingSystemVersion}` : "");
    return [browser, system].filter(Boolean).join(" / ");
}

const sessionLabel = (session: AccountSession) => tx(session.current ? "This session" : "Other session");

/**
 * Session details and writes are owned by the current account. Revoking a single session only refreshes the list;
 * only changing the password or revoking all sessions re-probes the current authenticated identity.
 */
export function Account() {
    const timestamp = useTableTimestamp();
    useAppLocale();
    const { user, refresh } = useContext(Auth),
        a = useAction();
    const [showPassword, setShowPassword] = useState(false);
    const [revokeOpen, setRevokeOpen] = useState(false);
    const userId = user?.id;
    const owner = useRef<{ userId?: string; request: number; controller: AbortController }>();
    const timeText = (value?: string) => (value ? timestamp(value) : undefined);
    const sessionTime = (value?: string) => (value ? <time dateTime={value}>{timeText(value)}</time> : null);
    const collection = useCollectionPage({
        sorting: {
            table: "sessions",
            fields: { createdAt: tx("Signed in"), lastActiveAt: tx("Recent activity"), expiresAt: tx("Expires") },
        },
        queryKey: ["account-sessions", userId],
        enabled: !!userId,
        queryFn: ({ pageParam, signal }) => accountApi.sessions(pageParam, signal),
    });
    const sessions = collection.isSuccess ? collection.data.items : undefined;
    const sessionTable = { ...collection.view, rows: sessions ?? noSessions };
    const sessionReadFailed = collection.isError;
    const loadSessions = async () => {
        await collection.refetch();
    };
    /**
     * On identity change, abort the previous account's paged requests during the layout phase and clear the
     * results; local filtering and page-size changes do not refetch the session summary.
     */
    useLayoutEffect(() => {
        const controller = new AbortController();
        owner.current = { userId, controller, request: 0 };
        return () => controller.abort();
    }, [userId]);
    /**
     * Removes the row only when the server confirms the revocation or reports that the target no longer exists.
     * Read retries are reported separately so a refresh failure is not mistaken for a revocation failure.
     */
    function revokeSession(target: AccountSession, trigger: HTMLButtonElement | null) {
        const active = owner.current;
        if (!trigger || !active || active.userId !== userId || target.current || a.busy) return;
        const signal = active.controller.signal;
        if (signal.aborted) return;
        active.request++;
        const current = () => owner.current === active && !signal.aborted;
        void a.submit(
            async (complete) => {
                try {
                    await accountApi.revokeSession(target.id, signal);
                } catch (error) {
                    if (
                        current() &&
                        error instanceof ApiError &&
                        error.status === 404 &&
                        error.code === "SESSION_NOT_FOUND"
                    ) {
                        await loadSessions();
                    }
                    throw error;
                }
                if (!current()) return;

                complete("Session revoked.");
                await loadSessions();
            },
            { waitingFrom: trigger, signal },
        );
    }

    if (!user) return <Navigate to="/login" />;
    return (
        <section className="vq-account">
            <PageLoading pending={collection.isPending} initialOnly />
            <h1 className="vq-visually-hidden" tabIndex={-1}>
                {tx("Profile")}
            </h1>
            <PersonalSkills>
                <div className="vq-profile">
                    <section className="vq-profile-card vq-profile-summary">
                        <Avatar name={user.displayName} size={80} />
                        <div className="vq-profile-meta">
                            <h3>{user.displayName}</h3>
                            <p>{user.systemAdmin ? tx("System administrator") : tx("User")}</p>
                        </div>
                        <button
                            type="button"
                            className="vq-profile-edit"
                            aria-haspopup="dialog"
                            onClick={() => setShowPassword(!showPassword)}
                        >
                            <svg aria-hidden="true" width="18" height="18">
                                <use href={`${adminIcons}#edit`} />
                            </svg>
                            {tx("Change password")}
                        </button>
                    </section>
                    <section className="vq-profile-card">
                        <h3>{tx("Personal information")}</h3>
                        <dl>
                            <div>
                                <dt>{tx("Display name")}</dt>
                                <dd>{user.displayName}</dd>
                            </div>
                            <div>
                                <dt>{tx("Email")}</dt>
                                <dd>{user.email}</dd>
                            </div>
                            <div>
                                <dt>{tx("Permission")}</dt>
                                <dd>{user.systemAdmin ? tx("System administrator") : tx("User")}</dd>
                            </div>
                        </dl>
                    </section>
                    <FormDialog
                        open={showPassword}
                        onOpenChange={setShowPassword}
                        title={tx("Change password")}
                        description={tx("After changing your password, sign in again with the new password.")}
                        busy={a.busy}
                    >
                        <form
                            className="vq-password-form"
                            onSubmit={(e) => {
                                const v = values(e);
                                const submitter = (e.nativeEvent as SubmitEvent).submitter;
                                void a.submit(
                                    async (complete) => {
                                        await accountApi.password({
                                            currentPassword: v.currentPassword,
                                            newPassword: v.newPassword,
                                        });
                                        complete(
                                            "Password updated. Your previous sessions have been revoked. " +
                                                "Sign in with your new password.",
                                        );
                                        await refresh();
                                    },
                                    { waitingFrom: submitter, dismissible: false },
                                );
                            }}
                        >
                            <Field
                                name="currentPassword"
                                label={tx("Current password")}
                                type="password"
                                hint={tx("Current password guidance")}
                            />
                            <Field
                                name="newPassword"
                                label={tx("New password (at least 12 characters)")}
                                type="password"
                                minLength={12}
                                hint={tx("至少 12 个字符，建议混用字母、数字与符号。")}
                            />
                            <Button type="submit" size="regular" disabled={a.busy}>
                                {tx("Change password and sign out")}
                            </Button>
                        </form>
                    </FormDialog>
                    <section className="vq-profile-card">
                        <h3>{tx("Active sessions")}</h3>
                        <DataTable
                            label={tx("Active sessions")}
                            view={sessionTable}
                            searchLabel={tx("Search sessions")}
                            pageSizeLabel={tx("Sessions per page")}
                            pageSizes={[1, 5, 10, 20, 25, 50, 100]}
                            paginationLabel={tx("Session table pagination")}
                            busy={a.busy || !sessions || sessionReadFailed}
                            exportColumns={[
                                { label: tx("Session"), value: sessionLabel },
                                { label: tx("Browser / System"), value: sessionDevice },
                                { label: tx("Recent activity"), value: (session) => timeText(session.lastActiveAt) },
                                { label: tx("Signed in"), value: (session) => timeText(session.createdAt) },
                                { label: tx("Expires"), value: (session) => timeText(session.expiresAt) },
                            ]}
                            actions={
                                <Button
                                    size="regular"
                                    tone="danger"
                                    disabled={a.busy}
                                    onClick={() => setRevokeOpen(true)}
                                >
                                    {tx("Revoke all sessions and sign out")}
                                </Button>
                            }
                        >
                            {sessionReadFailed && (
                                <div className="vq-account-session-read-error">
                                    <Notice error="Sessions could not be loaded." />
                                    <Button tone="secondary" onClick={() => void a.run(loadSessions)} disabled={a.busy}>
                                        {tx("Retry sessions")}
                                    </Button>
                                </div>
                            )}
                            {(sessions || !sessionReadFailed) && (
                                <TableViewport>
                                    <Table
                                        appearance="standard"
                                        className="vq-account-sessions-table"
                                        aria-label={tx("Active sessions")}
                                    >
                                        <thead>
                                            <tr>
                                                <th scope="col">{tx("Session")}</th>
                                                <th scope="col">{tx("Browser / System")}</th>
                                                <th scope="col" className="vq-table-compact">
                                                    {tx("Recent activity")}
                                                </th>
                                                <th scope="col" className="vq-table-compact">
                                                    {tx("Signed in")}
                                                </th>
                                                <th scope="col" className="vq-table-compact">
                                                    {tx("Expires")}
                                                </th>
                                                <TableActionHeader scope="col" className="vq-account-session-action" />
                                            </tr>
                                        </thead>
                                        <TableBody
                                            columns={6}
                                            loading={!sessions && !sessionReadFailed}
                                            loadingLabel={tx("Loading sessions…")}
                                        >
                                            {sessionTable.filteredCount === 0 && (
                                                <tr>
                                                    <TableStateCell colSpan={6}>
                                                        {tx(
                                                            sessionTable.search
                                                                ? "No matching sessions."
                                                                : "No active sessions.",
                                                        )}
                                                    </TableStateCell>
                                                </tr>
                                            )}
                                            {sessionTable.rows.map((session) => (
                                                <tr key={session.id}>
                                                    <td>{sessionLabel(session)}</td>
                                                    <td>{sessionDevice(session)}</td>
                                                    <td>{sessionTime(session.lastActiveAt)}</td>
                                                    <td>{sessionTime(session.createdAt)}</td>
                                                    <td>{sessionTime(session.expiresAt)}</td>
                                                    <TableActionCell className="vq-account-session-action">
                                                        {session.current ? (
                                                            <Tooltip content={tx("This session")}>
                                                                <button
                                                                    type="button"
                                                                    className="vq-icon-button vq-account-session-current"
                                                                    disabled
                                                                    aria-label={tx("This session")}
                                                                >
                                                                    <svg
                                                                        aria-hidden="true"
                                                                        width="16"
                                                                        height="16"
                                                                        viewBox="0 0 24 24"
                                                                        fill="none"
                                                                    >
                                                                        <path
                                                                            d="M6 11h12v10H6zM8 11V7a4 4 0 0 1 8 0v4m-4 4v2"
                                                                            stroke="currentColor"
                                                                            strokeWidth="1.5"
                                                                            strokeLinecap="round"
                                                                            strokeLinejoin="round"
                                                                        />
                                                                    </svg>
                                                                </button>
                                                            </Tooltip>
                                                        ) : (
                                                            <ConfirmDialog
                                                                title="Revoke session"
                                                                trigger="Revoke session"
                                                                triggerClassName={sessionRevokeClass}
                                                                triggerIcon={
                                                                    <svg
                                                                        aria-hidden="true"
                                                                        width="16"
                                                                        height="16"
                                                                        viewBox="0 0 24 24"
                                                                        fill="none"
                                                                    >
                                                                        <path
                                                                            d="M9 21H5V3h4M9 12h12M17 8l4 4-4 4"
                                                                            stroke="currentColor"
                                                                            strokeWidth="1.5"
                                                                            strokeLinecap="round"
                                                                            strokeLinejoin="round"
                                                                        />
                                                                    </svg>
                                                                }
                                                                confirmClassName="vq-danger"
                                                                confirmLabel={tx("Revoke session")}
                                                                disabled={a.busy || sessionReadFailed}
                                                                confirmAfterClose
                                                                onConfirm={(trigger) => revokeSession(session, trigger)}
                                                            >
                                                                {[
                                                                    sessionDevice(session),
                                                                    `${tx("Signed in")} ${timeText(session.createdAt)}`,
                                                                ]
                                                                    .filter(Boolean)
                                                                    .join(" · ")}{" "}
                                                                {tx("Revoke session hint")}
                                                            </ConfirmDialog>
                                                        )}
                                                    </TableActionCell>
                                                </tr>
                                            ))}
                                        </TableBody>
                                    </Table>
                                </TableViewport>
                            )}
                        </DataTable>
                        <ActionDialog
                            open={revokeOpen}
                            onOpenChange={setRevokeOpen}
                            title={tx("Revoke all sessions and sign out")}
                            description={tx("Revoke all sessions hint")}
                            action={
                                <Button
                                    size="regular"
                                    tone="danger"
                                    disabled={a.busy}
                                    onClick={() =>
                                        void a.submit(async () => {
                                            await accountApi.revokeOwn();
                                            setRevokeOpen(false);
                                            await refresh();
                                        })
                                    }
                                >
                                    {tx("Revoke all sessions and sign out")}
                                </Button>
                            }
                        />
                    </section>
                    <Notice error={a.error} />
                </div>
            </PersonalSkills>
        </section>
    );
}
