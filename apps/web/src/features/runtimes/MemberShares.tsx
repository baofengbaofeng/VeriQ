import { SortMenu } from "../../components/table-sort";
import { Checkbox, UuidText } from "@veriq/ui";
import { useQuery } from "@tanstack/react-query";
import { useId, useRef, type ReactNode } from "react";
import { Avatar } from "../../components/Avatar";
import { IconButton } from "../../components/Button";
import { Tooltip } from "../../components/Tooltip";
import { Spinner } from "../../components/Spinner";
import { RowActions, TableActionCell, TableActionHeader } from "../../components/TableActions";
import { type CollectionView, useCollectionPage } from "../../components/collection-page";
import {
    DataTable,
    Table,
    TableBody,
    TablePagination,
    TableSearch,
    TableStateCell,
    TableViewport,
} from "../../components/table-view";
import { ErrorState } from "../../components/ErrorState";
import { tx, useAppLocale } from "../../i18n/locale";
import icons from "../../styles/admin-icons.svg?no-inline";
import { workspaceApi, type Member } from "../workspaces/adapters";

const grantLimit = 100;
type MemberChoice = Pick<Member, "userId" | "displayName" | "email">;

/**
 * Edits a bounded set of member IDs without losing selections when search or paging
 * changes. The caller supplies the protected identity because an approval cannot grant
 * access to its approver and an existing self-grant cannot be removed from this form.
 */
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
    const directory = useRef<HTMLFieldSetElement>(null);
    const focusSearch = () => directory.current?.querySelector<HTMLInputElement>('input[type="search"]')?.focus();
    const members = useCollectionPage({
        sorting: { table: "deviceMembers", fields: { createdAt: tx("Created") } },
        queryKey: ["workspace", ws, "runtime-share-members"],
        queryFn: ({ pageParam, signal }) =>
            workspaceApi.members(ws, { ...pageParam, active: true, userDisabled: false }, signal),
    });
    const rows = members.isSuccess ? members.data.items : [];
    const view = members.isError ? { ...members.view, page: 1, pageCount: 1, filteredCount: 0 } : members.view;
    const shown = new Set(rows.map(({ userId }) => userId));
    const missing = members.isSuccess ? [...new Set(selected)].filter((id) => !shown.has(id)) : [];
    // Wait for the current page before resolving off-page grants. Closing the picker or
    // switching workspace aborts the single lookup and discards its private member labels.
    const details = useQuery({
        queryKey: ["workspace", ws, "share-members", protectedUserId, missing],
        enabled: missing.length > 0 && !members.isPending && !members.isFetching,
        gcTime: 0,
        retry: false,
        queryFn: ({ signal }) =>
            workspaceApi.members(
                ws,
                { userIds: missing.join(","), active: true, userDisabled: false, page: 1, size: missing.length },
                signal,
            ),
    });
    const resolved = new Map(
        details.isSuccess ? details.data.items.map((member) => [member.userId, member] as const) : [],
    );
    // Retain saved grants that are outside the current page or no longer eligible as individually removable rows.
    const choices: MemberChoice[] = [
        ...rows,
        ...missing.flatMap((userId): MemberChoice[] => {
            const member = resolved.get(userId);
            if (member) return [member];
            if (details.isSuccess || details.isError) {
                const displayName = tx(
                    details.isError ? "Member details unavailable ({{id}})" : "Unavailable member ({{id}})",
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
    // Enforce the same identity and size limits for keyboard changes as for pointer
    // selection. An unavailable saved member must remain removable at the upper limit.
    const setChecked = (id: string, checked: boolean) => {
        if (id === protectedUserId) return;
        if (!checked) {
            // An off-page grant disappears immediately, whether removed by its checkbox or action.
            if (!shown.has(id)) focusSearch();
            onChange(selected.filter((value) => value !== id));
        } else if (!selectedIds.has(id) && selectedIds.size < grantLimit) onChange([...selectedIds, id]);
    };
    const failure = members.error && (
        <ErrorState
            error={members.error}
            retry={() => {
                focusSearch();
                void members.refetch();
            }}
        />
    );
    return (
        <fieldset
            ref={directory}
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
            {table ? (
                <MemberGrantTable
                    label={label}
                    rows={choices}
                    pageIds={rows.map(({ userId }) => userId).filter((id) => id !== protectedUserId)}
                    selected={selectedIds}
                    protectedUserId={protectedUserId}
                    view={view}
                    failure={failure}
                    busy={members.isFetching}
                    loading={members.isFetching}
                    onChange={onChange}
                    setChecked={setChecked}
                />
            ) : (
                <>
                    <TableSearch
                        label={tx("Search workspace members")}
                        value={members.view.search}
                        onChange={members.view.setSearch}
                        maxLength={254}
                    />
                    {members.isFetching && !choices.length ? (
                        <Spinner label={tx("Loading members…")} size="compact" />
                    ) : (
                        failure
                    )}
                    {choices.map(({ userId, displayName, email }) => (
                        <label className="check" key={userId}>
                            <Checkbox
                                aria-label={!email ? displayName : undefined}
                                checked={selectedIds.has(userId)}
                                disabled={
                                    userId === protectedUserId ||
                                    (!selectedIds.has(userId) && selectedIds.size >= grantLimit)
                                }
                                onChange={(event) => setChecked(userId, event.target.checked)}
                            />
                            <UuidText>{displayName}</UuidText>
                            {email && <> ({email})</>}
                            {userId === protectedUserId && (
                                <small>{tx("You cannot share a device with yourself")}</small>
                            )}
                        </label>
                    ))}
                    <TablePagination compact label={label} view={view} busy={members.isFetching} />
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
    failure,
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
    failure: ReactNode;
    busy: boolean;
    loading: boolean;
    onChange: (ids: string[]) => void;
    setChecked: (id: string, checked: boolean) => void;
}) {
    // The table also displays saved off-page grants. Header selection affects only
    // eligible IDs returned by the directory page, leaving those extra rows untouched.
    const pending = pageIds.filter((id) => !selected.has(id));
    const allChecked = pageIds.length > 0 && !pending.length;
    const partlyChecked = pending.length > 0 && pending.length < pageIds.length;
    const exceedsLimit = selected.size + pending.length > grantLimit;
    const selectAll = tx("Select all members on this page");
    return (
        <div className="vq-runtime-member-directory">
            <TableSearch label={tx("Search workspace members")} value={view.search} onChange={view.setSearch} />
            <DataTable label={label} actions={view.sort && <SortMenu sort={view.sort} />}>
                <TableViewport as="section" aria-label={label} tabIndex={0}>
                    <Table
                        appearance="standard"
                        className="vq-runtime-member-table vq-directory-table vq-directory-sharing"
                        aria-label={label}
                        numberRows={false}
                    >
                        <thead>
                            <tr>
                                <th scope="col" className="vq-table-selection-column">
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
                                    <TableStateCell colSpan={5}>
                                        {failure || tx("No matching workspace members.")}
                                    </TableStateCell>
                                </tr>
                            )}
                            {rows.map(({ userId, displayName, email }, index) => {
                                const checked = selected.has(userId);
                                const protectedMember = userId === protectedUserId;
                                const remove = tx("Remove {{name}} from sharing", { name: displayName });
                                return (
                                    <tr key={userId}>
                                        <td className="vq-table-selection-column">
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
                                                <Tooltip focusable content={displayName}>
                                                    <span className="vq-runtime-member-text">
                                                        <UuidText withTooltip={false}>{displayName}</UuidText>
                                                    </span>
                                                </Tooltip>
                                            </span>
                                        </td>
                                        <td className="vq-directory-email">
                                            {email && (
                                                <Tooltip focusable content={email}>
                                                    <span className="vq-runtime-member-text">{email}</span>
                                                </Tooltip>
                                            )}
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
                                                    onClick={(event) => {
                                                        if (pageIds.includes(userId))
                                                            event.currentTarget
                                                                .closest("tr")
                                                                ?.querySelector<HTMLInputElement>(
                                                                    'input[type="checkbox"]',
                                                                )
                                                                ?.focus();
                                                        setChecked(userId, false);
                                                    }}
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
