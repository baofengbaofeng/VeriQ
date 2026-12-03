import { hasWorkspacePermission } from "../workspace-access";
import { useCollectionPage, useSelectedOptions, CollectionControls } from "../../../components/collection-page";
/**
 * The workspace authentication and credential panel shows fixed versions; when writes are allowed it offers
 * creation and rotation, secrets are submitted through the adapter, and the query cache keeps only version summaries.
 * The two version kinds are shown on separate in-page tabs, and local form drafts are destroyed when the workspace,
 * the outer settings tab, or the write-permission boundary changes.
 */

import { tx, useAppLocale } from "../../../i18n/locale";
import { Fragment, useEffect, useId, useMemo, useRef, useState, type ReactNode } from "react";
import { Controller, useController, useForm } from "react-hook-form";
import { useQueryClient } from "@tanstack/react-query";
import * as Dialog from "@radix-ui/react-dialog";
import {
    validateSchema,
    type JsonObject,
    type AuthAdapterConfigV1,
    type BrowserSsoAuthConfigV1,
} from "@veriq/contracts";
import { Button, Section } from "@veriq/ui";
import { Field, Select, SelectItem } from "../../../components";
import { ApiError } from "../../../transport/api";
import { type Workspace } from "../adapters";
import { useOperationFeedback } from "../../../components/operation-feedback";
import { useRequestLifetime } from "../../../transport/request-lifetime";
import { DataTable } from "../../../components/table-view";
import {
    CloudIdentityAdapter,
    type AdapterSummary,
    type CredentialSummary,
    type IdentityAdapter,
} from "./identity-adapter";
import { ErrorState } from "../../../components/ErrorState";
import { SettingsPanel, SettingsTabList } from "../../../components/SettingsTabs";
import "./identity-manager.css";

type CredentialForm = {
    secretRef: string;
    identities: string;
    mode: "create" | "rotate";
    kind: string;
    token: string;
    username: string;
    password: string;
};
type AdapterForm = Omit<BrowserSsoAuthConfigV1, "kind"> & {
    kind: AuthAdapterConfigV1["kind"];
    loginPath: string;
};
/**
 * The browser sign-in paths and form accessible names are used both to create adapters and to summarize versions;
 * the account and password are still written separately by the credential form.
 */
const browserSsoFields = [
    { name: "entryPath", label: "Protected entry path" },
    { name: "idpOrigin", label: "IdP origin" },
    { name: "idpLoginPath", label: "IdP sign-in page path" },
    { name: "idpSubmitPath", label: "IdP form submission path" },
    { name: "callbackPath", label: "Application callback path" },
    { name: "usernameLabel", label: "Username field label" },
    { name: "passwordLabel", label: "Password field label" },
    { name: "submitName", label: "Submit button name" },
] as const;

/**
 * Version details display their row's fixed version read-only, reusing the dialog's focus trap and post-close focus
 * restoration to avoid confusion with the revoke action on the same row.
 */
function VersionDetailsDialog({
    title,
    triggerLabel,
    children,
}: {
    title: string;
    triggerLabel: string;
    children: ReactNode;
}) {
    return (
        <Dialog.Root>
            <Dialog.Trigger asChild>
                <Button tone="secondary" aria-label={triggerLabel}>
                    {tx("Details")}
                </Button>
            </Dialog.Trigger>
            <Dialog.Portal>
                <Dialog.Overlay className="vq-overlay vq-workspace-overlay" />
                <Dialog.Content
                    className="vq-dialog vq-workspace-dialog vq-identity-details-dialog"
                    aria-describedby={undefined}
                >
                    <div className="vq-card-heading">
                        <Dialog.Title>{title}</Dialog.Title>
                    </div>
                    <dl className="vq-identity-details">{children}</dl>
                    <div className="vq-workspace-form-actions">
                        <Dialog.Close asChild>
                            <Button tone="secondary">{tx("Close")}</Button>
                        </Dialog.Close>
                    </div>
                </Dialog.Content>
            </Dialog.Portal>
        </Dialog.Root>
    );
}

/**
 * Details include the protocol fields the adapter actually applies; token-mode configuration is already fully
 * listed in the table, while login-API and browser modes show their fields separately.
 */
function AdapterDetails({ configuration, versionId }: Pick<AdapterSummary, "configuration" | "versionId">) {
    if (configuration.kind === "HTTP_BEARER") return null;
    return (
        <VersionDetailsDialog
            title={tx("Authentication adapter details")}
            triggerLabel={tx("Adapter details for {{value0}}", { value0: versionId })}
        >
            <dt>{tx("类型 / Type")}</dt>
            <dd>{configuration.kind}</dd>
            <dt>{tx("Version ID")}</dt>
            <dd>
                <code className="vq-identity-version">{versionId}</code>
            </dd>
            <dt>{tx("身份路径 / Identity path")}</dt>
            <dd>
                <code>{configuration.identityPath}</code>
            </dd>
            <dt>{tx("Identity field path")}</dt>
            <dd>
                <code>{configuration.identityPointer}</code>
            </dd>
            {configuration.kind === "HTTP_SESSION" ? (
                <>
                    <dt>{tx("登录路径 / Login path")}</dt>
                    <dd>
                        <code>{configuration.loginPath}</code>
                    </dd>
                </>
            ) : (
                browserSsoFields.map(({ name, label }) => (
                    <Fragment key={name}>
                        <dt>{tx(label)}</dt>
                        <dd>
                            <code>{configuration[name]}</code>
                        </dd>
                    </Fragment>
                ))
            )}
        </VersionDetailsDialog>
    );
}

/**
 * Credential details use the version summary provided by the authorized list and never read the form or raw
 * credential; status refreshes with the list, and revoked historical versions remain viewable.
 */
function CredentialDetails({
    version: { secretRef, versionId, allowedIdentityIds, revoked, createdAt },
    dateFormat,
}: {
    version: CredentialSummary;
    dateFormat: Intl.DateTimeFormat;
}) {
    const status = revoked ? "REVOKED" : "ACTIVE";
    return (
        <VersionDetailsDialog
            title={tx("Credential version details")}
            triggerLabel={tx("Credential details for {{value0}}", { value0: versionId })}
        >
            <dt>{tx("引用 key / Secret ref")}</dt>
            <dd>
                <code>{secretRef}</code>
            </dd>
            <dt>{tx("Version ID")}</dt>
            <dd>
                <code className="vq-identity-version">{versionId}</code>
            </dd>
            <dt>{tx("Allowed identities")}</dt>
            <dd>{allowedIdentityIds.join(", ")}</dd>
            <dt>{tx("Status")}</dt>
            <dd>
                <span className="vq-state" data-status={status}>
                    {status}
                </span>
            </dd>
            <dt>{tx("Created")}</dt>
            <dd>
                <time dateTime={createdAt}>{dateFormat.format(new Date(createdAt))}</time>
            </dd>
        </VersionDetailsDialog>
    );
}

/**
 * The confirmation dialog submits only the fixed version that triggered it and forbids duplicate submission while
 * awaiting the real response; after switching workspaces, late results are no longer published or applied to dialogs.
 */
function RevokeVersionButton({
    versionId,
    secretRef,
    busy,
    revoked,
    scope,
    revoke,
    refresh,
}: {
    versionId: string;
    secretRef?: string;
    busy: boolean;
    revoked: boolean;
    scope: AbortSignal;
    revoke: () => Promise<void>;
    refresh: () => Promise<void>;
}) {
    const [revokeOpen, setRevokeOpen] = useState(false);
    const [pending, setPending] = useState(false);
    const { showSuccess, showFailure } = useOperationFeedback();
    const trigger = useRef<HTMLButtonElement>(null);
    const completed = useRef(false);
    const credential = secretRef !== undefined;

    async function confirmRevoke() {
        if (pending || revoked || scope.aborted) return;
        setPending(true);
        try {
            await revoke();
            if (!scope.aborted) {
                completed.current = true;
                setRevokeOpen(false);
            }
        } catch (cause) {
            if (!scope.aborted) {
                const fallback = credential
                    ? "Could not revoke credential version."
                    : "Could not revoke adapter version.";
                showFailure(cause instanceof ApiError ? cause.message : fallback);
            }
        } finally {
            if (!scope.aborted) setPending(false);
        }
    }

    return (
        <Dialog.Root
            open={revokeOpen}
            onOpenChange={(open) => {
                if (pending) return;
                completed.current = false;
                setRevokeOpen(open);
            }}
        >
            <Dialog.Trigger asChild>
                <Button ref={trigger} tone="danger" disabled={busy || revoked}>
                    {tx("撤销 / Revoke")}
                </Button>
            </Dialog.Trigger>
            <Dialog.Portal>
                <Dialog.Overlay className="vq-overlay vq-workspace-overlay" />
                <Dialog.Content
                    className={`vq-dialog vq-workspace-dialog${credential ? " vq-credential-revoke-dialog" : ""}`}
                    onCloseAutoFocus={(event) => {
                        if (completed.current || trigger.current?.disabled) {
                            event.preventDefault();
                            trigger.current?.closest("tr")?.focus();
                        }
                        // After `completed` confirms a successful revoke, publish feedback first and refresh the list
                        // afterwards, avoiding losing the result once filters hide the row.
                        if (completed.current && !scope.aborted) {
                            showSuccess(credential ? "Credential version revoked." : "Adapter version revoked.");
                            void refresh();
                        }
                    }}
                >
                    <div className="vq-card-heading">
                        <Dialog.Title>
                            {tx(credential ? "Revoke credential version" : "Revoke adapter version")}
                        </Dialog.Title>
                    </div>
                    <Dialog.Description className="vq-workspace-key-hint">
                        {tx(
                            credential
                                ? "After revocation, the Runtime can no longer use this version."
                                : "Execution environments cannot use this version after revocation.",
                        )}
                    </Dialog.Description>
                    {credential ? (
                        <dl className="vq-workspace-meta vq-revocation-target">
                            <dt>{tx("引用 key / Secret ref")}</dt>
                            <dd>
                                <code>{secretRef}</code>
                            </dd>
                            <dt>{tx("Version ID")}</dt>
                            <dd>
                                <code className="vq-identity-version">{versionId}</code>
                            </dd>
                        </dl>
                    ) : (
                        <p>
                            <code>{versionId}</code>
                        </p>
                    )}
                    <div className="vq-workspace-form-actions">
                        <Dialog.Close asChild>
                            <Button tone="secondary" disabled={pending}>
                                {tx("Cancel")}
                            </Button>
                        </Dialog.Close>
                        <button
                            type="button"
                            className="vq-btn-danger"
                            disabled={pending || revoked}
                            onClick={() => void confirmRevoke()}
                        >
                            {tx(pending ? "Revoking…" : "撤销 / Revoke")}
                        </button>
                    </div>
                </Dialog.Content>
            </Dialog.Portal>
        </Dialog.Root>
    );
}

/**
 * The adapter's main row keeps its fixed configuration and status in the table, with separate entries for details
 * and revoke; after revoke, the row still accepts keyboard focus and allows viewing details.
 */
function AdapterVersionRow({
    version: { configuration, versionId, revoked },
    busy,
    scope,
    revoke,
    refresh,
}: {
    version: AdapterSummary;
    busy: boolean;
    scope: AbortSignal;
    revoke?: () => Promise<void>;
    refresh: () => Promise<void>;
}) {
    const status = revoked ? "REVOKED" : "ACTIVE";
    return (
        <tr tabIndex={-1}>
            <td>{configuration.kind}</td>
            <td>
                <code>{configuration.identityPath}</code>
            </td>
            <td>
                <code>{configuration.identityPointer}</code>
            </td>
            <td>
                <code className="vq-user-id">{versionId}</code>
            </td>
            <td>
                <span className="vq-state" data-status={status}>
                    {status}
                </span>
            </td>
            <td>
                <div className="vq-identity-actions">
                    <AdapterDetails configuration={configuration} versionId={versionId} />
                    {revoke && (
                        <RevokeVersionButton
                            versionId={versionId}
                            busy={busy}
                            revoked={revoked}
                            scope={scope}
                            revoke={revoke}
                            refresh={refresh}
                        />
                    )}
                </div>
            </td>
        </tr>
    );
}

/**
 * Switching modes preserves input within the current tab; saving projects only the fields the selected protocol
 * accepts, preventing paths from other modes from being submitted with the version.
 */
function adapterConfiguration({
    kind,
    identityPath,
    identityPointer,
    loginPath,
    ...browserSso
}: AdapterForm): AuthAdapterConfigV1 {
    if (kind === "HTTP_SESSION") return { kind, identityPath, identityPointer, loginPath };
    if (kind === "BROWSER_SSO") return { kind, identityPath, identityPointer, ...browserSso };
    return { kind, identityPath, identityPointer };
}

/**
 * Secondary tab IDs are used only within an authentication management panel instance; the adapter is the default
 * entry, and its summary shares the same accessible name as the form it belongs to.
 */
const identityTabs = [
    { id: "adapters", label: "认证适配器 / Authentication adapters" },
    { id: "credentials", label: "凭证固定版本 / Credential versions" },
] as const;

/**
 * Each actual mount effect obtains its own lifetime signal; identity forms and queries are created only after the
 * current workspace's signal is ready, and a replay must not reuse an already-aborted controller.
 */
export function WorkspaceIdentityManager({ workspace, signal }: { workspace: Workspace; signal?: AbortSignal }) {
    const adapter = useMemo(() => new CloudIdentityAdapter(workspace.id), [workspace.id]);
    if (!hasWorkspacePermission(workspace, "manage_environment")) {
        return <p>{tx("Only Workspace owners and administrators can manage credentials.")}</p>;
    }
    return (
        <IdentityManager
            key={`${workspace.id}:${workspace.archived}`}
            adapter={adapter}
            workspaceId={workspace.id}
            signal={signal}
            readOnly={workspace.archived}
        />
    );
}

export function IdentityManager({
    adapter,
    workspaceId,
    signal,
    readOnly = false,
}: {
    adapter: IdentityAdapter;
    workspaceId: string;
    signal?: AbortSignal;
    readOnly?: boolean;
}) {
    const lifetime = useRequestLifetime(signal);
    return lifetime ? (
        <IdentityForms
            key={`${workspaceId}:${lifetime.generation}`}
            adapter={adapter}
            workspaceId={workspaceId}
            scope={lifetime.signal}
            readOnly={readOnly}
        />
    ) : (
        <p role="status">{tx("正在加载 / Loading…")}</p>
    );
}

/**
 * Identity forms keep only the current workspace's unsubmitted content, clear both forms on unmount, and refresh
 * the fixed version summaries after saving without echoing the submitted secret.
 */
function IdentityForms({
    adapter,
    workspaceId,
    scope,
    readOnly,
}: {
    adapter: IdentityAdapter;
    workspaceId: string;
    scope: AbortSignal;
    readOnly: boolean;
}) {
    const { language } = useAppLocale();
    const credentialDateFormat = useMemo(
        () =>
            new Intl.DateTimeFormat(language, {
                dateStyle: "medium",
                timeStyle: "medium",
                timeZone: "Asia/Shanghai",
            }),
        [language],
    );
    const tabPrefix = useId();
    const [tab, setTab] = useState<(typeof identityTabs)[number]["id"]>("adapters");
    const authTypeId = useId();
    const credentialOperationId = useId();
    const credentialRefId = useId();
    const credentialRefHint = `${credentialRefId}-hint`;
    const credentialRefStatus = `${credentialRefId}-status`;
    const credentialKindId = useId();
    const [rotationDraft, setRotationDraft] = useState("");
    const credential = useForm<CredentialForm>({
        defaultValues: {
            secretRef: "",
            identities: "",
            mode: "create",
            kind: "HTTP_BEARER",
            token: "",
            username: "",
            password: "",
        },
        shouldUnregister: true,
    });
    const rotating = credential.watch("mode") === "rotate";
    // The create key is held by the form controller and does not depend on whether the input node is visible;
    // switching modes preserves the draft, but rotation never uses this string.
    const { field: newRef } = useController({
        control: credential.control,
        name: "secretRef",
        rules: {
            validate: (value) =>
                credential.getValues("mode") === "rotate" || /^[A-Za-z_][A-Za-z0-9_-]{0,159}$/.test(value),
        },
    });
    const auth = useForm<AdapterForm>({
        defaultValues: {
            kind: "HTTP_BEARER",
            identityPath: "/identity",
            identityPointer: "/id",
            loginPath: "/login",
            entryPath: "",
            idpOrigin: "",
            idpLoginPath: "",
            idpSubmitPath: "",
            callbackPath: "",
            usernameLabel: "",
            passwordLabel: "",
            submitName: "",
        },
    });
    // On form unmount each controller clears its own data, while query cancellation is managed by the outer mount
    // effect; ordinary menu switches do not abort requests that still belong to the current space.
    const { reset: resetCredential } = credential;
    const { reset: resetAuth } = auth;
    const [busy, setBusy] = useState(false);
    const [validation, setValidation] = useState<Error | null>(null);
    const authSubmit = useRef<HTMLButtonElement>(null);
    const credentialSubmit = useRef<HTMLButtonElement>(null);
    const saving = useRef(false);
    const { showPending } = useOperationFeedback();
    const client = useQueryClient();
    useEffect(
        () => () => {
            resetCredential();
            resetAuth();
        },
        [resetCredential, resetAuth],
    );
    const credentials = useCollectionPage({
        queryKey: ["workspace", workspaceId, "credential-summaries", "all"],
        queryFn: ({ pageParam, signal: qs }) => adapter.credentials(pageParam, AbortSignal.any([scope, qs])),
    });
    const refs = useCollectionPage({
        queryKey: ["workspace", workspaceId, "credential-refs"],
        queryFn: ({ pageParam, signal: qs }) =>
            adapter.credentials({ ...pageParam, distinctRef: true }, AbortSignal.any([scope, qs])),
    });
    const refsLoading = refs.isFetching;
    const options = useSelectedOptions(
        ["workspace", workspaceId, "credential-ref"],
        [rotationDraft],
        refs.data?.items ?? [],
        (row) => row.secretRef,
        async (secretRef, qs) =>
            (await adapter.credentials({ secretRef, distinctRef: true, size: 1 }, AbortSignal.any([scope, qs])))
                .items[0],
    );
    const referenceOptions = options.map((row) => row.secretRef);
    const selectedRef = rotationDraft;
    const adapters = useCollectionPage({
        queryKey: ["workspace", workspaceId, "auth-adapters", "all"],
        queryFn: ({ pageParam, signal: qs }) => adapter.adapters(pageParam, AbortSignal.any([scope, qs])),
    });
    // The two tables each maintain their own page number and search term within the current workspace; changes to
    // the version list do not affect the rotation form's reading of all authorized reference options.
    const adapterTable = { ...adapters.view, rows: adapters.data?.items ?? [] };
    const credentialTable = { ...credentials.view, rows: credentials.data?.items ?? [] };
    // The waiting dialog and terminal state share one entry; when the workspace becomes invalid, close the waiting
    // dialog immediately, and stale responses no longer update the page the user currently sees.
    const run = (trigger: HTMLButtonElement | null, message: string, fn: () => Promise<string>) => {
        if (!trigger || saving.current || scope.aborted) return;
        const pending = showPending(message, { trigger, onClose() {} });
        scope.addEventListener("abort", pending.dismiss, { once: true });
        saving.current = true;
        setBusy(true);
        setValidation(null);
        void fn()
            .then((result) => {
                if (!scope.aborted) pending.complete("success", result);
            })
            .catch((e) => {
                if (!scope.aborted)
                    pending.complete(
                        "failure",
                        e instanceof ApiError ? e.message : "Unable to reach VeriQ. Please try again.",
                    );
            })
            .finally(() => {
                scope.removeEventListener("abort", pending.dismiss);
                saving.current = false;
                if (!scope.aborted) setBusy(false);
            });
    };
    const refresh = () => client.invalidateQueries({ queryKey: ["workspace", workspaceId] });
    const clearSecret = () => {
        credential.setValue("token", "");
        credential.setValue("username", "");
        credential.setValue("password", "");
    };
    const kind = credential.watch("kind"),
        authKind = auth.watch("kind");
    return (
        <section className="vq-identity-manager">
            <p>
                {readOnly
                    ? tx("Archived Workspaces are read-only.")
                    : tx(
                          "创建新的固定版本；原文不会回显。修改环境引用后需重新校验发布 / Create immuta" +
                              "ble versions; values are never returned. Republis" +
                              "h environments after changing references.",
                      )}
            </p>
            {validation && <ErrorState error={validation} />}
            <SettingsTabList
                tabs={identityTabs.map((section) => ({ ...section, label: tx(section.label) }))}
                selected={tab}
                prefix={tabPrefix}
                activate={setTab}
                label={tx("Authentication and credentials sections")}
                className="vq-vertical-tabs"
                orientation="vertical"
            />
            <SettingsPanel tab="adapters" prefix={tabPrefix} selected={tab}>
                <Section title={tx(identityTabs[0].label)}>
                    {!readOnly && (
                        <form
                            className="vq-identity-form vq-auth-adapter-form"
                            onSubmit={auth.handleSubmit((data) => {
                                const configuration = adapterConfiguration(data);
                                const issues = validateSchema("AuthAdapterConfigV1", configuration);
                                if (issues.length) {
                                    setValidation(new Error(issues.map((i) => i.path + ": " + i.message).join("\n")));
                                    return;
                                }
                                run(authSubmit.current, tx("Create adapter version"), async () => {
                                    const saved = await adapter.createAdapter(configuration, scope);
                                    scope.throwIfAborted();
                                    await refresh();
                                    return tx("Adapter created: {{versionId}}", { versionId: saved.versionId });
                                });
                            })}
                        >
                            <Controller
                                name="kind"
                                control={auth.control}
                                render={({ field }) => (
                                    <Field
                                        label={tx("类型 / Type")}
                                        htmlFor={authTypeId}
                                        hint={tx("Authentication adapter type hint")}
                                        required
                                    >
                                        <Select
                                            id={authTypeId}
                                            required
                                            appearance="default-dropdown"
                                            value={field.value}
                                            onValueChange={field.onChange}
                                        >
                                            <SelectItem value="HTTP_BEARER">HTTP_BEARER</SelectItem>
                                            <SelectItem value="HTTP_SESSION">HTTP_SESSION</SelectItem>
                                            <SelectItem value="BROWSER_SSO">BROWSER_SSO</SelectItem>
                                        </Select>
                                    </Field>
                                )}
                            />
                            <Field label={tx("身份路径 / Identity path")} hint={tx("Identity path hint")} required>
                                <input aria-required="true" {...auth.register("identityPath", { required: true })} />
                            </Field>
                            <Field label={tx("Identity field path")} hint={tx("Identity field path example")} required>
                                <input aria-required="true" {...auth.register("identityPointer", { required: true })} />
                            </Field>
                            {authKind === "HTTP_SESSION" && (
                                <Field label={tx("登录路径 / Login path")} hint={tx("Login path hint")} required>
                                    <input aria-required="true" {...auth.register("loginPath", { required: true })} />
                                </Field>
                            )}
                            {authKind === "BROWSER_SSO" && (
                                <>
                                    <p>{tx("Browser SSO setup hint")}</p>
                                    {browserSsoFields.map(({ name, label }) => (
                                        <Field key={name} label={tx(label)} hint={tx(`${label} hint`)} required>
                                            <input autoComplete="off" required {...auth.register(name)} />
                                        </Field>
                                    ))}
                                </>
                            )}
                            <div className="vq-identity-form-actions">
                                <Button ref={authSubmit} type="submit" disabled={busy}>
                                    {tx("创建适配器版本 / Create adapter version")}
                                </Button>
                            </div>
                        </form>
                    )}
                    {adapters.isPending && <p role="status">{tx("正在加载 / Loading…")}</p>}
                    {adapters.error && <ErrorState error={adapters.error} retry={() => void adapters.refetch()} />}
                    {!adapters.isError && (
                        <DataTable
                            label={tx("Authentication adapter versions")}
                            view={adapterTable}
                            searchLabel={tx("Search adapter versions")}
                            paginationLabel={tx("Adapter table pagination")}
                            busy={busy || adapters.isFetching || adapters.isError}
                            exportColumns={[
                                { label: tx("类型 / Type"), value: ({ configuration }) => configuration.kind },
                                {
                                    label: tx("身份路径 / Identity path"),
                                    value: ({ configuration }) => configuration.identityPath,
                                },
                                {
                                    label: tx("Identity field path"),
                                    value: ({ configuration }) => configuration.identityPointer,
                                },
                                { label: tx("Version ID"), value: ({ versionId }) => versionId },
                                { label: tx("Status"), value: ({ revoked }) => (revoked ? "REVOKED" : "ACTIVE") },
                            ]}
                        >
                            <div className="table-scroll">
                                <table
                                    className="vq-user-table vq-identity-table"
                                    aria-label={tx("Authentication adapter versions")}
                                >
                                    <thead>
                                        <tr>
                                            <th scope="col">{tx("类型 / Type")}</th>
                                            <th scope="col">{tx("身份路径 / Identity path")}</th>
                                            <th scope="col">{tx("Identity field path")}</th>
                                            <th scope="col">{tx("Version ID")}</th>
                                            <th scope="col">{tx("Status")}</th>
                                            <th scope="col">{tx("Actions")}</th>
                                        </tr>
                                    </thead>
                                    <tbody>
                                        {adapterTable.filteredCount === 0 && (
                                            <tr>
                                                <td className="vq-table-empty" colSpan={6}>
                                                    {tx(
                                                        adapterTable.search
                                                            ? "No matching adapter versions."
                                                            : "尚无适配器 / No adapters.",
                                                    )}
                                                </td>
                                            </tr>
                                        )}
                                        {adapterTable.rows.map((version) => (
                                            <AdapterVersionRow
                                                key={version.versionId}
                                                version={version}
                                                busy={busy}
                                                scope={scope}
                                                revoke={
                                                    readOnly
                                                        ? undefined
                                                        : async () => {
                                                              await adapter.revokeAdapter(version.versionId, scope);
                                                          }
                                                }
                                                refresh={refresh}
                                            />
                                        ))}
                                    </tbody>
                                </table>
                            </div>
                        </DataTable>
                    )}
                </Section>
            </SettingsPanel>
            <SettingsPanel tab="credentials" prefix={tabPrefix} selected={tab}>
                <Section title={tx(identityTabs[1].label)}>
                    {!readOnly && (
                        <form
                            className="vq-identity-form"
                            autoComplete="off"
                            onSubmit={credential.handleSubmit((data) => {
                                const rotate = data.mode === "rotate";
                                const targetRef = rotate ? selectedRef : data.secretRef;
                                const identities = data.identities
                                    .split(",")
                                    .map((s) => s.trim())
                                    .filter(Boolean);
                                if (!targetRef || !identities.length) {
                                    setValidation(
                                        new Error(
                                            targetRef
                                                ? "At least one allowed identity required"
                                                : "Select an existing credential reference.",
                                        ),
                                    );
                                    clearSecret();
                                    return;
                                }
                                run(
                                    credentialSubmit.current,
                                    tx("保存凭证新版本 / Save credential version"),
                                    async () => {
                                        try {
                                            const value: JsonObject =
                                                data.kind === "HTTP_BEARER"
                                                    ? { token: data.token }
                                                    : { username: data.username, password: data.password };
                                            const saved = await adapter.credential(
                                                targetRef,
                                                value,
                                                identities,
                                                rotate,
                                                scope,
                                            );
                                            scope.throwIfAborted();
                                            await refresh();
                                            return tx("Credential saved: {{versionId}}", {
                                                versionId: saved.versionId,
                                            });
                                        } finally {
                                            // Call clearSecret only for the active form; when scope.aborted, the
                                            // lifetime cleanup handles the secret.
                                            if (!scope.aborted) clearSecret();
                                        }
                                    },
                                );
                            })}
                        >
                            <div className="vq-credential-targets">
                                <div className="vq-credential-target-field">
                                    <Controller
                                        name="mode"
                                        control={credential.control}
                                        render={({ field }) => (
                                            <Field
                                                htmlFor={credentialOperationId}
                                                label={tx("创建或轮换 / Operation")}
                                                hint={tx("Credential version operation hint")}
                                                required
                                            >
                                                <Select
                                                    id={credentialOperationId}
                                                    appearance="default-dropdown"
                                                    required
                                                    value={field.value}
                                                    onValueChange={(value) => {
                                                        field.onChange(value);
                                                        clearSecret();
                                                    }}
                                                >
                                                    <SelectItem value="create">
                                                        {tx("创建引用 / Create reference")}
                                                    </SelectItem>
                                                    <SelectItem value="rotate">{tx("新版本 / New version")}</SelectItem>
                                                </Select>
                                            </Field>
                                        )}
                                    />
                                </div>
                                {rotating ? (
                                    <div className="vq-credential-target-field">
                                        <Field htmlFor={credentialRefId} label={tx("引用 key / Secret ref")} required>
                                            <Select
                                                id={credentialRefId}
                                                aria-describedby={
                                                    referenceOptions.length
                                                        ? credentialRefHint
                                                        : `${credentialRefHint} ${credentialRefStatus}`
                                                }
                                                appearance="default-dropdown"
                                                required
                                                placeholder={tx("Select an existing reference")}
                                                value={selectedRef}
                                                onValueChange={(value) => {
                                                    if (!referenceOptions.includes(value)) return;
                                                    setRotationDraft(value);
                                                    clearSecret();
                                                }}
                                                disabled={busy || !referenceOptions.length}
                                            >
                                                {referenceOptions.map((ref) => (
                                                    <SelectItem key={ref} value={ref}>
                                                        {ref}
                                                    </SelectItem>
                                                ))}
                                            </Select>
                                        </Field>
                                        <CollectionControls
                                            label={tx("Select an existing reference")}
                                            view={refs.view}
                                        />
                                        <small id={credentialRefHint} className="vq-field-hint">
                                            {tx("Existing credential reference hint")}
                                        </small>
                                        {refsLoading ? (
                                            <small id={credentialRefStatus} role="status">
                                                {tx("Loading credential references…")}
                                            </small>
                                        ) : refs.error ? (
                                            <div id={credentialRefStatus}>
                                                <ErrorState error={refs.error} retry={() => void refs.refetch()} />
                                            </div>
                                        ) : (
                                            !referenceOptions.length && (
                                                <small id={credentialRefStatus}>
                                                    {tx("No existing credential references.")}
                                                </small>
                                            )
                                        )}
                                    </div>
                                ) : (
                                    <div className="vq-credential-target-field">
                                        <Field
                                            label={tx("引用 key / Secret ref")}
                                            hint={tx("New credential reference hint")}
                                            required
                                        >
                                            <input required {...newRef} />
                                        </Field>
                                    </div>
                                )}
                            </div>
                            <div className="vq-identity-wide">
                                <Field
                                    label={tx("Allowed identities")}
                                    hint={tx("Allowed credential identities hint")}
                                    required
                                >
                                    <input
                                        type="text"
                                        required
                                        {...credential.register("identities", { required: true })}
                                    />
                                </Field>
                            </div>
                            <div className="vq-credential-values">
                                <div className="vq-credential-target-field">
                                    <Controller
                                        name="kind"
                                        control={credential.control}
                                        render={({ field }) => (
                                            <Field
                                                label={tx("凭证类型 / Credential type")}
                                                htmlFor={credentialKindId}
                                                hint={tx("Credential type hint")}
                                                required
                                            >
                                                <Select
                                                    id={credentialKindId}
                                                    required
                                                    appearance="default-dropdown"
                                                    value={field.value}
                                                    onValueChange={(value) => {
                                                        clearSecret();
                                                        field.onChange(value);
                                                    }}
                                                >
                                                    <SelectItem value="HTTP_BEARER">HTTP_BEARER</SelectItem>
                                                    <SelectItem value="HTTP_SESSION">HTTP_SESSION</SelectItem>
                                                </Select>
                                            </Field>
                                        )}
                                    />
                                </div>
                                {kind === "HTTP_BEARER" ? (
                                    <div className="vq-credential-target-field vq-credential-token-field">
                                        <Field
                                            label={tx("Bearer token")}
                                            hint={tx("Bearer credential token hint")}
                                            required
                                        >
                                            <input
                                                type="password"
                                                autoComplete="new-password"
                                                required
                                                {...credential.register("token", {
                                                    required: kind === "HTTP_BEARER",
                                                })}
                                            />
                                        </Field>
                                    </div>
                                ) : (
                                    <>
                                        <div className="vq-credential-target-field">
                                            <Field
                                                label={tx("用户名 / Username")}
                                                hint={tx("Session credential username hint")}
                                                required={kind === "HTTP_SESSION"}
                                            >
                                                <input
                                                    autoComplete="off"
                                                    aria-required={kind === "HTTP_SESSION"}
                                                    {...credential.register("username", {
                                                        required: kind === "HTTP_SESSION",
                                                    })}
                                                />
                                            </Field>
                                        </div>
                                        <div className="vq-credential-target-field">
                                            <Field
                                                label={tx("密码 / Password")}
                                                hint={tx("Session credential password hint")}
                                                required={kind === "HTTP_SESSION"}
                                            >
                                                <input
                                                    type="password"
                                                    autoComplete="new-password"
                                                    required={kind === "HTTP_SESSION"}
                                                    {...credential.register("password", {
                                                        required: kind === "HTTP_SESSION",
                                                    })}
                                                />
                                            </Field>
                                        </div>
                                    </>
                                )}
                            </div>
                            <div className="vq-identity-form-actions">
                                <Button
                                    ref={credentialSubmit}
                                    type="submit"
                                    disabled={busy || (rotating && !selectedRef)}
                                >
                                    {tx("保存凭证新版本 / Save credential version")}
                                </Button>
                            </div>
                        </form>
                    )}
                    {!rotating && credentials.isPending && <p role="status">{tx("正在加载 / Loading…")}</p>}
                    {!rotating && credentials.error && (
                        <ErrorState error={credentials.error} retry={() => void credentials.refetch()} />
                    )}
                    {!credentials.isError && (
                        <DataTable
                            label={tx("Credential version list")}
                            view={credentialTable}
                            searchLabel={tx("Search credential versions")}
                            paginationLabel={tx("Credential table pagination")}
                            busy={busy || credentials.isFetching || credentials.isError}
                            exportColumns={[
                                { label: tx("引用 key / Secret ref"), value: ({ secretRef }) => secretRef },
                                { label: tx("Version ID"), value: ({ versionId }) => versionId },
                                {
                                    label: tx("Allowed identities"),
                                    value: ({ allowedIdentityIds }) => allowedIdentityIds.join(", "),
                                },
                                { label: tx("Status"), value: ({ revoked }) => (revoked ? "REVOKED" : "ACTIVE") },
                            ]}
                        >
                            <div className="table-scroll">
                                <table
                                    className="vq-user-table vq-identity-table"
                                    aria-label={tx("Credential version list")}
                                >
                                    <thead>
                                        <tr>
                                            <th scope="col">{tx("引用 key / Secret ref")}</th>
                                            <th scope="col">{tx("Version ID")}</th>
                                            <th scope="col">{tx("Allowed identities")}</th>
                                            <th scope="col">{tx("Status")}</th>
                                            <th scope="col">{tx("Actions")}</th>
                                        </tr>
                                    </thead>
                                    <tbody>
                                        {credentialTable.filteredCount === 0 && (
                                            <tr>
                                                <td className="vq-table-empty" colSpan={5}>
                                                    {tx(
                                                        credentialTable.search
                                                            ? "No matching credential versions."
                                                            : "尚无凭证 / No credentials.",
                                                    )}
                                                </td>
                                            </tr>
                                        )}
                                        {credentialTable.rows.map((version) => {
                                            const { secretRef, versionId, allowedIdentityIds, revoked } = version;
                                            const status = revoked ? "REVOKED" : "ACTIVE";
                                            return (
                                                <tr key={versionId} tabIndex={-1}>
                                                    <td>
                                                        <code>{secretRef}</code>
                                                    </td>
                                                    <td>
                                                        <code className="vq-user-id">{versionId}</code>
                                                    </td>
                                                    <td>{allowedIdentityIds.join(", ")}</td>
                                                    <td>
                                                        <span className="vq-state" data-status={status}>
                                                            {status}
                                                        </span>
                                                    </td>
                                                    <td>
                                                        <div className="vq-identity-actions">
                                                            <CredentialDetails
                                                                version={version}
                                                                dateFormat={credentialDateFormat}
                                                            />
                                                            {!readOnly && (
                                                                <RevokeVersionButton
                                                                    secretRef={secretRef}
                                                                    versionId={versionId}
                                                                    busy={busy}
                                                                    revoked={revoked}
                                                                    scope={scope}
                                                                    revoke={async () => {
                                                                        await adapter.revokeCredential(
                                                                            secretRef,
                                                                            versionId,
                                                                            scope,
                                                                        );
                                                                    }}
                                                                    refresh={refresh}
                                                                />
                                                            )}
                                                        </div>
                                                    </td>
                                                </tr>
                                            );
                                        })}
                                    </tbody>
                                </table>
                            </div>
                        </DataTable>
                    )}
                </Section>
            </SettingsPanel>
        </section>
    );
}
