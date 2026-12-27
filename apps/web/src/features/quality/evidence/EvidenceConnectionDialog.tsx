import type { DatabasePolicy } from "./DatabaseEvidencePolicy";
import { ConnectionInput, ConnectionSelect } from "./ConnectionFields";
import { DatabaseSettingsFields, readDatabaseSettings, sameDatabaseRecipient } from "./DatabaseSettingsFields";
import { IconButton } from "../../../components/Button";
import { Checkbox } from "@veriq/ui";
import * as Dialog from "@radix-ui/react-dialog";
import { useId, useRef, useState, type ComponentProps, type FormEvent } from "react";
import { Button, Field, Input, SelectItem, Textarea } from "../../../components";
import { Sheet } from "../../../components/Sheet";
import { SettingsPanel, SettingsTabList } from "../../../components/SettingsTabs";
import { useAction } from "../../../components/ui";
import { tx, useAppLocale } from "../../../i18n/locale";
import icons from "../../../styles/admin-icons.svg?no-inline";
import { request } from "../../../transport/api";
import {
    connectionKindLabel,
    elkAuthLabel,
    gitAuthLabel,
    logConnectionKinds,
    repositoryRoleLabel,
    type EvidenceConnection,
    type ElkAuth,
    type EvidenceConnectionSettings,
    type EvidenceConnectionUpdate,
    type EvidenceConnectionWrite,
    type GitAuth,
    type GitRole,
    type GitSettings,
    type LogConnectionKind,
} from "./evidence-connections";

type Kind = EvidenceConnectionSettings["kind"];
type CreationTab = LogConnectionKind | GitRole;
type SaveConnection = (body: EvidenceConnectionWrite, submitter: HTMLElement) => void;
const repositoryRoles = ["SOURCE", "KNOWLEDGE"] as const;
const nonblank = String.raw`.*\S.*`;
const httpsOrigin = String.raw`[Hh][Tt][Tt][Pp][Ss]://[^@\/?#]+/?`;
const httpsRepository = String.raw`[Hh][Tt][Tt][Pp][Ss]://[^@\/?#]+/[^?#]+`;
const sshRepository = String.raw`ssh://(?:[^@\/?#:]+@)?[^@\/?#]+/[^?#]+`;

export function EvidenceConnectionDialog({
    path,
    connection,
    section,
    workspaceId,
    signal,
    onSaved,
    fallbackId,
}: {
    path: string;
    connection?: EvidenceConnection;
    section: "git" | "logs" | "database";
    workspaceId: string;
    signal: AbortSignal;
    onSaved: () => void;
    fallbackId: string;
}) {
    const [open, setOpen] = useState(false);
    const [original, setOriginal] = useState<EvidenceConnection>();
    const action = useAction();
    const trigger = useRef<HTMLButtonElement>(null);
    const git = section === "git";
    const database = section === "database";
    const title = tx(
        connection
            ? "Edit evidence connection"
            : database
              ? "Add database connection"
              : git
                ? "Add Git repository"
                : "Add log connection",
    );

    function save(body: EvidenceConnectionWrite, submitter: HTMLElement) {
        if (action.busy || signal.aborted) return;
        void action.submit(
            async (complete) => {
                const resource = original ? `${path}/${encodeURIComponent(original.id)}` : path;
                const change: EvidenceConnectionWrite | EvidenceConnectionUpdate = original
                    ? { ...body, revision: original.revision }
                    : body;
                await request<EvidenceConnection>(resource, original ? "PUT" : "POST", change, signal);
                complete(tx("Evidence connection saved."), () => {
                    setOpen(false);
                    onSaved();
                });
            },
            { signal, waitingFrom: submitter, dismissible: false },
        );
    }

    const description = database
        ? tx("Configure read-only evidence for one environment.")
        : git || original?.kind === "GIT"
          ? tx("Set the repository location and access details for collecting source evidence.")
          : tx("Set the log source and access details for collecting execution logs.");

    return (
        <>
            {connection ? (
                <IconButton
                    ref={trigger}
                    tone="secondary"
                    title={title}
                    aria-label={tx("Edit connection {{name}}", { name: connection.name })}
                    aria-haspopup="dialog"
                    onClick={() => {
                        setOriginal(connection);
                        setOpen(true);
                    }}
                >
                    <svg aria-hidden="true" width="16" height="16">
                        <use href={`${icons}#edit`} />
                    </svg>
                </IconButton>
            ) : (
                <Button ref={trigger} size="regular" aria-haspopup="dialog" onClick={() => setOpen(true)}>
                    <svg aria-hidden="true" width="20" height="20" viewBox="0 0 20 20" fill="none">
                        <path d="M10 4v12M4 10h12" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
                    </svg>
                    {title}
                </Button>
            )}
            <Sheet
                resizable
                title={title}
                description={description}
                open={open}
                onOpenChange={(next) => !action.busy && setOpen(next)}
                fallbackFocus={{
                    get current() {
                        return trigger.current ?? document.getElementById(fallbackId);
                    },
                }}
            >
                {original ? (
                    <ConnectionForm
                        workspaceId={workspaceId}
                        connection={original}
                        kind={original.kind}
                        busy={action.busy}
                        onSave={save}
                    />
                ) : database ? (
                    <ConnectionForm workspaceId={workspaceId} kind="DATABASE" busy={action.busy} onSave={save} />
                ) : (
                    <ConnectionCreationTabs git={git} busy={action.busy} onSave={save} />
                )}
            </Sheet>
        </>
    );
}

function ConnectionCreationTabs({ git, busy, onSave }: { git: boolean; busy: boolean; onSave: SaveConnection }) {
    useAppLocale();
    const prefix = useId();
    const [selected, setSelected] = useState<CreationTab>(git ? "SOURCE" : "LOCAL");
    const tabs = git
        ? repositoryRoles.map((id) => ({ id, label: tx(repositoryRoleLabel[id]) }))
        : logConnectionKinds.map((id) => ({ id, label: tx(connectionKindLabel[id]) }));

    return (
        <>
            <SettingsTabList
                tabs={tabs}
                selected={selected}
                prefix={prefix}
                activate={(tab) => {
                    if (!busy) setSelected(tab);
                }}
                label={tx(git ? "Repository role" : "Connection type")}
                variant="default"
            />
            {tabs.map(({ id }) => (
                <SettingsPanel key={id} tab={id} prefix={prefix} selected={selected}>
                    {id === "SOURCE" || id === "KNOWLEDGE" ? (
                        <ConnectionForm kind="GIT" repositoryRole={id} busy={busy || id !== selected} onSave={onSave} />
                    ) : (
                        <ConnectionForm kind={id} busy={busy || id !== selected} onSave={onSave} />
                    )}
                </SettingsPanel>
            ))}
        </>
    );
}

function ConnectionForm({
    connection,
    kind,
    repositoryRole,
    workspaceId,
    busy,
    onSave,
}: {
    connection?: EvidenceConnection;
    kind: Kind;
    repositoryRole?: GitRole;
    workspaceId?: string;
    busy: boolean;
    onSave: SaveConnection;
}) {
    useAppLocale();
    const enabledId = useId();
    const initialDatabase = connection?.kind === "DATABASE" ? connection.settings : undefined;
    const [policy, setPolicy] = useState<DatabasePolicy>(() => ({
        objects: initialDatabase?.objects ?? [],
        rules: initialDatabase?.rules ?? [],
    }));
    const [editingObject, setEditingObject] = useState(false);
    const [missingCredential, setMissingCredential] = useState(false);
    const [missingObject, setMissingObject] = useState(false);
    const initialGit = connection?.kind === "GIT" ? connection.settings : undefined;
    const [role, setRole] = useState<GitRole>(initialGit?.role ?? repositoryRole ?? "SOURCE");
    const [auth, setAuth] = useState<GitAuth>(initialGit?.auth ?? "NONE");
    const initialElk = connection?.kind === "ELK" ? connection.settings : undefined;
    const originalElkAuth = initialElk?.auth ?? (initialElk && !connection?.credentialConfigured ? "NONE" : "API_KEY");
    const [elkAuth, setElkAuth] = useState<ElkAuth>(originalElkAuth);
    const needsKey = kind === "SSH" || (kind === "GIT" && auth === "SSH_KEY");
    const needsSecret =
        kind === "DATABASE" ||
        needsKey ||
        (kind === "GIT" && auth === "HTTPS_TOKEN") ||
        (kind === "ELK" && elkAuth !== "NONE");
    const modeChanged =
        (kind === "GIT" && initialGit?.auth !== auth) || (kind === "ELK" && originalElkAuth !== elkAuth);
    const required = needsSecret && (!connection?.credentialConfigured || modeChanged);

    function submit(event: FormEvent<HTMLFormElement>) {
        event.preventDefault();
        if (busy || editingObject) return;
        const form = event.currentTarget;
        const data = new FormData(form);
        if (kind === "DATABASE" && !policy.objects.length) {
            setMissingObject(true);
            form.querySelector<HTMLElement>("[data-add-evidence-object]")?.focus();
            return;
        }
        const settings = readSettings(kind, data, role, auth, elkAuth, policy);
        const secret = String(data.get("secret") ?? "");
        const sameTarget = connection ? sameCredentialTarget(connection, settings) : false;
        const keepSecret = connection?.credentialConfigured && sameTarget;
        if (!secret.trim() && needsSecret && !keepSecret) {
            credentialInput(form)?.focus();
            setMissingCredential(true);
            return;
        }
        const submitter = (event.nativeEvent as SubmitEvent).submitter ?? form.querySelector("button[type=submit]");
        if (!(submitter instanceof HTMLElement)) return;
        const clearSecret = connection?.credentialConfigured && !sameTarget;
        onSave(
            {
                name: textValue(data, "name"),
                enabled: data.has("enabled"),
                ...settings,
                ...(secret.trim() ? { secret } : clearSecret ? { secret: null } : {}),
            },
            submitter,
        );
    }

    return (
        <form
            className="vq-evidence-form"
            autoComplete="off"
            onChange={() => setMissingCredential(false)}
            onSubmit={submit}
        >
            <fieldset className="vq-evidence-fields" disabled={busy}>
                <ConnectionInput
                    label="Connection name"
                    name="name"
                    defaultValue={connection?.name}
                    required
                    maxLength={200}
                    pattern={nonblank}
                    hint="Enter a name to identify this connection."
                />
                {connection && (
                    <ConnectionSelect
                        label="Connection type"
                        hint="The connection type is fixed when the connection is created."
                        disabled
                        value={kind}
                    >
                        <SelectItem value={kind}>{tx(connectionKindLabel[kind])}</SelectItem>
                    </ConnectionSelect>
                )}
                {kind === "DATABASE" && workspaceId && (
                    <DatabaseSettingsFields
                        workspaceId={workspaceId}
                        initial={initialDatabase}
                        policy={policy}
                        onPolicyChange={setPolicy}
                        onEditingChange={setEditingObject}
                        missingObject={missingObject && !policy.objects.length}
                        passwordField={
                            <CredentialField
                                privateKey={false}
                                label="Database password"
                                required={required}
                                invalid={missingCredential}
                            />
                        }
                        busy={busy}
                    />
                )}
                <LogSettingsFields kind={kind} connection={connection} />
                {kind === "ELK" && (
                    <>
                        <ConnectionSelect
                            label="Elasticsearch authentication"
                            hint="Choose the authentication method required by your Elasticsearch cluster."
                            value={elkAuth}
                            onChange={(value) => setElkAuth(value === "BASIC" || value === "API_KEY" ? value : "NONE")}
                            disabled={busy}
                        >
                            {Object.entries(elkAuthLabel).map(([value, label]) => (
                                <SelectItem key={value} value={value}>
                                    {tx(label)}
                                </SelectItem>
                            ))}
                        </ConnectionSelect>
                        {elkAuth === "BASIC" && (
                            <ConnectionInput
                                label="Elasticsearch username"
                                name="username"
                                defaultValue={initialElk?.username}
                                pattern={String.raw`[^:]*\S[^:]*`}
                                required
                                maxLength={100}
                                hint="Enter the Elasticsearch read-only account name."
                            />
                        )}
                    </>
                )}
                {kind === "GIT" && (
                    <GitSettingsFields
                        initial={initialGit}
                        auth={auth}
                        role={role}
                        disabled={busy}
                        onAuth={setAuth}
                        onRole={repositoryRole ? undefined : setRole}
                    />
                )}
                {kind !== "DATABASE" && needsSecret && (
                    <CredentialField
                        key={`${kind}/${auth}/${elkAuth}`}
                        hint={
                            kind === "GIT" && required
                                ? needsKey
                                    ? "Paste the complete OpenSSH private key, including its first and last lines."
                                    : "Enter a token with read access to this repository."
                                : undefined
                        }
                        invalid={missingCredential}
                        privateKey={needsKey}
                        label={
                            kind === "ELK" ? (elkAuth === "BASIC" ? "Password" : "Elasticsearch API key") : undefined
                        }
                        required={required}
                    />
                )}
            </fieldset>
            <div className="vq-evidence-form-footer">
                <div className="vq-field">
                    <label className="vq-evidence-checkbox" htmlFor={enabledId}>
                        <Checkbox
                            id={enabledId}
                            aria-describedby={enabledId + "-hint"}
                            name="enabled"
                            disabled={busy}
                            defaultChecked={connection?.enabled ?? true}
                        />
                        {tx("Enable connection")}
                    </label>
                    <small id={enabledId + "-hint"} className="vq-field-hint">
                        {tx("Enable connection hint")}
                    </small>
                </div>
                <div className="vq-workspace-form-actions">
                    <Dialog.Close asChild>
                        <Button tone="secondary" disabled={busy}>
                            {tx("Cancel")}
                        </Button>
                    </Dialog.Close>
                    <Button type="submit" disabled={busy || editingObject}>
                        {tx("Save connection")}
                    </Button>
                </div>
            </div>
        </form>
    );
}

function LogSettingsFields({ kind, connection }: { kind: Kind; connection?: EvidenceConnection }) {
    const ssh = connection?.kind === "SSH" ? connection.settings : undefined;
    const elk = connection?.kind === "ELK" ? connection.settings : undefined;
    const paths = connection?.kind === "LOCAL" ? connection.settings.paths : ssh?.paths;
    if (kind === "GIT" || kind === "DATABASE") return null;
    return (
        <>
            {kind === "SSH" && (
                <>
                    <ConnectionInput
                        label="SSH host"
                        name="host"
                        defaultValue={ssh?.host}
                        pattern={nonblank}
                        maxLength={255}
                        hint="Enter an SSH hostname the VeriQ server can reach."
                        required
                    />
                    <ConnectionInput
                        label="SSH port"
                        name="port"
                        type="number"
                        defaultValue={ssh?.port ?? 22}
                        min={1}
                        max={65535}
                        step={1}
                        hint="Enter a port from 1 through 65535."
                        required
                    />
                    <ConnectionInput
                        label="SSH username"
                        name="username"
                        defaultValue={ssh?.username}
                        pattern={nonblank}
                        maxLength={100}
                        hint="Enter the SSH account name."
                        required
                    />
                </>
            )}
            {kind === "ELK" ? (
                <>
                    <ConnectionInput
                        label="Elasticsearch URL"
                        name="url"
                        type="url"
                        maxLength={512}
                        pattern={httpsOrigin}
                        defaultValue={elk?.url}
                        hint="Enter an HTTPS origin the VeriQ server can reach. Omit the path."
                        required
                    />
                    <ConnectionLines
                        label="Elasticsearch indices"
                        name="indices"
                        hint="Enter one Elasticsearch index per line."
                        values={elk?.indices}
                    />
                </>
            ) : (
                <ConnectionLines
                    label="Log file paths"
                    name="paths"
                    hint={
                        kind === "SSH"
                            ? "Enter one absolute file path on the SSH host per line."
                            : "Enter one absolute file path the VeriQ server can read per line."
                    }
                    values={paths}
                />
            )}
        </>
    );
}

function GitSettingsFields({
    initial,
    auth,
    role,
    disabled,
    onAuth,
    onRole,
}: {
    initial?: GitSettings;
    auth: GitAuth;
    role: GitRole;
    disabled: boolean;
    onAuth: (auth: GitAuth) => void;
    onRole?: (role: GitRole) => void;
}) {
    return (
        <>
            {onRole && (
                <ConnectionSelect
                    label="Repository role"
                    hint="Choose source code for application code or knowledge for documentation."
                    value={role}
                    onChange={(value) => onRole(value === "KNOWLEDGE" ? "KNOWLEDGE" : "SOURCE")}
                    disabled={disabled}
                >
                    {repositoryRoles.map((value) => (
                        <SelectItem key={value} value={value}>
                            {tx(repositoryRoleLabel[value])}
                        </SelectItem>
                    ))}
                </ConnectionSelect>
            )}
            <ConnectionSelect
                label="Git authentication"
                hint="Choose how VeriQ authenticates when reading this repository."
                value={auth}
                onChange={(value) => onAuth(value === "SSH_KEY" || value === "HTTPS_TOKEN" ? value : "NONE")}
                disabled={disabled}
            >
                {Object.entries(gitAuthLabel).map(([value, label]) => (
                    <SelectItem key={value} value={value}>
                        {tx(label)}
                    </SelectItem>
                ))}
            </ConnectionSelect>
            <ConnectionInput
                label="Repository URL"
                name="url"
                type="url"
                maxLength={512}
                pattern={auth === "SSH_KEY" ? sshRepository : httpsRepository}
                defaultValue={initial?.url}
                hint={
                    auth === "SSH_KEY"
                        ? "Enter an SSH repository URL the VeriQ server can reach."
                        : "Enter an HTTPS repository URL the VeriQ server can reach. Omit credentials."
                }
                required
            />
            <ConnectionInput
                label="Branch"
                name="branch"
                maxLength={200}
                pattern={nonblank}
                defaultValue={initial?.branch}
                hint="Enter the exact Git branch name."
                required
            />
            {auth !== "NONE" && (
                <ConnectionInput
                    label="Git username"
                    name="username"
                    maxLength={100}
                    defaultValue={initial?.username}
                    hint={
                        auth === "HTTPS_TOKEN"
                            ? "Enter a Git username if the HTTPS host requires one."
                            : "Enter a Git username if it is not in the SSH URL."
                    }
                />
            )}
        </>
    );
}

function ConnectionLines({
    label,
    name,
    hint,
    values,
}: {
    label: string;
    name: string;
    hint: string;
    values?: string[];
}) {
    const id = useId();
    return (
        <Field label={tx(label)} htmlFor={id} hint={tx(hint)} required>
            <Textarea
                id={id}
                name={name}
                rows={3}
                defaultValue={values?.join("\n")}
                required
                onChange={(event) => {
                    const field = event.currentTarget;
                    field.setCustomValidity(field.value.trim() ? "" : tx(hint));
                }}
            />
        </Field>
    );
}

function PrivateKeyInput(props: ComponentProps<typeof Textarea>) {
    const [visible, setVisible] = useState(false);
    const toggleLabel = tx(visible ? "Hide private key" : "Show private key");
    return (
        <div className="vq-evidence-key-input">
            <Textarea
                {...props}
                rows={3}
                maxLength={16384}
                autoComplete="new-password"
                autoCapitalize="off"
                spellCheck={false}
                className={visible ? undefined : "vq-evidence-private-key"}
            />
            <IconButton
                tone="ghost"
                aria-label={toggleLabel}
                title={toggleLabel}
                aria-controls={props.id}
                onClick={() => setVisible(!visible)}
            >
                <svg aria-hidden="true" width="18" height="18" viewBox="0 0 24 24">
                    <use href={`${icons}#view`} />
                    {!visible && <path d="m3 3 18 18" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" />}
                </svg>
            </IconButton>
        </div>
    );
}

function CredentialField({
    invalid,
    privateKey,
    label,
    hint,
    required,
}: {
    invalid: boolean;
    privateKey: boolean;
    label?: string;
    hint?: string;
    required: boolean;
}) {
    const id = useId();
    const credentialHint = tx(
        hint ??
            (required
                ? "Enter a credential for this connection."
                : "Enter a new credential to rotate it or change the destination."),
    );
    return (
        <Field
            label={tx(label ?? (privateKey ? "SSH private key" : "Access token"))}
            htmlFor={id}
            invalid={invalid}
            hint={invalid ? tx("Enter a credential for this connection.") : credentialHint}
            required={required}
        >
            {privateKey ? (
                <PrivateKeyInput id={id} name="secret" required={required} />
            ) : (
                <Input
                    id={id}
                    name="secret"
                    type="password"
                    required={required}
                    maxLength={4096}
                    autoComplete="new-password"
                />
            )}
        </Field>
    );
}

function credentialInput(form: HTMLFormElement) {
    const control = form.elements.namedItem("secret");
    return control instanceof HTMLInputElement || control instanceof HTMLTextAreaElement ? control : undefined;
}

function textValue(form: FormData, name: string) {
    return String(form.get(name) ?? "").trim();
}

function readSettings(
    kind: Kind,
    form: FormData,
    role: GitRole,
    auth: GitAuth,
    elkAuth: ElkAuth,
    policy: DatabasePolicy,
): EvidenceConnectionSettings {
    const lines = (name: string) =>
        textValue(form, name)
            .split(/\r?\n/)
            .map((line) => line.trim())
            .filter(Boolean);
    switch (kind) {
        case "DATABASE":
            return { kind, settings: readDatabaseSettings(form, policy) };
        case "LOCAL":
            return { kind, settings: { paths: lines("paths") } };
        case "ELK":
            return {
                kind,
                settings: {
                    url: textValue(form, "url"),
                    indices: lines("indices"),
                    auth: elkAuth,
                    ...(elkAuth === "BASIC" ? { username: textValue(form, "username") } : {}),
                },
            };
        case "SSH":
            return {
                kind,
                settings: {
                    host: textValue(form, "host"),
                    port: Number(textValue(form, "port")),
                    username: textValue(form, "username"),
                    paths: lines("paths"),
                },
            };
        case "GIT": {
            const username = textValue(form, "username");
            return {
                kind,
                settings: {
                    url: textValue(form, "url"),
                    branch: textValue(form, "branch"),
                    role,
                    auth,
                    ...(username ? { username } : {}),
                },
            };
        }
    }
}

function sameCredentialTarget(previous: EvidenceConnection, next: EvidenceConnectionSettings): boolean {
    switch (next.kind) {
        case "DATABASE":
            return previous.kind === "DATABASE" && sameDatabaseRecipient(previous.settings, next.settings);
        case "GIT":
            return (
                previous.kind === "GIT" &&
                previous.settings.url === next.settings.url &&
                previous.settings.auth === next.settings.auth &&
                (previous.settings.username ?? "") === (next.settings.username ?? "")
            );
        case "SSH":
            return (
                previous.kind === "SSH" &&
                previous.settings.host === next.settings.host &&
                previous.settings.port === next.settings.port &&
                previous.settings.username === next.settings.username
            );
        case "ELK":
            return (
                previous.kind === "ELK" &&
                previous.settings.url === next.settings.url &&
                (previous.settings.auth ?? "API_KEY") === next.settings.auth &&
                previous.settings.username === next.settings.username
            );
        case "LOCAL":
            return true;
    }
}
