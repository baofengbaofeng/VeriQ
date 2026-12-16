import type { PlatformComponents } from "@veriq/contracts";
import { Checkbox } from "@veriq/ui";
import { useId, useMemo, useState, type ReactElement } from "react";
import { Field, SelectItem } from "../../../components";
import { PagedSearchCombobox } from "../../../components/PagedSearchCombobox";
import { tx } from "../../../i18n/locale";
import { CloudResourceAdapter } from "../../resources/adapters";
import { ConnectionInput, ConnectionSelect } from "./ConnectionFields";

import { DatabaseEvidencePolicy, type DatabasePolicy } from "./DatabaseEvidencePolicy";

type Settings = PlatformComponents["schemas"]["EvidenceConnectionDatabaseSettings"];
const ports = { MYSQL: 3306, POSTGRESQL: 5432, ORACLE: 1521, MONGODB: 27017 } as const;
const engines = { MYSQL: "MySQL", POSTGRESQL: "PostgreSQL", ORACLE: "Oracle", MONGODB: "MongoDB" };
const identifier = "[A-Za-z_][A-Za-z0-9_]{0,62}";

export function sameDatabaseRecipient(previous: Settings, next: Settings) {
    return (["engine", "host", "port", "database", "username", "authDatabase", "replicaSet"] as const).every(
        (key) => previous[key] === next[key],
    );
}

export function readDatabaseSettings(form: FormData, policy: DatabasePolicy): Settings {
    const text = (key: string) => String(form.get(key) ?? "").trim();
    const optional = (key: "schema" | "authDatabase" | "replicaSet") => (text(key) ? { [key]: text(key) } : {});
    return {
        engine: text("engine") as Settings["engine"],
        host: text("host"),
        port: Number(text("port")),
        database: text("database"),
        username: text("username"),
        environmentId: text("environmentId"),
        ...optional("schema"),
        ...optional("authDatabase"),
        ...optional("replicaSet"),
        allowExploration: form.has("explore"),
        ...policy,
    };
}

export function DatabaseSettingsFields({
    workspaceId,
    initial,
    policy,
    onPolicyChange,
    onEditingChange,
    missingObject,
    passwordField,
    busy,
}: {
    workspaceId: string;
    initial?: Settings;
    policy: DatabasePolicy;
    onPolicyChange: (policy: DatabasePolicy) => void;
    missingObject: boolean;
    onEditingChange: (editing: boolean) => void;
    passwordField: ReactElement;
    busy: boolean;
}) {
    const id = useId();
    const adapter = useMemo(() => new CloudResourceAdapter(workspaceId), [workspaceId]);
    const [environment, setEnvironment] = useState(initial?.environmentId ?? "");
    const [engine, setEngine] = useState<Settings["engine"]>(initial?.engine ?? "MYSQL");
    return (
        <>
            <ConnectionSelect
                label="Database engine"
                hint="Choose the engine used by the evidence source."
                disabled={busy}
                value={engine}
                onChange={(next) => setEngine(next as Settings["engine"])}
            >
                {Object.entries(engines).map(([key, label]) => (
                    <SelectItem key={key} value={key}>
                        {label}
                    </SelectItem>
                ))}
            </ConnectionSelect>
            <input type="hidden" name="engine" value={engine} />
            <ConnectionInput
                required
                name="host"
                label="Database host"
                defaultValue={initial?.host}
                maxLength={255}
                hint="Enter the hostname approved by the installation."
            />
            <ConnectionInput
                required
                key={engine}
                name="port"
                label="Database port"
                type="number"
                min={1}
                max={65535}
                defaultValue={initial?.engine === engine ? initial.port : ports[engine]}
                hint="Enter a port from 1 through 65535."
            />
            <ConnectionInput
                required
                name="database"
                label="Database or service name"
                defaultValue={initial?.database}
                pattern={identifier}
                hint="Enter the approved database name or Oracle service."
            />
            <ConnectionInput
                required
                name="username"
                label="Database username"
                defaultValue={initial?.username}
                maxLength={100}
                hint="Use a dedicated account with read-only access."
            />
            {passwordField}
            {engine === "MONGODB" ? (
                <>
                    <ConnectionInput
                        name="authDatabase"
                        label="Authentication database"
                        defaultValue={initial?.authDatabase}
                        pattern={identifier}
                        hint="Enter the MongoDB authentication database if required."
                    />
                    <ConnectionInput
                        name="replicaSet"
                        label="Replica set"
                        defaultValue={initial?.replicaSet}
                        maxLength={63}
                        hint="Enter the replica set name if configured."
                    />
                </>
            ) : (
                <ConnectionInput
                    name="schema"
                    label="Database schema"
                    defaultValue={initial?.schema}
                    pattern={identifier}
                    hint="Enter the schema containing the approved objects."
                />
            )}
            <Field
                label={tx("环境 / Environment")}
                htmlFor={id}
                required
                hint={tx("Choose the workspace environment whose Runs may use this source.")}
            >
                <PagedSearchCombobox
                    id={id}
                    value={environment}
                    queryKey={["workspace", workspaceId, "database-evidence-environments"]}
                    read={(params, signal) =>
                        adapter.list({ ...params, kind: "ENVIRONMENT", excludeStatus: "ARCHIVED" }, signal)
                    }
                    readSelected={adapter.resource}
                    rowId={(row) => row.id}
                    rowLabel={(row) => row.name}
                    onChange={setEnvironment}
                    toggleLabel={tx("环境 / Environment")}
                    required
                    placeholder={tx("选择资源 / Select resource")}
                    emptyLabel={tx("No resources available.")}
                    loadingLabel={tx("Loading resources…")}
                    fallbackLabel={environment}
                    portal
                    disabled={busy}
                />
            </Field>
            <input type="hidden" name="environmentId" value={environment} />
            <DatabaseEvidencePolicy
                onEditingChange={onEditingChange}
                value={policy}
                onChange={onPolicyChange}
                missingObject={missingObject}
            />
            <label className="vq-evidence-checkbox" htmlFor={`${id}-explore-toggle`}>
                <Checkbox
                    id={`${id}-explore-toggle`}
                    name="explore"
                    defaultChecked={initial?.allowExploration ?? false}
                    aria-describedby={`${id}-explore`}
                />
                {tx("Allow read-only exploration")}
            </label>
            <span id={`${id}-explore`} className="vq-field-hint">
                {tx("Allow observations of the approved fields without applying a rule.")}
            </span>
        </>
    );
}
