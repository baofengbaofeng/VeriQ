import { useId, useMemo } from "react";
import { useFormContext, type FieldPath } from "react-hook-form";
import { compactUuidText } from "@veriq/ui";
import { Field } from "../../../components";
import { PagedSearchCombobox } from "../../../components/PagedSearchCombobox";
import { tx } from "../../../i18n/locale";
import { CloudIdentityAdapter } from "../../workspaces/identities/identity-adapter";
import { useVersionSource } from "../version-selection";
import { DraftFieldTarget, useSet, useValue, type EditorValues } from "../fields";

const placeholder = "00000000-0000-4000-8000-000000000000";

export function IdentityVersions({ path, role }: { path: string; role: boolean }) {
    const { workspaceId, signal } = useVersionSource();
    const adapter = useMemo(() => new CloudIdentityAdapter(workspaceId), [workspaceId]);
    const id = useId();
    const set = useSet();
    const { clearErrors, getFieldState, formState } = useFormContext<EditorValues>();
    const ref = useValue<string>(path + ".secretRef") ?? "";
    const auth = useValue<string>(path + ".authAdapterVersionId") ?? "";
    const credential = useValue<string>(path + ".secretVersionId") ?? "";
    const adapterLabel = tx("Pinned adapter");
    const credentialLabel = tx("Pinned credential");
    const refLabel = tx("凭证引用 / Secret reference");
    function picker(name: string, label: string, value: string) {
        const field = (path + "." + name) as FieldPath<EditorValues>;
        const pinned = value === placeholder ? "" : value;
        return {
            id: id + name,
            value: pinned,
            fallbackLabel: compactUuidText(pinned),
            signal,
            required: true,
            portal: true,
            singleLineOptions: true,
            placeholder: tx("选择固定版本 / Select pinned version"),
            toggleLabel: label,
            emptyLabel: tx("No matching versions"),
            loadingLabel: tx("Loading versions…"),
            "aria-invalid": getFieldState(field, formState).invalid,
            onChange: (next: string) => {
                if (next === value) return;
                clearErrors(field);
                set(field, next);
                if (name === "secretRef") set(path + ".secretVersionId", "");
            },
        };
    }
    const adapterPicker = picker("authAdapterVersionId", adapterLabel, auth);
    const refPicker = picker("secretRef", refLabel, ref);
    const versionPicker = picker("secretVersionId", credentialLabel, credential);
    return (
        <>
            <DraftFieldTarget name={path + ".authAdapterVersionId"}>
                <Field
                    htmlFor={adapterPicker.id}
                    label={adapterLabel}
                    required
                    hint={tx("Adapter picker hint")}
                    invalid={adapterPicker["aria-invalid"]}
                >
                    <PagedSearchCombobox
                        {...adapterPicker}
                        queryKey={["workspace", workspaceId, "environment-adapters", role]}
                        read={(params, request) => adapter.adapters({ ...params, revoked: false }, request)}
                        readSelected={async (versionId, request) =>
                            (await adapter.adapters({ versionId, size: 1 }, request)).items[0]
                        }
                        rowId={(row) => row.versionId}
                        columnHeaders={[tx("类型 / Type"), tx("Version ID")]}
                        rowColumns={(row) => [row.configuration.kind, row.versionId]}
                        rowTooltip={(row) =>
                            row.configuration.kind + " · " + row.configuration.identityPath + " · " + row.versionId
                        }
                        isOptionDisabled={(row) => !role && row.configuration.kind === "BROWSER_SSO"}
                    />
                </Field>
            </DraftFieldTarget>
            <DraftFieldTarget name={path + ".secretRef"}>
                <Field
                    htmlFor={refPicker.id}
                    label={refLabel}
                    required
                    hint={tx("Environment reference hint")}
                    invalid={refPicker["aria-invalid"]}
                >
                    <PagedSearchCombobox
                        {...refPicker}
                        placeholder={tx("Search credential references")}
                        queryKey={["workspace", workspaceId, "environment-references"]}
                        read={(params, request) =>
                            adapter.credentials({ ...params, distinctRef: true, revoked: false }, request)
                        }
                        readSelected={async (secretRef, request) =>
                            (await adapter.credentials({ secretRef, distinctRef: true, size: 1 }, request)).items[0]
                        }
                        rowId={(row) => row.secretRef}
                        rowLabel={(row) => row.secretRef}
                    />
                </Field>
            </DraftFieldTarget>
            <DraftFieldTarget name={path + ".secretVersionId"}>
                <Field
                    htmlFor={versionPicker.id}
                    label={credentialLabel}
                    required
                    hint={tx("Credential picker hint")}
                    invalid={versionPicker["aria-invalid"]}
                >
                    <PagedSearchCombobox
                        {...versionPicker}
                        key={ref}
                        disabled={!ref}
                        enabled={!!ref}
                        queryKey={["workspace", workspaceId, "environment-credentials", ref]}
                        read={(params, request) =>
                            adapter.credentials({ ...params, secretRef: ref, revoked: false }, request)
                        }
                        readSelected={async (versionId, request) =>
                            ref
                                ? (await adapter.credentials({ versionId, secretRef: ref, size: 1 }, request)).items[0]
                                : undefined
                        }
                        rowId={(row) => row.versionId}
                        rowLabel={(row) => compactUuidText(row.versionId)}
                        rowTooltip={(row) => row.secretRef + " · " + row.versionId}
                    />
                </Field>
            </DraftFieldTarget>
        </>
    );
}
