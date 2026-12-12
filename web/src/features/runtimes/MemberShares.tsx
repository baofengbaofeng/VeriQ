import { SortMenu } from "../../components/table-sort";
import { Checkbox } from "@veriq/ui";
import { useQueries } from "@tanstack/react-query";
import { useId } from "react";
import { Avatar } from "../../components/Avatar";
import { IconButton } from "../../components/Button";
import { Tooltip } from "../../components/Tooltip";
import { Spinner } from "../../components/Spinner";
import { RowActions, TableActionCell, TableActionHeader } from "../../components/TableActions";
import { CollectionControls, type CollectionView, useCollectionPage } from "../../components/collection-page";
import {
    DataTable,
    Table,
    TableBody,
    TablePagination,
    TableSearch,
    TableStateCell,
    TableViewport,
} from "../../components/table-view";
import { Notice } from "../../components/ui";
import { tx, useAppLocale } from "../../i18n/locale";
import icons from "../../styles/admin-icons.svg?no-inline";
import { workspaceApi, type Member } from "../workspaces/adapters";

const grantLimit = 100;
type MemberChoice = Pick<Member, "userId" | "displayName" | "email">;

export function MemberShares({
    ws,
    selected,
    onChange,
    required = false,
    invalid,
    onFocus,
    table = false,
    protectedUserId,
}: {
    ws: string;
    selected: string[];
    onChange: (users: string[]) => void;
    required?: boolean;
    invalid?: boolean;
    onFocus?: () => void;
    table?: boolean;
    protectedUserId?: string;
}) {
    useAppLocale();
    const hintId = useId();
    const members = useCollectionPage({
        sorting: { table: "deviceMembers", fields: { createdAt: tx("Created") } },
        queryKey: ["workspace", ws, "runtime-share-members"],
        queryFn: ({ pageParam, signal }) =>
            workspaceApi.members(ws, { ...pageParam, active: true, userDisabled: false }, signal),
    });
    const rows = members.data?.items ?? [];
    const shown = new Set(rows.map(({ userId }) => userId));
    const missing = [...new Set(selected)].filter((id) => !shown.has(id));
    const details = useQueries({
        queries: missing.map((userId) => ({
            queryKey: ["workspace", ws, "share-member", userId],
            queryFn: async ({ signal }: { signal: AbortSignal }) =>
                (await workspaceApi.members(ws, { userId, active: true, userDisabled: false, size: 1 }, signal))
                    .items[0] ?? null,
            retry: false,
        })),
    });
    // Retain saved grants that are outside the current page or no longer eligible as individually removable rows.
    const choices: MemberChoice[] = [
        ...rows,
        ...details.flatMap((detail, index) => {
            if (detail.data) return [detail.data];
            if (detail.isSuccess || detail.isError) {
                const userId = missing[index];
                const displayName = tx(
                    detail.isError ? "Member details unavailable ({id})" : "Unavailable member ({id})",
                    {
                        id: userId,
                    },
                );
                return [{ userId, displayName, email: "" }];
            }
            return [];
        }),
    ];
    const label = tx("Members allowed to use this device");
    const selectedIds = new Set(selected);
    const setChecked = (id: string, checked: boolean) => {
        if (id === protectedUserId) return;
        if (!checked) onChange(selected.filter((value) => value !== id));
        else if (!selectedIds.has(id) && selectedIds.size < grantLimit) onChange([...selectedIds, id]);
    };
    return (
        <fieldset
            aria-label={table ? label : undefined}
            aria-describedby={required ? hintId : undefined}
            aria-invalid={invalid || undefined}
            onFocus={onFocus}
            className="vq-runtime-members"
        >
            {!table && (
                <legend>
                    {required && (
                        <span className="vq-field-required" aria-hidden="true">
                            *{" "}
                        </span>
                    )}
                    {label}
                </legend>
            )}
            {members.error && <Notice error={members.error.message} />}
            {table ? (
                <MemberGrantTable
                    label={label}
                    rows={choices}
                    pageIds={rows.map(({ userId }) => userId).filter((id) => id !== protectedUserId)}
                    selected={selectedIds}
                    protectedUserId={protectedUserId}
                    view={members.view}
                    busy={members.isFetching}
                    loading={members.isPending}
                    onChange={onChange}
                    setChecked={setChecked}
                />
            ) : (
                <>
                    {members.isPending && <Spinner label={tx("Loading members…")} size="compact" />}
                    {choices.map(({ userId, displayName, email }) => (
                        <label className="check" key={userId}>
                            <Checkbox
                                checked={selectedIds.has(userId)}
                                disabled={!selectedIds.has(userId) && selectedIds.size >= grantLimit}
                                onChange={(event) => setChecked(userId, event.target.checked)}
                            />
                            {displayName}
                            {email && <> ({email})</>}
                        </label>
                    ))}
                    <CollectionControls label={tx("Load more members")} view={members.view} busy={members.isFetching} />
                </>
            )}
            {required && <small id={hintId}>{tx("Select at least one member.")}</small>}
        </fieldset>
    );
}

function MemberGrantTable({
    label,
    rows,
    pageIds,
    selected,
    protectedUserId,
    view,
    busy,
    loading,
    onChange,
    setChecked,
}: {
    label: string;
    rows: readonly MemberChoice[];
    pageIds: readonly string[];
    selected: ReadonlySet<string>;
    protectedUserId?: string;
    view: CollectionView;
    busy: boolean;
    loading: boolean;
    onChange: (ids: string[]) => void;
    setChecked: (id: string, checked: boolean) => void;
}) {
    const pending = pageIds.filter((id) => !selected.has(id));
    const allChecked = pageIds.length > 0 && !pending.length;
    const partlyChecked = pending.length > 0 && pending.length < pageIds.length;
    const exceedsLimit = selected.size + pending.length > grantLimit;
    const selectAll = tx("Select all members on this page");
    return (
        <div className="vq-runtime-member-directory">
            <TableSearch label={tx("Search workspace members")} value={view.search} onChange={view.setSearch} />
            <DataTable label={label} actions={view.sort && <SortMenu sort={view.sort} />}>
                <TableViewport as="section" aria-label={label} tabIndex={0} pinEdges={false}>
                    <Table
                        appearance="standard"
                        className="vq-runtime-member-table vq-directory-table vq-directory-sharing"
                        aria-label={label}
                        numberRows={false}
                    >
                        <thead>
                            <tr>
                                <th scope="col" className="vq-runtime-member-selection">
                                    <Checkbox
                                        ref={(input) => {
                                            if (input) input.indeterminate = partlyChecked;
                                        }}
                                        aria-label={selectAll}
                                        checked={allChecked}
                                        disabled={!pageIds.length || busy || exceedsLimit}
                                        onChange={({ target: { checked } }) =>
                                            onChange(
                                                checked
                                                    ? [...selected, ...pending]
                                                    : [...selected].filter((id) => !pageIds.includes(id)),
                                            )
                                        }
                                    />
                                </th>
                                <th scope="col" className="vq-table-row-number" aria-label={tx("Line number")}>
                                    #
                                </th>
                                <th scope="col" className="vq-directory-name">
                                    {tx("Member display name")}
                                </th>
                                <th scope="col" className="vq-directory-email">
                                    {tx("Member email")}
                                </th>
                                <TableActionHeader />
                            </tr>
                        </thead>
                        <TableBody columns={5} loading={loading && !rows.length} loadingLabel={tx("Loading members…")}>
                            {rows.length === 0 && !loading && (
                                <tr>
                                    <TableStateCell colSpan={5}>{tx("No matching workspace members.")}</TableStateCell>
                                </tr>
                            )}
                            {rows.map(({ userId, displayName, email }, index) => {
                                const checked = selected.has(userId);
                                const protectedMember = userId === protectedUserId;
                                const remove = tx("Remove {{name}} from sharing", { name: displayName });
                                return (
                                    <tr key={userId}>
                                        <td className="vq-runtime-member-selection">
                                            <Checkbox
                                                aria-label={tx("Share with {{name}}", { name: displayName })}
                                                checked={checked}
                                                disabled={protectedMember || (!checked && selected.size >= grantLimit)}
                                                onChange={(event) => setChecked(userId, event.target.checked)}
                                            />
                                        </td>
                                        <td className="vq-table-row-number">{index + 1}</td>
                                        <td className="vq-directory-name">
                                            <span className="vq-runtime-member-name">
                                                <Avatar name={displayName} size={24} showTitle={false} />
                                                <Tooltip content={displayName}>
                                                    <span tabIndex={0} className="vq-runtime-member-text">
                                                        {displayName}
                                                    </span>
                                                </Tooltip>
                                            </span>
                                        </td>
                                        <td className="vq-directory-email">
                                            <Tooltip content={email}>
                                                <span tabIndex={0} className="vq-runtime-member-text">
                                                    {email}
                                                </span>
                                            </Tooltip>
                                        </td>
                                        <TableActionCell>
                                            <RowActions>
                                                <IconButton
                                                    tone="ghost"
                                                    aria-label={remove}
                                                    tooltip={
                                                        protectedMember
                                                            ? tx("You cannot remove your own device sharing grant")
                                                            : remove
                                                    }
                                                    disabled={protectedMember || !checked}
                                                    onClick={() => setChecked(userId, false)}
                                                >
                                                    <svg aria-hidden="true" width="16" height="16">
                                                        <use href={`${icons}#close`} />
                                                    </svg>
                                                </IconButton>
                                            </RowActions>
                                        </TableActionCell>
                                    </tr>
                                );
                            })}
                        </TableBody>
                    </Table>
                </TableViewport>
            </DataTable>
            {view.pageCount > 1 && <TablePagination label={label} view={view} busy={busy} />}
            {exceedsLimit && <small>{tx("Select up to 100 members.")}</small>}
        </div>
    );
}
