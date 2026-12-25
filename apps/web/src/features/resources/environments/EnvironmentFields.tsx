/**
 * Environment DSL form fields: business-role identity references store only fixed version UUIDs and never embed a
 * password or session. allowedIdentityIds is a string list.
 * Works with IdentityManager; secretRef references credential metadata only.
 */

import { EnvironmentValues } from "./EnvironmentValues";
import { RoleTable } from "./RoleTable";
import { IdentityVersions } from "./IdentityVersions";
import { tx, useAppLocale } from "../../../i18n/locale";
import { useId, type ReactNode } from "react";
import { Field, List, ResourceListSection, ResourceRowAction, StringList, useValue, useSet } from "../fields";
import { Section } from "@veriq/ui";
import { AddIcon, IconButton } from "../../../components/Button";
/**
 * Edits authAdapter/secret version references and allowedIdentityIds under the given RHF path. When role=true, a
 * roleKey is additionally required; the comment warns against saving plaintext.
 */
export function IdentityFields({
    path,
    role = false,
    searchable = false,
}: {
    path: string;
    role?: boolean;
    searchable?: boolean;
}) {
    useAppLocale();
    return (
        <>
            {role && (
                <Field
                    name={`${path}.roleKey`}
                    label={tx("业务角色 Key / Role key")}
                    hint={tx("Use a stable key such as reader.")}
                />
            )}
            {searchable ? (
                <IdentityVersions path={path} role={role} />
            ) : (
                <>
                    <Field
                        name={`${path}.authAdapterVersionId`}
                        label={tx("认证适配器固定版本 / Auth adapter version UUID")}
                        hint={tx("Enter the UUID of a published version.")}
                    />
                    <Field
                        name={`${path}.secretRef`}
                        label={tx("凭证引用 / Secret reference")}
                        hint={tx("Use the credential reference key from Workspace settings.")}
                    />
                    <Field
                        name={`${path}.secretVersionId`}
                        label={tx("凭证固定版本 / Secret version UUID")}
                        hint={tx("Enter the UUID of a published version.")}
                    />
                </>
            )}
            {searchable ? (
                <EnvironmentValues
                    name={`${path}.allowedIdentityIds`}
                    label={tx("允许身份 ID / Allowed identity IDs")}
                />
            ) : (
                <StringList name={`${path}.allowedIdentityIds`} label={tx("允许身份 ID / Allowed identity IDs")} />
            )}
            <small>
                {tx("只保存固定版本引用，不包含密码或会话 / Version references only, no credentials or sessions.")}
            </small>
        </>
    );
}
/**
 * Environment document root fields: fixture identity, role mappings, and browser-related configuration entries.
 * fixtureIdentity may be an empty object and is allowed to start as an empty-object placeholder before being
 * filled in.
 * Reads and writes go only through useValue/useSet; saving is triggered by the resource editor toolbar.
 */
export function EnvironmentFields({
    authenticationSettings,
    authoring,
}: {
    authenticationSettings?: ReactNode;
    authoring?: { readOnly: boolean; busy: boolean };
}) {
    useAppLocale();
    const originHint = useId();
    const addLabel = tx("添加独立 Fixture 身份 / Add fixture identity");
    const fixture = useValue<unknown>("content.document.fixtureIdentity"),
        set = useSet();
    return (
        <div className={authoring ? "vq-case-settings-fields vq-environment-fields" : undefined}>
            <Section title={tx("Environment connection settings")}>
                <div className={authoring ? "vq-case-basics vq-environment-connection" : "vq-fields"}>
                    <Field
                        name="content.document.baseURL"
                        label={tx("前端 URL / Frontend URL")}
                        hint={tx("Enter an absolute HTTP or HTTPS URL.")}
                    />
                    <Field
                        name="content.document.apiBaseURL"
                        label={tx("API URL")}
                        hint={tx("Enter an absolute HTTP or HTTPS URL.")}
                    />
                    <Field
                        name="content.document.locale"
                        label={tx("语言 / Locale")}
                        hint={tx("Use a language tag such as zh-CN.")}
                    />
                    <Field
                        name="content.document.timezone"
                        label={tx("时区 / Timezone")}
                        hint={tx("Use a timezone such as Asia/Shanghai.")}
                    />
                    <Field
                        name="content.document.buildSha"
                        label={tx("应用构建 SHA / Build SHA")}
                        hint={tx("Build SHA guidance")}
                        optional
                    />
                </div>
                {authoring ? (
                    <EnvironmentValues
                        name="content.document.allowedOrigins"
                        describedBy={originHint}
                        label={tx("允许来源 / Allowed origins")}
                        required
                    />
                ) : (
                    <StringList
                        name="content.document.allowedOrigins"
                        describedBy={originHint}
                        label={tx("允许来源 / Allowed origins")}
                    />
                )}
                <p id={originHint} className="vq-field-hint">
                    {tx("Allowed origin wildcard guidance")}
                </p>
            </Section>
            {authoring ? (
                <RoleTable
                    {...authoring}
                    fields={(path) => <IdentityFields path={path} role searchable />}
                    settings={authenticationSettings}
                />
            ) : (
                <>
                    {authenticationSettings && <div>{authenticationSettings}</div>}
                    <List
                        name="content.document.roles"
                        title={tx("业务角色身份 / Business role identities")}
                        initial={() => ({
                            roleKey: "reader",
                            authAdapterVersionId: "",
                            secretRef: "business",
                            secretVersionId: "",
                            allowedIdentityIds: [],
                        })}
                    >
                        {(path) => <IdentityFields path={path} role />}
                    </List>
                </>
            )}
            <ResourceListSection
                title={tx("Fixture identity")}
                action={
                    authoring?.readOnly ? null : fixture ? (
                        <ResourceRowAction
                            label={tx("移除 Fixture 身份 / Remove fixture identity")}
                            icon="remove"
                            disabled={authoring?.busy}
                            onClick={() => {
                                set("content.document.fixtureIdentity", undefined);
                                set("content.document.fixtureBaseURL", undefined);
                            }}
                        />
                    ) : (
                        <IconButton
                            tone="ghost"
                            aria-label={addLabel}
                            tooltip={addLabel}
                            disabled={authoring?.busy}
                            onClick={() => {
                                set("content.document.fixtureIdentity", {
                                    authAdapterVersionId: "",
                                    secretRef: "fixture",
                                    secretVersionId: "",
                                    allowedIdentityIds: [],
                                });
                                set("content.document.fixtureBaseURL", "http://localhost:3000");
                            }}
                        >
                            <AddIcon />
                        </IconButton>
                    )
                }
            >
                {fixture ? (
                    <div className={authoring ? "vq-case-basics" : "vq-fields"}>
                        <Field
                            name="content.document.fixtureBaseURL"
                            label={tx("Fixture URL")}
                            hint={tx("Enter an absolute HTTP or HTTPS URL.")}
                        />
                        <IdentityFields
                            path="content.document.fixtureIdentity"
                            searchable={!!authoring && !authoring.readOnly}
                        />
                    </div>
                ) : null}
            </ResourceListSection>
        </div>
    );
}
