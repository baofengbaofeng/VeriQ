import { Auth } from "../accounts/auth-context";
import { workspaceRequest } from "../../lib/request-intent";
import { Tooltip } from "../../components/Tooltip";
/**
 * The top bar provides the member-space menu and a centered create dialog. Creation is bound to the current
 * signed-in identity; after the account unmounts, stale results are ignored, and workspace switching does not
 * interrupt the request.
 */
import { DialogActions } from "@veriq/ui";
import { useContext, useEffect, useLayoutEffect, useRef, useState, type FormEvent } from "react";
import { Link } from "react-router-dom";
import icons from "../../styles/admin-icons.svg?no-inline";
import { workspaceApi } from "./adapters";
import { Button, Field, Input } from "../../components";
import { tx } from "../../i18n/locale";
import { useAction } from "../../components/ui";
import { FormDialog } from "../../components/FormDialog";
import { useWorkspaceDirectory } from "./WorkspaceDirectory";
import { WorkspaceCombobox } from "./WorkspaceCombobox";
import "./workspace-management.css";

/**
 * Selection and creation both submit to the same directory; a failed creation keeps the current form, and a
 * successful response provides the new entity without relying on it appearing on the first page.
 */
export function WorkspaceControls({ visible, canCreate = false }: { visible: boolean; canCreate?: boolean }) {
    const { user } = useContext(Auth);
    const { created } = useWorkspaceDirectory();
    const action = useAction();
    const [lifetime] = useState(() => new AbortController());
    const signal = lifetime.signal;
    useEffect(() => () => lifetime.abort(), [lifetime]);
    const trigger = useRef<HTMLButtonElement>(null);
    const commit = useRef(created);
    useLayoutEffect(() => {
        commit.current = created;
    }, [created]);
    const [open, setOpen] = useState(false);
    const busy = action.busy;
    async function submit(event: FormEvent<HTMLFormElement>) {
        event.preventDefault();
        if (!user || busy || signal.aborted) return;
        const values = new FormData(event.currentTarget);
        const submitter = (event.nativeEvent as SubmitEvent).submitter;
        await action.submit(
            async (complete) => {
                const key = String(values.get("key")),
                    name = String(values.get("name"));
                const intent = await workspaceRequest(user.id, ["create", key, name]);
                if (signal.aborted) return;
                const result = await workspaceApi.createWorkspace({ key, name, requestId: intent.key }, signal);
                intent.finish();
                if (signal.aborted) return;
                complete("Workspace created", () => {
                    setOpen(false);
                    commit.current(result);
                });
            },
            { waitingFrom: submitter, signal, dismissible: false },
        );
    }
    return (
        <>
            {visible && <WorkspaceCombobox />}
            {canCreate && (
                <Tooltip content={tx("Add workspace")}>
                    <button
                        ref={trigger}
                        className="vq-workspace-icon"
                        aria-label={tx("Add workspace")}
                        type="button"
                        aria-haspopup="dialog"
                        onClick={() => setOpen(true)}
                    >
                        <svg aria-hidden="true" width="20" height="20" viewBox="0 0 20 20">
                            <path d="M10 4v12M4 10h12" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
                        </svg>
                    </button>
                </Tooltip>
            )}
            <Tooltip content={tx("Workspace settings")}>
                <Link className="vq-workspace-icon" to="/workspaces" aria-label={tx("Workspace settings")}>
                    <svg aria-hidden="true" width="20" height="20">
                        <use href={`${icons}#settings`} />
                    </svg>
                </Link>
            </Tooltip>
            <FormDialog
                open={canCreate && open}
                onOpenChange={setOpen}
                title={tx("Add workspace")}
                description={tx("One project is one Workspace. Membership controls access to its resources.")}
                busy={busy}
                onAfterClose={() => trigger.current?.focus({ preventScroll: true })}
            >
                <form className="vq-workspace-form vq-workspace-compact-form" onSubmit={(event) => void submit(event)}>
                    <Field htmlFor="workspace-key" label={tx("Key")} hint={tx("Workspace key guidance")} required>
                        <Input
                            id="workspace-key"
                            name="key"
                            required
                            pattern={String.raw`[A-Za-z_][A-Za-z0-9_.\-]*`}
                            maxLength={160}
                        />
                    </Field>
                    <Field htmlFor="workspace-name" label={tx("Name")} hint={tx("Workspace name guidance")} required>
                        <Input id="workspace-name" name="name" required pattern={String.raw`.*\S.*`} maxLength={160} />
                    </Field>
                    <DialogActions>
                        <Button size="regular" tone="secondary" disabled={busy} onClick={() => setOpen(false)}>
                            {tx("Cancel")}
                        </Button>
                        <Button type="submit" size="regular" disabled={busy}>
                            {tx("Create Workspace")}
                        </Button>
                    </DialogActions>
                </form>
            </FormDialog>
        </>
    );
}
