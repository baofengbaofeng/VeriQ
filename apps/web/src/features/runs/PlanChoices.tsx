import { readPlanPage } from "./plan-queries";
import { pageSelection } from "../../lib/page-selection";
import { UuidText, Checkbox } from "@veriq/ui";
import type { PlatformComponents } from "@veriq/contracts";
import { Button } from "../../components/Button";
import { StatusTag } from "../../components/StatusTag";
import type { Page, PageQuery } from "../../lib/page-query";
import { tx } from "../../i18n/locale";
import { useId, useRef, type ReactNode, type RefObject } from "react";
import { useQuery, useInfiniteQuery } from "@tanstack/react-query";
import { runtimeApi, type Runtime } from "../runtimes/adapters";
import { TableViewport, Table, TableStateCell, DataTable, TableBody } from "../../components/table-view";

const maxPlanDevices = 20;
const maxTokenPlans = 50;
const trustTones = { MANAGED: "success", USER_REGISTERED: "neutral", REVOKED: "danger" } as const;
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

type PlanChoice = Pick<PlatformComponents["schemas"]["ExecutionPlanDTO"], "id" | "name" | "overlapPolicy" | "revision">;
type Choice = Pick<Runtime, "id" | "name"> & Partial<Pick<Runtime, "trustStatus"> & PlanChoice>;
type Read = (params: PageQuery & { ids?: string }, signal: AbortSignal) => Promise<Page<Choice>>;

export function PlanDeviceTable(props: Props) {
    const { workspace, signal } = props;
    const viewport = useRef<HTMLElement>(null);
    const queryKey = ["workspace", workspace, "plan-runtimes", "choices"];
    const read: Read = (params, current) =>
        runtimeApi.list(workspace, { ...params, purpose: "PLAN" }, AbortSignal.any([signal, current]));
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
                viewport={viewport}
                queryKey={queryKey}
                rows={rows}
                loading={list.isPending}
                error={list.error}
                more={list.hasNextPage}
                readSelected={(params, current) =>
                    runtimeApi.list(workspace, { ...params, includeRevoked: true }, AbortSignal.any([signal, current]))
                }
            />
            {list.hasNextPage && (
                <Button
                    type="button"
                    tone="secondary"
                    disabled={props.disabled || list.isFetching}
                    pendingLabel={list.isFetchingNextPage ? tx("Loading devices…") : undefined}
                    onClick={() => {
                        viewport.current?.focus({ preventScroll: true });
                        void list.fetchNextPage();
                    }}
                >
                    {tx("Load more")}
                </Button>
            )}
        </>
    );
}

function planChoice({ id, name, overlapPolicy, revision }: PlanChoice): PlanChoice {
    return { id, name, overlapPolicy, revision };
}

export function AuthorizedPlanTable(props: Props) {
    const { workspace, signal } = props;
    const queryKey = ["workspace", workspace, "plans", "choices"];
    const read: Read = async (params, current) => {
        const batch = await readPlanPage(
            workspace,
            { ...params, purpose: "TOKEN", archived: false },
            AbortSignal.any([signal, current]),
        );
        return { ...batch, items: batch.items.map(planChoice) };
    };
    const choices = useQuery({
        queryKey,
        queryFn: async ({ signal }) => {
            // Keep the server's eligibility and order. Show only a complete set of choices.
            const first = await read({ page: 1, size: 100 }, signal);
            const rows = [...first.items];
            for (let page = 2; page <= first.totalPages; page++) {
                const batch = await read({ page, size: 100 }, signal);
                if (batch.total !== first.total || batch.page !== page) throw new Error("PLAN_REVISION_CONFLICT");
                rows.push(...batch.items);
            }
            if (new Set(rows.map(({ id }) => id)).size !== first.total || rows.length !== first.total) {
                throw new Error("PLAN_REVISION_CONFLICT");
            }
            return rows;
        },
        gcTime: 0,
    });
    return (
        <Choices
            {...props}
            devices={false}
            queryKey={queryKey}
            rows={choices.data ?? []}
            loading={choices.isPending}
            error={choices.error}
            readSelected={read}
        />
    );
}

function Choices({
    selected,
    onChange,
    disabled,
    devices,
    queryKey,
    rows,
    loading,
    error,
    more = false,
    viewport,
    readSelected,
}: Props & {
    devices: boolean;
    queryKey: string[];
    rows: Choice[];
    loading: boolean;
    error: Error | null;
    more?: boolean;
    viewport?: RefObject<HTMLElement>;
    readSelected: Read;
}) {
    const limit = devices ? maxPlanDevices : maxTokenPlans;
    const label = tx(devices ? "执行设备 / Runtimes" : "授权计划 / Allowed plans");
    const ids = rows.map((row) => row.id);
    const missing = selected.filter((id) => !ids.includes(id));
    const details = useQuery({
        queryKey: [...queryKey, "selected", missing],
        enabled: !loading && missing.length > 0,
        queryFn: ({ signal }) => readSelected({ ids: missing.join(","), size: missing.length }, signal),
        retry: false,
        gcTime: 0,
    });
    const byId = new Map(details.data?.items.map((row) => [row.id, row]));
    // Keep saved choices removable inside the table if they are no longer in the eligible batch.
    const visibleRows: (Pick<Choice, "id"> & Partial<Choice>)[] = [
        ...rows,
        ...missing.map((id) => byId.get(id) ?? { id }),
    ];
    const selection = pageSelection(
        selected,
        visibleRows.map((row) => row.id),
        limit,
    );
    const limitHintId = useId();
    const columns = devices ? 3 : 4;
    return (
        <>
            <DataTable label={label} busy={disabled || loading}>
                <TableViewport as="section" ref={viewport} aria-label={label} tabIndex={0}>
                    <Table aria-label={label}>
                        <thead>
                            <tr>
                                <th scope="col" className="vq-table-selection-column">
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
                                {devices ? (
                                    <th scope="col" className="vq-table-center vq-table-compact">
                                        {tx("Device trust")}
                                    </th>
                                ) : (
                                    <>
                                        <th scope="col" className="vq-table-compact">
                                            {tx("Overlap policy")}
                                        </th>
                                        <th scope="col" className="vq-table-center vq-table-compact">
                                            {tx("Revision")}
                                        </th>
                                    </>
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
                            {!error && !visibleRows.length && (
                                <tr>
                                    <TableStateCell colSpan={columns}>
                                        {tx(devices ? "No eligible execution devices." : "No active execution plans.")}
                                    </TableStateCell>
                                </tr>
                            )}
                            {visibleRows.map(({ id, name, trustStatus, overlapPolicy, revision }) => {
                                const checked = selected.includes(id);
                                const choiceLabel = missing.includes(id)
                                    ? tx("Remove {{name}}", { name: name ?? id })
                                    : devices
                                      ? tx("Select execution device {{name}}", { name: name ?? id })
                                      : name;
                                return (
                                    <tr key={id}>
                                        <td className="vq-table-selection-column">
                                            <Checkbox
                                                aria-label={choiceLabel}
                                                checked={checked}
                                                disabled={disabled || (!checked && selected.length >= limit)}
                                                onChange={(event) => {
                                                    if (!event.target.checked && missing.includes(id)) {
                                                        event.currentTarget
                                                            .closest("section")
                                                            ?.focus({ preventScroll: true });
                                                    }
                                                    onChange(
                                                        event.target.checked
                                                            ? [...selected, id]
                                                            : selected.filter((value) => value !== id),
                                                    );
                                                }}
                                            />
                                        </td>
                                        <td>
                                            {(devices ? name?.split(/\s*·\s*/).join(" · ") : name) ?? (
                                                <UuidText>{id}</UuidText>
                                            )}
                                        </td>
                                        {devices ? (
                                            <td className="vq-table-center">
                                                {trustStatus && (
                                                    <StatusTag tone={trustTones[trustStatus]}>
                                                        {tx(`Trust: ${trustStatus}`)}
                                                    </StatusTag>
                                                )}
                                            </td>
                                        ) : (
                                            <>
                                                <td>{overlapPolicy && tx(`Overlap: ${overlapPolicy}`)}</td>
                                                <td className="vq-table-center vq-plan-numeric">{revision}</td>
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
        </>
    );
}
