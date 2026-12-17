import { UuidText } from "@veriq/ui";
import { useTableTimestamp } from "../../../i18n/display-time-zone";
import { Spinner } from "../../../components/Spinner";
import { TableActionCell, RowActions, RowActionSlot, TableActionHeader } from "../../../components/TableActions";
import { StatusTag } from "../../../components/StatusTag";
import { IconButton } from "../../../components/Button";
import { hasWorkspacePermission } from "../workspace-access";
import { useCollectionPage } from "../../../components/collection-page";
/**
 * The workspace authentication and credential panel shows fixed versions; when writes are allowed it offers
 * creation and rotation, secrets are submitted through the adapter, and the query cache keeps only version summaries.
 * The two version kinds are shown on separate in-page tabs, and local form drafts are destroyed when the workspace,
 * the outer settings tab, or the write-permission boundary changes.
 */

import { tx, useAppLocale } from "../../../i18n/locale";
import { useEffect, useId, useMemo, useRef, useState, type ReactNode } from "react";
import { Controller, useController, useForm } from "react-hook-form";
import { useQueryClient } from "@tanstack/react-query";
import * as Dialog from "@radix-ui/react-dialog";
import {
    validateSchema,
    type JsonObject,
    type AuthAdapterConfigV1,
    type BrowserLoginConfigV1,
    type BrowserLoginInputLocator,
    type BrowserLoginSubmitLocator,
} from "@veriq/contracts";
import { DialogHeading, DialogActions, DialogSurface, Button, Section } from "@veriq/ui";
import { Button as DialogButton, Field, Select, SelectItem } from "../../../components";
import { ApiError } from "../../../transport/api";
import type { Workspace } from "../adapters";
import { useOperationFeedback } from "../../../components/operation-feedback";
import { useRequestLifetime } from "../../../transport/request-lifetime";
import { TableViewport, Table, TableStateCell, DataTable, TableBody } from "../../../components/table-view";
import { DetailTable } from "../../../components/DetailTable";
import {
    CloudIdentityAdapter,
    type AdapterSummary,
    type CredentialSummary,
    type IdentityAdapter,
} from "./identity-adapter";
import { ErrorState } from "../../../components/ErrorState";
import { SettingsPanel, SettingsTabList } from "../../../components/SettingsTabs";
import { CredentialReferenceCombobox } from "./CredentialReferenceCombobox";
import icons from "../../../styles/admin-icons.svg?no-inline";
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

function parseAllowedIdentities(value: string) {
    return value
        .split(",")
        .map((identity) => identity.trim())
        .filter(Boolean);
}
type AdapterForm = Omit<
    BrowserLoginConfigV1,
    "kind" | "usernameLocator" | "passwordLocator" | "submitLocator" | "challengeLocators"
> & {
    usernameBy: BrowserLoginInputLocator["by"];
    passwordBy: BrowserLoginInputLocator["by"];
    submitBy: BrowserLoginSubmitLocator["by"];
    challengeBy: BrowserLoginInputLocator["by"];
    challengeValues: string;
    kind: AuthAdapterConfigV1["kind"];
    loginPath: string;
};
/**
 * The browser sign-in paths and form accessible names are used both to create adapters and to summarize versions;
 * the account and password are still written separately by the credential form.
 */
const browserLoginFields = [
    { name: "entryPath", label: "Protected entry path" },
    { name: "idpOrigin", label: "IdP origin" },
    { name: "idpLoginPath", label: "IdP sign-in page path" },
    { name: "idpSubmitPath", label: "IdP form submission path" },
    { name: "callbackPath", label: "Application callback path" },
] as const;

const inputMethods = ["label", "id", "placeholder"] as const;
const methodLabels = {
    FORM: "Native form",
    SCRIPT: "Script submission",
    label: "Field label",
    id: "Element ID",
    placeholder: "Placeholder",
    text: "Visible text",
    button: "Button name",
};

function versionStatusLabel(revoked: boolean) {
    return revoked ? tx("REVOKED") : tx("Identity version: Active");
}

function VersionStatus({ revoked }: { revoked: boolean }) {
    return <StatusTag tone={revoked ? "neutral" : "accent"}>{versionStatusLabel(revoked)}</StatusTag>;
}

/**
 * Version details display their row's fixed version read-only, reusing the dialog's focus trap and post-close focus
 * restoration to avoid confusion with the revoke action on the same row.
 */
function VersionDetailsDialog({
    title,
    triggerLabel,
    kind,
    children,
}: {
    title: string;
    triggerLabel: string;
    kind: "adapter" | "credential";
    children: ReactNode;
}) {
    return (
        <Dialog.Root>
            <Dialog.Trigger asChild>
                <IconButton tone="secondary" aria-label={triggerLabel} tooltip={tx("Details")}>
                    <svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24">
                        <use href={`${icons}#view`} />
                    </svg>
                </IconButton>
            </Dialog.Trigger>
            <DialogSurface
                className="vq-identity-details-dialog"
                size={kind === "credential" ? "medium" : "large"}
                data-version-kind={kind}
            >
                <DialogHeading
                    title={title}
                    description={
                        kind === "credential"
                            ? tx("Review the reference and status of this credential version.")
                            : tx("Review the configuration of this authentication adapter version.")
                    }
                />
                <div className="vq-workspace-dialog-body">{children}</div>
                <DialogActions>
                    <Dialog.Close asChild>
                        <DialogButton size="regular" tone="secondary">
                            {tx("Close")}
                        </DialogButton>
                    </Dialog.Close>
                </DialogActions>
            </DialogSurface>
        </Dialog.Root>
    );
}

/**
 * Details include the protocol fields the adapter actually applies; token-mode configuration is already fully
 * listed in the table, while login-API and browser modes show their fields separately.
 */
function AdapterDetails({
    configuration,
    versionId,
}: {
    configuration: Exclude<AdapterSummary["configuration"], { kind: "HTTP_BEARER" }>;
    versionId: string;
}) {
    const title = tx("Authentication adapter details");
    const fields = [
        { label: tx("类型 / Type"), value: configuration.kind },
        {
            label: tx("Version ID"),
            identifier: true,
            value: <code>{versionId}</code>,
        },
        { label: tx("身份路径 / Identity path"), value: <code>{configuration.identityPath}</code> },
        { label: tx("Identity field path"), value: <code>{configuration.identityPointer}</code> },
        ...(configuration.kind === "HTTP_SESSION"
            ? [{ label: tx("登录路径 / Login path"), value: <code>{configuration.loginPath}</code> }]
            : [
                  ...browserLoginFields.map(({ name, label }) => ({
                      label: tx(label),
                      value: <code>{configuration[name]}</code>,
                  })),
                  { label: tx("Submission mode"), value: tx(methodLabels[configuration.submitMode ?? "FORM"]) },
                  ...(
                      [
                          ["Callback origin", configuration.callbackOrigin],
                          ["Landing path", configuration.landingPath],
                          ["Username field label", configuration.usernameLabel],
                          ["Password field label", configuration.passwordLabel],
                          ["Submit button name", configuration.submitName],
                      ] as const
                  ).flatMap(([key, value]) => (value ? [{ label: tx(key), value: <code>{value}</code> }] : [])),
                  ...(
                      [
                          ["Username locator", configuration.usernameLocator],
                          ["Password locator", configuration.passwordLocator],
                          ["Submit locator", configuration.submitLocator],
                      ] as const
                  ).flatMap(([key, spec]) =>
                      spec
                          ? [
                                {
                                    label: tx(key),
                                    value: (
                                        <code>
                                            {tx(methodLabels[spec.by])} · {spec.value}
                                        </code>
                                    ),
                                },
                            ]
                          : [],
                  ),
                  ...(configuration.challengeLocators ?? []).map((v, index) => ({
                      label: tx("Challenge locator") + " " + (index + 1),
                      value: (
                          <code>
                              {tx(methodLabels[v.by])} · {v.value}
                          </code>
                      ),
                  })),
              ]),
    ];
    return (
        <VersionDetailsDialog
            title={title}
            triggerLabel={tx("Adapter details for {{value0}}", { value0: versionId })}
            kind="adapter"
        >
            <DetailTable label={title} fields={fields} />
        </VersionDetailsDialog>
    );
}

/**
 * Credential details use the version summary provided by the authorized list and never read the form or raw
 * credential; status refreshes with the list, and revoked historical versions remain viewable.
 */
function CredentialDetails({
    version: { secretRef, versionId, allowedIdentityIds, revoked, createdAt },
}: {
    version: CredentialSummary;
}) {
    const timestamp = useTableTimestamp();
    const title = tx("Credential version details");
    const fields = [
        { label: tx("引用 Key / Secret ref"), value: <code>{secretRef}</code> },
        {
            label: tx("Version ID"),
            identifier: true,
            value: <code>{versionId}</code>,
        },
        { label: tx("Allowed identities"), value: allowedIdentityIds.join(", ") },
        {
            label: tx("Status"),
            value: <VersionStatus revoked={revoked} />,
        },
        {
            label: tx("Created"),
            value: <time dateTime={createdAt}>{timestamp(createdAt)}</time>,
        },
    ];
    return (
        <VersionDetailsDialog
            title={title}
            triggerLabel={tx("Credential details for {{value0}}", { value0: versionId })}
            kind="credential"
        >
            <DetailTable label={title} fields={fields} />
        </VersionDetailsDialog>
    );
}

/**
 * The confirmation dialog submits only the fixed version that triggered it and forbids duplicate submission while
 * awaiting the real response; after switching workspaces, late results are no longer published or applied to dialogs.
 */
function RevokeVersionButton({
    kind,
    busy,
    revoked,
    scope,
    revoke,
    refresh,
}: {
    kind: "adapter" | "credential";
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
    const credential = kind === "credential";
    const revokeLabel = tx("撤销 / Revoke");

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
                <IconButton
                    ref={trigger}
                    tone="danger"
                    disabled={busy || revoked}
                    aria-label={revokeLabel}
                    tooltip={revokeLabel}
                >
                    <svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24">
                        <use href={`${icons}#revoke`} />
                    </svg>
                </IconButton>
            </Dialog.Trigger>
            <DialogSurface
                confirmation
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
                <DialogHeading
                    title={tx(credential ? "Revoke credential version" : "Revoke adapter version")}
                    description={tx(
                        credential
                            ? "After revocation, the Runtime can no longer use this version."
                            : "Execution environments cannot use this version after revocation.",
                    )}
                    confirmation
                />
                <DialogActions>
                    <Dialog.Close asChild>
                        <DialogButton size="regular" tone="secondary" disabled={pending}>
                            {tx("Cancel")}
                        </DialogButton>
                    </Dialog.Close>
                    <DialogButton
                        size="regular"
                        tone="danger"
                        disabled={pending || revoked}
                        onClick={() => void confirmRevoke()}
                    >
                        {tx(pending ? "Revoking…" : "撤销 / Revoke")}
                    </DialogButton>
                </DialogActions>
            </DialogSurface>
        </Dialog.Root>
    );
}

/**
 * The adapter's main row keeps its fixed configuration and status in the table, with separate entries for details
 * and revoke; after revoke, the row still accepts keyboard focus and allows viewing details.
 */
function AdapterVersionCells({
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
    return (
        <>
            <td>{configuration.kind}</td>
            <td>
                <code>{configuration.identityPath}</code>
            </td>
            <td>
                <code>{configuration.identityPointer}</code>
            </td>
            <td>
                <code className="vq-user-id" data-vq-identifier>
                    <UuidText>{versionId}</UuidText>
                </code>
            </td>
            <td>
                <VersionStatus revoked={revoked} />
            </td>
            <TableActionCell>
                <RowActions>
                    <RowActionSlot reserve={!!revoke}>
                        {configuration.kind !== "HTTP_BEARER" && (
                            <AdapterDetails configuration={configuration} versionId={versionId} />
                        )}
                    </RowActionSlot>
                    {revoke && (
                        <RevokeVersionButton
                            kind="adapter"
                            busy={busy}
                            revoked={revoked}
                            scope={scope}
                            revoke={revoke}
                            refresh={refresh}
                        />
                    )}
                </RowActions>
            </TableActionCell>
        </>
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
    usernameBy,
    passwordBy,
    submitBy,
    challengeBy,
    challengeValues,
    submitMode,
    usernameLabel = "",
    passwordLabel = "",
    submitName = "",
    callbackOrigin,
    landingPath,
    ...browserLogin
}: AdapterForm): AuthAdapterConfigV1 {
    if (kind === "HTTP_SESSION") return { kind, identityPath, identityPointer, loginPath };
    if (kind === "BROWSER_SSO") {
        const challengeLocators = challengeValues
            .split(",")
            .map((value) => value.trim())
            .filter(Boolean)
            .map((value) => ({ by: challengeBy, value }));
        const legacy = usernameBy === "label" && passwordBy === "label" && submitBy === "button";
        return {
            kind,
            identityPath,
            identityPointer,
            ...browserLogin,
            ...(submitMode === "SCRIPT" ? { submitMode } : {}),
            ...(callbackOrigin ? { callbackOrigin } : {}),
            ...(landingPath ? { landingPath } : {}),
            ...(legacy
                ? { usernameLabel, passwordLabel, submitName }
                : {
                      usernameLocator: { by: usernameBy, value: usernameLabel },
                      passwordLocator: { by: passwordBy, value: passwordLabel },
                      submitLocator: { by: submitBy, value: submitName },
                  }),
            ...(challengeLocators.length
                ? { challengeLocators: challengeLocators as NonNullable<BrowserLoginConfigV1["challengeLocators"]> }
                : {}),
        };
    }
    return { kind, identityPath, identityPointer };
}

/**
 * Secondary tab IDs are used only within an authentication management panel instance; the adapter is the default
 * entry, and its summary shares the same accessible name as the form it belongs to.
 */
const identityTabs = [
    { id: "adapters", icon: "shield-check", label: "认证适配器 / Authentication adapters" },
    { id: "credentials", label: "凭证固定版本 / Credential versions", icon: "nav-history" },
] as const;

/**
 * Each actual mount effect obtains its own lifetime signal; identity forms and queries are created only after the
 * current workspace's signal is ready, and a replay must not reuse an already-aborted controller.
 */
export function WorkspaceIdentityManager({ workspace, signal }: { workspace: Workspace; signal?: AbortSignal }) {
    const adapter = useMemo(() => new CloudIdentityAdapter(workspace.id), [workspace.id]);
    if (
        !hasWorkspacePermission(workspace, "manage_environment") &&
        !(workspace.archived && workspace.archivedEnvironment)
    ) {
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
        <div className="vq-identity-container">
            <IdentityForms
                key={`${workspaceId}:${lifetime.generation}`}
                adapter={adapter}
                workspaceId={workspaceId}
                scope={lifetime.signal}
                readOnly={readOnly}
            />
        </div>
    ) : (
        <Spinner label={tx("正在加载 / Loading…")} />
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
    useAppLocale();
    const tabPrefix = useId();
    const [tab, setTab] = useState<(typeof identityTabs)[number]["id"]>("adapters");
    const authTypeId = useId();
    const credentialOperationId = useId();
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
        shouldFocusError: false,
        reValidateMode: "onSubmit",
    });
    const { errors: credentialErrors } = credential.formState;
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
            submitMode: "FORM",
            callbackOrigin: "",
            landingPath: "",
            usernameBy: "label",
            passwordBy: "label",
            submitBy: "button",
            challengeBy: "id",
            challengeValues: "",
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
    const [invalidAdapterFields, setInvalidAdapterFields] = useState<ReadonlySet<string>>(() => new Set());
    const adapterField = (name: Exclude<keyof AdapterForm, "kind">, label: string, hint: string, required = true) => (
        <Field
            key={name}
            label={tx(label)}
            hint={tx(hint)}
            invalid={invalidAdapterFields.has(name)}
            required={required}
        >
            <input
                autoComplete="off"
                required={required}
                {...auth.register(name)}
                onFocus={() =>
                    setInvalidAdapterFields((current) => {
                        const remaining = new Set(current);
                        remaining.delete(name);
                        return remaining;
                    })
                }
            />
        </Field>
    );
    const loginChoice = (
        name: "submitMode" | "usernameBy" | "passwordBy" | "submitBy" | "challengeBy",
        label: string,
        values: readonly (keyof typeof methodLabels)[],
    ) => (
        <Controller
            name={name}
            control={auth.control}
            render={({ field }) => (
                <Field label={tx(label)} htmlFor={authTypeId + name} required>
                    <Select
                        id={authTypeId + name}
                        value={field.value ?? ""}
                        onValueChange={field.onChange}
                        appearance="default-dropdown"
                        required
                    >
                        {values.map((value) => (
                            <SelectItem key={value} value={value}>
                                {tx(methodLabels[value])}
                            </SelectItem>
                        ))}
                    </Select>
                </Field>
            )}
        />
    );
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
        sorting: { table: "credentials", fields: { revoked: tx("Status"), createdAt: tx("Created") } },
        queryKey: ["workspace", workspaceId, "credential-summaries", "all"],
        queryFn: ({ pageParam, signal: qs }) => adapter.credentials(pageParam, AbortSignal.any([scope, qs])),
    });
    const adapters = useCollectionPage({
        sorting: {
            table: "adapters",
            fields: { kind: tx("类型 / Type"), revoked: tx("Status"), createdAt: tx("Created") },
        },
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
    const username = auth.watch("usernameBy") === "label" ? "Username field label" : "Username locator value";
    const password = auth.watch("passwordBy") === "label" ? "Password field label" : "Password locator value";
    const submit = auth.watch("submitBy") === "button" ? "Submit button name" : "Submit locator value";
    return (
        <section className="vq-identity-manager">
            {readOnly && <p>{tx("Archived Workspaces are read-only.")}</p>}
            <SettingsTabList
                tabs={identityTabs.map((section) => ({ ...section, label: tx(section.label) }))}
                selected={tab}
                prefix={tabPrefix}
                activate={setTab}
                label={tx("Authentication and credentials sections")}
                variant="default"
            />
            <SettingsPanel tab="adapters" prefix={tabPrefix} selected={tab}>
                <Section title={tx(identityTabs[0].label)}>
                    {!readOnly && (
                        <form
                            className="vq-identity-form vq-auth-adapter-form"
                            onSubmit={auth.handleSubmit((data) => {
                                const configuration = adapterConfiguration(data);
                                const issues = validateSchema("AuthAdapterConfigV1", configuration);
                                const names = new Map([
                                    ["usernameLocator", "usernameLabel"],
                                    ["passwordLocator", "passwordLabel"],
                                    ["submitLocator", "submitName"],
                                    ["challengeLocators", "challengeValues"],
                                ]);
                                setInvalidAdapterFields(
                                    new Set(
                                        issues.map(({ path }) => {
                                            const name = path.split("/")[1] ?? "";
                                            return names.get(name) ?? name;
                                        }),
                                    ),
                                );
                                if (issues.length) return;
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
                                            onValueChange={(value) => {
                                                field.onChange(value);
                                                setInvalidAdapterFields(new Set());
                                            }}
                                        >
                                            <SelectItem value="HTTP_BEARER">HTTP_BEARER</SelectItem>
                                            <SelectItem value="HTTP_SESSION">HTTP_SESSION</SelectItem>
                                            <SelectItem value="BROWSER_SSO">BROWSER_SSO</SelectItem>
                                        </Select>
                                    </Field>
                                )}
                            />
                            {adapterField("identityPath", "身份路径 / Identity path", "Identity path hint")}
                            {adapterField("identityPointer", "Identity field path", "Identity field path example")}
                            {authKind === "HTTP_SESSION" &&
                                adapterField("loginPath", "登录路径 / Login path", "Login path hint")}
                            {authKind === "BROWSER_SSO" && (
                                <>
                                    <p>{tx("Browser login setup hint")}</p>
                                    {loginChoice("submitMode", "Submission mode", ["FORM", "SCRIPT"])}
                                    {browserLoginFields.map(({ name, label }) =>
                                        adapterField(name, label, `${label} hint`),
                                    )}
                                    {adapterField("callbackOrigin", "Callback origin", "Callback origin hint", false)}
                                    {adapterField(
                                        "landingPath",
                                        "Landing path",
                                        "Landing path hint",
                                        !!auth.watch("callbackOrigin"),
                                    )}
                                    {loginChoice("usernameBy", "Username locator", inputMethods)}
                                    {adapterField("usernameLabel", username, username + " hint")}
                                    {loginChoice("passwordBy", "Password locator", inputMethods)}
                                    {adapterField("passwordLabel", password, password + " hint")}
                                    {loginChoice("submitBy", "Submit locator", ["button", "id", "text"])}
                                    {adapterField("submitName", submit, submit + " hint")}
                                    {loginChoice("challengeBy", "Challenge locator", inputMethods)}
                                    {adapterField(
                                        "challengeValues",
                                        "Challenge values",
                                        "Challenge values hint",
                                        false,
                                    )}
                                </>
                            )}
                            <div className="vq-identity-form-actions">
                                <Button ref={authSubmit} type="submit" disabled={busy}>
                                    {tx("创建适配器版本 / Create adapter version")}
                                </Button>
                            </div>
                        </form>
                    )}
                    {adapters.error && <ErrorState error={adapters.error} retry={() => void adapters.refetch()} />}
                    {!adapters.isError && (
                        <DataTable
                            label={tx("Authentication adapter versions")}
                            view={adapterTable}
                            searchLabel={tx("Search adapter versions")}
                            searchHint={tx("Adapter search guidance")}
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
                                { label: tx("Status"), value: ({ revoked }) => versionStatusLabel(revoked) },
                            ]}
                        >
                            <TableViewport>
                                <Table appearance="standard" aria-label={tx("Authentication adapter versions")}>
                                    <thead>
                                        <tr>
                                            <th scope="col">{tx("类型 / Type")}</th>
                                            <th scope="col">{tx("身份路径 / Identity path")}</th>
                                            <th scope="col">{tx("Identity field path")}</th>
                                            <th scope="col">{tx("Version ID")}</th>
                                            <th scope="col" className="vq-table-center vq-table-compact">
                                                {tx("Status")}
                                            </th>
                                            <TableActionHeader />
                                        </tr>
                                    </thead>
                                    <TableBody columns={6} loading={adapters.isFetching && !adapterTable.rows.length}>
                                        {adapterTable.filteredCount === 0 && (
                                            <tr>
                                                <TableStateCell colSpan={6}>
                                                    {tx(
                                                        adapterTable.search
                                                            ? "No matching adapter versions."
                                                            : "尚无适配器 / No adapters.",
                                                    )}
                                                </TableStateCell>
                                            </tr>
                                        )}
                                        {adapterTable.rows.map((version) => (
                                            <tr key={version.versionId} tabIndex={-1}>
                                                <AdapterVersionCells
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
                                            </tr>
                                        ))}
                                    </TableBody>
                                </Table>
                            </TableViewport>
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
                            noValidate
                            onSubmit={credential.handleSubmit((data) => {
                                const rotate = data.mode === "rotate";
                                const targetRef = rotate ? rotationDraft : data.secretRef;
                                if (!targetRef) return;
                                const identities = parseAllowedIdentities(data.identities);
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
                                                        credential.clearErrors("secretRef");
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
                                        <CredentialReferenceCombobox
                                            adapter={adapter}
                                            workspaceId={workspaceId}
                                            scope={scope}
                                            value={rotationDraft}
                                            disabled={busy}
                                            onChange={(value) => {
                                                setRotationDraft(value);
                                                clearSecret();
                                            }}
                                        />
                                    </div>
                                ) : (
                                    <div className="vq-credential-target-field">
                                        <Field
                                            label={tx("引用 Key / Secret ref")}
                                            hint={tx("New credential reference hint")}
                                            invalid={!!credentialErrors.secretRef}
                                            required
                                        >
                                            <input
                                                required
                                                {...newRef}
                                                onFocus={() => credential.clearErrors("secretRef")}
                                            />
                                        </Field>
                                    </div>
                                )}
                            </div>
                            <div className="vq-identity-wide">
                                <Field
                                    label={tx("Allowed identities")}
                                    hint={tx("Allowed credential identities hint")}
                                    invalid={!!credentialErrors.identities}
                                    required
                                >
                                    <input
                                        type="text"
                                        required
                                        {...credential.register("identities", {
                                            required: true,
                                            validate: (value) => parseAllowedIdentities(value).length > 0,
                                        })}
                                        onFocus={() => credential.clearErrors("identities")}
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
                                            invalid={!!credentialErrors.token}
                                            required
                                        >
                                            <input
                                                type="password"
                                                autoComplete="new-password"
                                                required
                                                {...credential.register("token", {
                                                    required: true,
                                                })}
                                                onFocus={() => credential.clearErrors("token")}
                                            />
                                        </Field>
                                    </div>
                                ) : (
                                    <>
                                        <div className="vq-credential-target-field">
                                            <Field
                                                label={tx("用户名 / Username")}
                                                hint={tx("Session credential username hint")}
                                                invalid={!!credentialErrors.username}
                                                required
                                            >
                                                <input
                                                    autoComplete="off"
                                                    required
                                                    {...credential.register("username", {
                                                        required: true,
                                                    })}
                                                    onFocus={() => credential.clearErrors("username")}
                                                />
                                            </Field>
                                        </div>
                                        <div className="vq-credential-target-field">
                                            <Field
                                                label={tx("密码 / Password")}
                                                hint={tx("Session credential password hint")}
                                                invalid={!!credentialErrors.password}
                                                required
                                            >
                                                <input
                                                    type="password"
                                                    autoComplete="new-password"
                                                    required
                                                    {...credential.register("password", {
                                                        required: true,
                                                    })}
                                                    onFocus={() => credential.clearErrors("password")}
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
                                    disabled={busy || (rotating && !rotationDraft)}
                                >
                                    {tx("保存凭证新版本 / Save credential version")}
                                </Button>
                            </div>
                        </form>
                    )}
                    {!rotating && credentials.error && (
                        <ErrorState error={credentials.error} retry={() => void credentials.refetch()} />
                    )}
                    {!credentials.isError && (
                        <DataTable
                            label={tx("Credential version list")}
                            view={credentialTable}
                            searchLabel={tx("Search credential versions")}
                            searchHint={tx("Credential search guidance")}
                            paginationLabel={tx("Credential table pagination")}
                            busy={busy || credentials.isFetching || credentials.isError}
                            exportColumns={[
                                { label: tx("引用 Key / Secret ref"), value: ({ secretRef }) => secretRef },
                                { label: tx("Version ID"), value: ({ versionId }) => versionId },
                                {
                                    label: tx("Allowed identities"),
                                    value: ({ allowedIdentityIds }) => allowedIdentityIds.join(", "),
                                },
                                { label: tx("Status"), value: ({ revoked }) => versionStatusLabel(revoked) },
                            ]}
                        >
                            <TableViewport>
                                <Table appearance="standard" aria-label={tx("Credential version list")}>
                                    <thead>
                                        <tr>
                                            <th scope="col">{tx("引用 Key / Secret ref")}</th>
                                            <th scope="col">{tx("Version ID")}</th>
                                            <th scope="col">{tx("Allowed identities")}</th>
                                            <th scope="col" className="vq-table-center vq-table-compact">
                                                {tx("Status")}
                                            </th>
                                            <TableActionHeader />
                                        </tr>
                                    </thead>
                                    <TableBody
                                        columns={5}
                                        loading={credentials.isFetching && !credentialTable.rows.length}
                                    >
                                        {credentialTable.filteredCount === 0 && (
                                            <tr>
                                                <TableStateCell colSpan={5}>
                                                    {tx(
                                                        credentialTable.search
                                                            ? "No matching credential versions."
                                                            : "尚无凭证 / No credentials.",
                                                    )}
                                                </TableStateCell>
                                            </tr>
                                        )}
                                        {credentialTable.rows.map((version) => {
                                            const { secretRef, versionId, allowedIdentityIds, revoked } = version;
                                            return (
                                                <tr key={versionId} tabIndex={-1}>
                                                    <td>
                                                        <code>{secretRef}</code>
                                                    </td>
                                                    <td>
                                                        <code className="vq-user-id" data-vq-identifier>
                                                            <UuidText>{versionId}</UuidText>
                                                        </code>
                                                    </td>
                                                    <td data-vq-identifier>
                                                        <UuidText>{allowedIdentityIds.join(", ")}</UuidText>
                                                    </td>
                                                    <td>
                                                        <VersionStatus revoked={revoked} />
                                                    </td>
                                                    <TableActionCell>
                                                        <RowActions>
                                                            <CredentialDetails version={version} />
                                                            {!readOnly && (
                                                                <RevokeVersionButton
                                                                    kind="credential"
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
                                                        </RowActions>
                                                    </TableActionCell>
                                                </tr>
                                            );
                                        })}
                                    </TableBody>
                                </Table>
                            </TableViewport>
                        </DataTable>
                    )}
                </Section>
            </SettingsPanel>
        </section>
    );
}
