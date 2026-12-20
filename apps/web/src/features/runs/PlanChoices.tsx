import { readPlanPage } from "./plan-queries";
import { pageSelection } from "./plan-access";
import { UuidText, Checkbox } from "@veriq/ui";
import { Button } from "../../components/Button";
import type { Page, PageQuery } from "../../lib/page-query";
import { useCollectionPage } from "../../components/collection-page";
import { tx } from "../../i18n/locale";
import { useId, type ReactNode } from "react";
import { useQuery, useInfiniteQuery } from "@tanstack/react-query";
import { runtimeApi, type Runtime } from "../runtimes/adapters";
import {
    type TableDataView,
    TableViewport,
    Table,
    TableStateCell,
    DataTable,
    TableBody,
} from "../../components/table-view";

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

type Choice = Pick<Runtime, "id" | "name"> & { trustStatus?: Runtime["trustStatus"] };
type Read = (params: PageQuery & { ids?: string }, signal: AbortSignal) => Promise<Page<Choice>>;

export function PlanDeviceTable(props: Props) {
    const { workspace, signal } = props;
    const queryKey = ["workspace", workspace, "plan-runtimes", "choices"];
    const read: Read = (params, current) =>
        runtimeApi.list(workspace, { ...params, purpose: "PLAN" }, AbortSignal.any([signal, current]));
    // Keep selected devices in place. Fetch another authorized batch only on explicit demand.
    const list = useInfiniteQuery({
        queryKey,
        initialPageParam: 1,
        queryFn: ({ pageParam, signal }) => read({ page: pageParam, size: 100 }, signal),
        getNextPageParam: ({ page, totalPages }) => (page < totalPages ? page + 1 : undefined),
        gcTime: 0,
    });
    const rows = [...new Map(list.data?.pages.flatMap((batch) => batch.items).map((row) => [row.id, row])).values()];
    return (
        <>
            <Choices
                {...props}
                devices
                queryKey={queryKey}
                read={read}
                rows={rows}
                loading={list.isPending}
                error={list.error}
                more={list.hasNextPage}
            />
            {list.hasNextPage && (
                <Button
                    type="button"
                    tone="secondary"
                    disabled={props.disabled || list.isFetching}
                    pendingLabel={list.isFetchingNextPage ? tx("Loading devices…") : undefined}
                    onClick={() => void list.fetchNextPage()}
                >
                    {tx("Load more")}
                </Button>
            )}
        </>
    );
}

export function AuthorizedPlanTable(props: Props) {
    const { workspace, signal } = props;
    const queryKey = ["workspace", workspace, "plans", "choices"];
    const read: Read = (params, current) =>
        readPlanPage(workspace, { ...params, purpose: "TOKEN", archived: false }, AbortSignal.any([signal, current]));
    const choices = useCollectionPage({
        queryKey,
        queryFn: ({ pageParam, signal }) => read(pageParam, signal),
        gcTime: 0,
    });
    const rows = choices.isSuccess && !choices.isFetching ? choices.data.items : [];
    return (
        <Choices
            {...props}
            devices={false}
            queryKey={queryKey}
            read={read}
            rows={rows}
            loading={choices.isFetching}
            error={choices.error}
            view={{ ...choices.view, rows }}
        />
    );
}

function Choices({
    selected,
    onChange,
    disabled,
    devices,
    queryKey,
    read,
    rows,
    loading,
    error,
    view,
    more,
}: Props & {
    devices: boolean;
    queryKey: string[];
    read: Read;
    rows: Choice[];
    loading: boolean;
    error: Error | null;
    view?: TableDataView<Choice>;
    more?: boolean;
}) {
    const limit = devices ? maxPlanDevices : maxTokenPlans;
    const label = tx(devices ? "执行设备 / Runtimes" : "授权计划 / Allowed plans");
    const ids = rows.map((row) => row.id);
    const missing = selected.filter((id) => !ids.includes(id));
    const details = useQuery({
        queryKey: [...queryKey, "selected", missing],
        enabled: !loading && missing.length > 0,
        queryFn: ({ signal }) => read({ ids: missing.join(","), size: missing.length }, signal),
        retry: false,
        gcTime: 0,
    });
    const names = new Map(
        details.isSuccess && !details.isFetching ? details.data.items.map((row) => [row.id, row.name]) : [],
    );
    const selection = pageSelection(selected, ids, limit);
    const limitHintId = useId();
    const columns = devices ? 3 : 2;
    return (
        <>
            <DataTable
                label={label}
                view={view}
                busy={disabled || loading}
                searchLabel={devices ? undefined : tx("Search execution plans")}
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
                                        disabled={disabled || !ids.length || selection.overLimit || more}
                                        onChange={() => onChange(selection.next)}
                                    />
                                </th>
                                <th scope="col">{tx(devices ? "Execution device name" : "Plan name")}</th>
                                {devices && (
                                    <th scope="col" className="vq-table-center">
                                        {tx("Device trust")}
                                    </th>
                                )}
                            </tr>
                        </thead>
                        <TableBody columns={columns} loading={loading} loadingLabel={label}>
                            {error && (
                                <tr>
                                    <TableStateCell colSpan={columns}>
                                        <span role="alert">{tx(error.message)}</span>
                                    </TableStateCell>
                                </tr>
                            )}
                            {!error && !rows.length && (
                                <tr>
                                    <TableStateCell colSpan={columns}>
                                        {tx(devices ? "No eligible execution devices." : "No active execution plans.")}
                                    </TableStateCell>
                                </tr>
                            )}
                            {rows.map(({ id, name, trustStatus }) => {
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
                                        <td>{devices ? name.split(/\s*·\s*/).join(" · ") : name}</td>
                                        {devices && <td className="vq-table-center">{tx(`Trust: ${trustStatus}`)}</td>}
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
            {!loading &&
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
