import { Tooltip } from "../../components/Tooltip";
import { ButtonLabel } from "../../components/Button";
import { Spinner } from "../../components/Spinner";
/**
 * The top bar follows TailAdmin's searchable picker and only merges backend pages the user explicitly loaded;
 * search, authorization, and ordering are still performed by the workspace API.
 */
import { useCallback, useContext, useEffect, useId, useRef, useState, type KeyboardEvent } from "react";
import { usePagedOptions } from "../../components/PagedSearchCombobox";
import { workspaceApi, type Workspace } from "./adapters";
import { Auth } from "../accounts/auth-context";
import icons from "../../styles/admin-icons.svg?no-inline";
import { tx } from "../../i18n/locale";
import { useWorkspaceDirectory } from "./WorkspaceDirectory";
import "../../components/search-combobox.css";

/**
 * Archived spaces keep the read-only marker from the directory; the search input acts only as a backend condition
 * and never modifies the current workspace's name or selected identity.
 */
function workspaceLabel(item: Workspace) {
    return item.archived ? `${item.name} ${tx("(Archived)")}` : item.name;
}

export function WorkspaceCombobox() {
    const { user } = useContext(Auth);
    const { workspace, selectAuthorized } = useWorkspaceDirectory();
    const host = useRef<HTMLFieldSetElement>(null);
    const input = useRef<HTMLInputElement>(null);
    const listId = useId();
    const [open, setOpen] = useState(false);
    const [active, setActive] = useState(-1);
    const {
        rows,
        search,
        setSearch,
        term,
        searching,
        busy,
        error,
        more,
        less,
        loadingMore,
        loadMore,
        loadLess,
        retry,
        reset,
    } = usePagedOptions({
        queryKey: ["workspaces", user?.id],
        read: workspaceApi.workspaces,
        rowId: (item) => item.id,
        enabled: open && !!user,
        staleTime: 15_000,
    });
    const items = searching ? [] : rows;
    const failed = !!error;
    const label = workspace ? workspaceLabel(workspace) : tx("Select Workspace");
    const option = items[active];
    const close = useCallback(() => {
        setOpen(false);
        reset();
        setActive(-1);
    }, [reset]);
    function choose(item: Workspace) {
        selectAuthorized(item);
        close();
        input.current?.focus({ preventScroll: true });
    }
    function pageAction(action: () => void) {
        // Paging and retry can remove their own button while the list is still open.
        input.current?.focus({ preventScroll: true });
        action();
    }
    useEffect(() => {
        if (!open) return;
        function outside(event: Event) {
            if (event.target instanceof Node && !host.current?.contains(event.target)) close();
        }
        document.addEventListener("pointerdown", outside, true);
        document.addEventListener("focusin", outside);
        return () => {
            document.removeEventListener("pointerdown", outside, true);
            document.removeEventListener("focusin", outside);
        };
    }, [open, close]);
    useEffect(() => {
        if (open && option) document.getElementById(`${listId}-${option.id}`)?.scrollIntoView({ block: "nearest" });
    }, [open, option, listId]);
    function navigate(event: KeyboardEvent<HTMLInputElement>) {
        if (event.nativeEvent.isComposing) return;
        if (event.key === "ArrowDown" || event.key === "ArrowUp") {
            event.preventDefault();
            setOpen(true);
            setActive((index) => {
                if (!items.length) return -1;
                if (event.key === "ArrowDown") return Math.min(index + 1, items.length - 1);
                return index < 0 ? items.length - 1 : Math.max(0, index - 1);
            });
        } else if (event.key === "Enter" && open) {
            event.preventDefault();
            if (option) choose(option);
        } else if (event.key === "Escape" && open) {
            event.preventDefault();
            event.stopPropagation();
            close();
        }
    }
    return (
        <fieldset
            ref={host}
            className="vq-workspace-combobox"
            aria-label={tx("Select Workspace")}
            onKeyDown={(event) => {
                if (event.key === "Escape" && open) {
                    event.preventDefault();
                    event.stopPropagation();
                    close();
                    input.current?.focus({ preventScroll: true });
                }
            }}
        >
            <div className="vq-workspace-picker" data-state={open ? "open" : "closed"}>
                <Tooltip content={open ? null : label}>
                    <input
                        ref={input}
                        role="combobox"
                        aria-label={`${tx("Workspace")}: ${label}`}
                        aria-expanded={open}
                        aria-controls={open ? listId : undefined}
                        aria-autocomplete="list"
                        aria-activedescendant={open && option ? `${listId}-${option.id}` : undefined}
                        data-workspace-id={workspace?.id ?? ""}
                        value={open ? search : label}
                        placeholder={tx("Search Workspaces")}
                        autoComplete="off"
                        maxLength={254}
                        onFocus={(event) => {
                            if (!open) event.currentTarget.select();
                        }}
                        onClick={() => setOpen(true)}
                        onChange={(event) => {
                            setSearch(event.target.value);
                            setActive(-1);
                            setOpen(true);
                        }}
                        onKeyDown={navigate}
                    />
                </Tooltip>
                <button
                    data-vq-icon-only=""
                    type="button"
                    aria-label={tx("Select Workspace")}
                    aria-expanded={open}
                    aria-controls={open ? listId : undefined}
                    onClick={() => {
                        if (open) close();
                        else setOpen(true);
                        input.current?.focus({ preventScroll: true });
                    }}
                >
                    <svg aria-hidden="true" width="16" height="16">
                        <use href={`${icons}#account-chevron`} />
                    </svg>
                </button>
            </div>
            {open && (
                <div className="vq-workspace-menu vq-workspace-combobox-popup">
                    <div id={listId} role="listbox" aria-label={tx("Select Workspace")} aria-busy={busy}>
                        {items.map((item, index) => (
                            <Tooltip content={workspaceLabel(item)} key={item.id}>
                                <div
                                    id={`${listId}-${item.id}`}
                                    role="option"
                                    tabIndex={-1}
                                    aria-selected={item.id === workspace?.id}
                                    data-workspace-id={item.id}
                                    className="vq-workspace-combobox-option"
                                    onMouseDown={(event) => event.preventDefault()}
                                    onPointerMove={() => {
                                        setActive(index);
                                    }}
                                    onClick={() => choose(item)}
                                    onKeyDown={(event) => {
                                        if (event.key === "Enter" || event.key === " ") {
                                            event.preventDefault();
                                            choose(item);
                                        }
                                    }}
                                >
                                    <span>{workspaceLabel(item)}</span>
                                    {item.id === workspace?.id && (
                                        <svg aria-hidden="true" width="14" height="14">
                                            <use href={`${icons}#check`} />
                                        </svg>
                                    )}
                                </div>
                            </Tooltip>
                        ))}
                    </div>
                    {busy && !items.length ? (
                        <Spinner label={tx("Loading Workspaces…")} size="compact" />
                    ) : (
                        <div className="vq-workspace-combobox-status" role="status">
                            {!items.length && !failed && tx(term ? "No matching Workspaces." : "No Workspaces yet.")}
                        </div>
                    )}
                    {failed && (
                        <button
                            type="button"
                            className="vq-workspace-combobox-action"
                            disabled={busy}
                            onClick={() => pageAction(retry)}
                        >
                            {tx("Retry Workspaces")}
                        </button>
                    )}
                    {(more || less) && (
                        <div className="vq-workspace-combobox-actions">
                            {less && (
                                <button
                                    type="button"
                                    disabled={busy}
                                    onClick={() => {
                                        pageAction(loadLess);
                                        setActive(-1);
                                    }}
                                >
                                    {tx("Load less")}
                                </button>
                            )}
                            {more && (
                                <button
                                    type="button"
                                    aria-busy={loadingMore || undefined}
                                    disabled={busy}
                                    onClick={() => pageAction(loadMore)}
                                >
                                    <ButtonLabel pending={loadingMore}>{tx("Load more")}</ButtonLabel>
                                </button>
                            )}
                        </div>
                    )}
                </div>
            )}
        </fieldset>
    );
}
