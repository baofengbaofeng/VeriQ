import { readPlanPage } from "./plan-queries";
import { pageSelection } from "./plan-access";
import { UuidText } from "@veriq/ui";
import { Checkbox } from "@veriq/ui";
import type { Page, PageQuery } from "../../lib/page-query";
import { useCollectionPage } from "../../components/collection-page";
import { tx } from "../../i18n/locale";
import { useId, type ReactNode } from "react";
import { useQuery } from "@tanstack/react-query";
import { runtimeApi, type Runtime } from "../runtimes/adapters";
import { TableViewport, Table, TableStateCell, DataTable, TableBody } from "../../components/table-view";

const maxPlanDevices = 20;
const maxTokenPlans = 50;
export const addIcon = (
    <svg aria-hidden="true" width="16" height="16" viewBox="0 0 16 16" fill="none">
        <path d="M8 3v10M3 8h10" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
    </svg>
);
/**
 * Present a required choice group and associate its hint and validation.
 */
export function RequiredChoices({
    label,
    hint,
    invalid,
    clearError,
    disabled,
    children,
}: {
    label: string;
    hint: string;
    invalid: boolean;
    clearError: () => void;
    disabled?: boolean;
    children: ReactNode;
}) {
    const hintId = useId();
    return (
        <fieldset
            className="vq-plan-required-choices"
            aria-describedby={hintId}
            aria-invalid={invalid || undefined}
            onFocus={clearError}
            disabled={disabled}
        >
            <legend>
                <span className="vq-field-label">
                    <span className="vq-field-required" aria-hidden="true">
                        *
                    </span>
                    {label}
                </span>
            </legend>
            {children}
            <small id={hintId} className="vq-field-hint">
                {hint}
            </small>
        </fieldset>
    );
}

type Props = {
    workspace: string;
    signal: AbortSignal;
    selected: readonly string[];
    onChange: (ids: string[]) => void;
    disabled: boolean;
};

export function PlanDeviceTable(props: Props) {
    return <Choices {...props} devices />;
}

export function AuthorizedPlanTable(props: Props) {
    return <Choices {...props} devices={false} />;
}

type Choice = Pick<Runtime, "id" | "name"> & { trustStatus?: Runtime["trustStatus"] };

function Choices({ workspace, signal, selected, onChange, disabled, devices }: Props & { devices: boolean }) {
    const limit = devices ? maxPlanDevices : maxTokenPlans;
    const label = tx(devices ? "执行设备 / Runtimes" : "授权计划 / Allowed plans");
    const queryKey = ["workspace", workspace, devices ? "plan-runtimes" : "plans", "choices"];
    const read = async (params: PageQuery & { ids?: string }, query: AbortSignal): Promise<Page<Choice>> => {
        const active = AbortSignal.any([signal, query]);
        return devices
            ? runtimeApi.list(workspace, { ...params, purpose: "PLAN" }, active)
            : readPlanPage(workspace, { ...params, purpose: "TOKEN", archived: false }, active);
    };
    const choices = useCollectionPage({
        queryKey,
        queryFn: ({ pageParam, signal }) => read(pageParam, signal),
        sorting: devices ? { table: "planDevices", fields: { trust: tx("Device trust") } } : undefined,
        gcTime: 0,
    });
    const rows = choices.isSuccess && !choices.isFetching ? choices.data.items : [];
    const ids = rows.map((row) => row.id);
    const missing = selected.filter((id) => !ids.includes(id));
    const details = useQuery({
        queryKey: [...queryKey, "selected", missing],
        enabled: !choices.isFetching && missing.length > 0,
        queryFn: ({ signal }) => read({ ids: missing.join(","), size: missing.length }, signal),
        retry: false,
        gcTime: 0,
    });
    const names = new Map(
        details.isSuccess && !details.isFetching ? details.data.items.map((row) => [row.id, row.name]) : [],
    );
    const selection = pageSelection(selected, ids, limit);
    const limitHintId = useId();
    const columns = devices ? 4 : 2;
    return (
        <>
            <DataTable
                label={label}
                view={{ ...choices.view, rows }}
                busy={disabled || choices.isFetching}
                searchLabel={tx(devices ? "Search devices" : "Search execution plans")}
            >
                <TableViewport as="section" aria-label={label} tabIndex={0} pinEdges={false}>
                    <Table aria-label={label} numberRows={false}>
                        <thead>
                            <tr>
                                <th scope="col" className="vq-plan-choice-selection">
                                    <Checkbox
                                        ref={(input) => {
                                            if (input) input.indeterminate = selection.partial;
                                        }}
                                        aria-label={tx(
                                            devices ? "Select all execution devices" : "Select all execution plans",
                                        )}
                                        aria-describedby={selection.overLimit ? limitHintId : undefined}
                                        checked={selection.checked}
                                        disabled={disabled || !ids.length || selection.overLimit}
                                        onChange={() => onChange(selection.next)}
                                    />
                                </th>
                                <th scope="col">{tx(devices ? "Execution device name" : "Plan name")}</th>
                                {devices && (
                                    <>
                                        <th scope="col">{tx("Execution device description")}</th>
                                        <th scope="col">{tx("Device trust")}</th>
                                    </>
                                )}
                            </tr>
                        </thead>
                        <TableBody columns={columns} loading={choices.isFetching} loadingLabel={label}>
                            {choices.error && (
                                <tr>
                                    <TableStateCell colSpan={columns}>
                                        <span role="alert">{tx(choices.error.message)}</span>
                                    </TableStateCell>
                                </tr>
                            )}
                            {!choices.error && !rows.length && (
                                <tr>
                                    <TableStateCell colSpan={columns}>
                                        {tx(devices ? "No eligible execution devices." : "No active execution plans.")}
                                    </TableStateCell>
                                </tr>
                            )}
                            {rows.map(({ id, name, trustStatus }) => {
                                const [title, ...description] = name.split(/\s*·\s*/);
                                const checked = selected.includes(id);
                                return (
                                    <tr key={id}>
                                        <td className="vq-plan-choice-selection">
                                            <Checkbox
                                                aria-label={
                                                    devices ? tx("Select execution device {{name}}", { name }) : name
                                                }
                                                checked={checked}
                                                disabled={disabled || (!checked && selected.length >= limit)}
                                                onChange={(event) =>
                                                    onChange(
                                                        event.target.checked
                                                            ? [...selected, id]
                                                            : selected.filter((value) => value !== id),
                                                    )
                                                }
                                            />
                                        </td>
                                        <td>{devices ? title : name}</td>
                                        {devices && (
                                            <>
                                                <td>{description.join(" · ")}</td>
                                                <td>{tx(`Trust: ${trustStatus}`)}</td>
                                            </>
                                        )}
                                    </tr>
                                );
                            })}
                        </TableBody>
                    </Table>
                </TableViewport>
            </DataTable>
            {selection.overLimit && (
                <small className="vq-field-hint" id={limitHintId}>
                    {tx(
                        devices
                            ? "A plan can include up to {{count}} execution devices."
                            : "A token can include up to {{count}} execution plans.",
                        { count: limit },
                    )}
                </small>
            )}
            {!choices.isFetching &&
                missing.map((id) => (
                    <div key={id}>
                        <Checkbox
                            checked
                            disabled={disabled}
                            aria-label={tx("Remove {{name}}", { name: names.get(id) ?? id })}
                            onChange={() => onChange(selected.filter((value) => value !== id))}
                        />
                        {names.get(id) ?? <UuidText>{id}</UuidText>}
                    </div>
                ))}
        </>
    );
}
