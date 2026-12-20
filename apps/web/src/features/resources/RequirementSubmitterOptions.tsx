import * as DropdownMenu from "@radix-ui/react-dropdown-menu";
import { Input } from "../../components/Input";
import { usePagedOptions } from "../../components/PagedSearchCombobox";
import { ButtonLabel } from "../../components/Button";
import { Spinner } from "../../components/Spinner";
import { TableFilterCheckbox } from "../../components/TableFilters";
import { tx } from "../../i18n/locale";
import { workspaceApi } from "../workspaces/adapters";

const maxSubmitters = 100;

export function RequirementSubmitterOptions({
    workspaceId,
    signal,
    selected,
    onChange,
}: {
    workspaceId: string;
    signal?: AbortSignal;
    selected: readonly string[];
    onChange: (ids: string[]) => void;
}) {
    const page = usePagedOptions({
        queryKey: ["workspace", workspaceId, "requirement-filter-submitters"],
        read: (params, request) => workspaceApi.members(workspaceId, params, request),
        rowId: (member) => member.userId,
        signal,
    });
    const search = tx("Search workspace members");
    return (
        <>
            <DropdownMenu.Item asChild onSelect={(event) => event.preventDefault()}>
                <Input
                    type="search"
                    role="searchbox"
                    aria-label={search}
                    placeholder={search}
                    value={page.search}
                    onChange={(event) => page.setSearch(event.currentTarget.value)}
                    onKeyDown={(event) => {
                        if (!["ArrowDown", "ArrowUp", "Escape", "Tab"].includes(event.key)) event.stopPropagation();
                    }}
                />
            </DropdownMenu.Item>
            {!page.searching &&
                page.rows.map(({ userId, displayName }) => (
                    <TableFilterCheckbox
                        key={userId}
                        value={userId}
                        label={displayName}
                        tooltip={userId}
                        selected={selected}
                        disabled={selected.length >= maxSubmitters && !selected.includes(userId)}
                        onChange={onChange}
                    />
                ))}
            {page.busy && (page.searching || !page.rows.length) && (
                <Spinner size="compact" label={tx("Loading VeriQ…")} />
            )}
            {!page.busy && !page.error && !page.rows.length && (
                <DropdownMenu.Item className="vq-dropdown-item" disabled>
                    {tx("No matching workspace members.")}
                </DropdownMenu.Item>
            )}
            {!page.searching && (page.more || page.error) && (
                <DropdownMenu.Item
                    className="vq-dropdown-item"
                    disabled={page.busy}
                    aria-busy={page.loadingMore || undefined}
                    onSelect={(event) => {
                        event.preventDefault();
                        if (page.error) page.retry();
                        else page.loadMore();
                    }}
                >
                    <ButtonLabel pending={page.loadingMore}>{page.error ? tx("Retry") : tx("Load more")}</ButtonLabel>
                </DropdownMenu.Item>
            )}
        </>
    );
}
