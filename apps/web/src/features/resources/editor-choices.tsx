/**
 * Selectors within the same case or flow share one private, revisioned working copy, querying available items and
 * out-of-page selected values by field and containing step.
 */
import { requirePresent } from "@veriq/contracts/required";
import {
    createContext,
    useContext,
    useEffect,
    useId,
    useLayoutEffect,
    useMemo,
    useRef,
    useState,
    type ReactNode,
} from "react";
import { Button } from "../../components/Button";
import { Field } from "../../components/Field";
import { ErrorState } from "../../components/ErrorState";
import { SearchCombobox } from "../../components/SearchCombobox";
import { PagedSearchCombobox, usePagedOptions } from "../../components/PagedSearchCombobox";
import { useQuery } from "@tanstack/react-query";
import { CollectionControls, useCollectionPage } from "../../components/collection-page";
import { latestTask } from "../../lib/latest-task";
import { tx } from "../../i18n/locale";
import type { PageQuery } from "../../lib/page-query";
import {
    useTemporaryTableTransport,
    type TemporaryContext,
    type TemporaryPage,
    type EditorChoiceField,
    type EditorChoiceFilter,
} from "../temporary-tables/temporary-table";
import { ResourceSelect, ResourceSelectItem } from "./ResourceSelect";

type Reader = {
    key: readonly [string, number];
    read(filter: EditorChoiceFilter, page: PageQuery, signal: AbortSignal): Promise<TemporaryPage<string>>;
};
// A missing provider uses a text field. A pending reader keeps the combobox mounted while choices refresh.
const Current = createContext<Reader | undefined | null>(null);
export const StepIndex = createContext<number | undefined>(undefined);
const expired = (error: unknown) =>
    /TABLE_QUERY_(EXPIRED|NOT_FOUND)|STALE_TABLE_QUERY/.test(
        String(error && typeof error === "object" && "code" in error ? error.code : error),
    );

export function EditorBindingCombobox({
    label,
    value,
    onChange,
    hideHint,
    describedBy,
}: {
    label: string;
    value: string;
    onChange: (value: string) => void;
    hideHint?: boolean;
    describedBy?: string;
}) {
    const id = useId();
    const hint = hideHint ? undefined : tx("Binding text hint");
    const reader = useContext(Current);
    const [open, setOpen] = useState(false);
    const options = usePagedOptions({
        queryKey: ["editor-choices", reader?.key, { choiceField: "bindings" }],
        read: (page, signal) => requirePresent(reader).read({ choiceField: "bindings" }, page, signal),
        rowId: (row) => row.id,
        enabled: open && !!reader,
        gcTime: 0,
    });
    if (reader === null)
        return (
            <Field htmlFor={id} label={label} hideLabel hint={hint}>
                <input
                    id={id}
                    aria-describedby={describedBy}
                    value={value}
                    onChange={(event) => onChange(event.currentTarget.value)}
                />
            </Field>
        );
    return (
        <Field htmlFor={id} label={label} hideLabel hint={hint}>
            <SearchCombobox
                id={id}
                aria-describedby={describedBy}
                value={value}
                label={value}
                labelTooltip={false}
                search={options.search}
                onInputChange={onChange}
                onReset={options.reset}
                onOpenChange={setOpen}
                onChange={onChange}
                options={options.rows.map((row) => ({ id: row.value, label: row.value, tooltip: false }))}
                more={options.more}
                loadingMore={options.loadingMore}
                less={options.less}
                onMore={options.loadMore}
                onLess={options.loadLess}
                busy={options.busy}
                error={options.error}
                errorContent={options.error && <ErrorState error={options.error} retry={options.retry} />}
                emptyLabel={tx("No bindings available")}
                placeholder={tx(
                    describedBy
                        ? "Option value placeholder"
                        : "输入值或选择占位符 / Enter a value or choose a placeholder",
                )}
                toggleLabel={label}
                loadingLabel={tx("Loading bindings…")}
                portal
            />
        </Field>
    );
}

export function EditorChoices({ source, children }: { source: string; children: ReactNode }) {
    const transport = useTemporaryTableTransport();
    const [restart, setRestart] = useState(0);
    const [error, setError] = useState<unknown>();
    const [ready, setReady] = useState<{ source: string; reader: Reader; owner: typeof transport }>();
    const host = useMemo(
        () => ({
            transport,
            restart,
            worker: undefined as ReturnType<typeof latestTask<string>> | undefined,
        }),
        [transport, restart],
    );
    const generation = useRef(0);
    const wanted = useRef("");
    const recovered = useRef(false);
    useEffect(() => {
        const transport = host.transport;
        if (!transport) return;
        const controller = new AbortController();
        let context: TemporaryContext | undefined;
        const life = ++generation.current;
        const active = () => !controller.signal.aborted && generation.current === life;
        function recover(failure: unknown) {
            if (!active()) return;
            if (expired(failure) && !recovered.current) {
                recovered.current = true;
                generation.current++;
                setReady(undefined);
                setRestart((n) => n + 1);
            } else setError(failure);
        }
        const sync = latestTask<string>({
            run: async (snapshot) => {
                const rows = transport.acceptsRowSnapshot
                    ? `[{"id":"editor","value":${snapshot}}]`
                    : [{ id: "editor", value: JSON.parse(snapshot) }];
                const next = context
                    ? await transport.replace(context.id, context.revision, rows, controller.signal)
                    : await transport.create("EDITOR_CHOICES", rows, controller.signal);
                if (!active()) {
                    await transport.close(next.id);
                    return;
                }
                context = next;
                if (wanted.current !== snapshot) return;
                const reader: Reader = {
                    key: [next.id, next.revision],
                    async read(filter, page, signal) {
                        const activeSignal = AbortSignal.any([controller.signal, signal]);
                        try {
                            const result = await transport.query<string>(
                                next.id,
                                next.revision,
                                page.page ?? 1,
                                page.size ?? 25,
                                page.q ?? "",
                                activeSignal,
                                filter,
                            );
                            activeSignal.throwIfAborted();
                            return result;
                        } catch (failure) {
                            if (!activeSignal.aborted && context === next && expired(failure)) recover(failure);
                            throw failure;
                        }
                    },
                };
                setReady({ source: snapshot, reader, owner: transport });
            },
            failed: (snapshot, failure) => {
                if (wanted.current === snapshot) recover(failure);
            },
            busy: () => {},
        });
        host.worker = sync;
        setError(undefined);
        return () => {
            controller.abort();
            sync.close();
            host.worker = undefined;
            if (context) void transport.close(context.id).catch(() => {});
        };
    }, [host]);
    useEffect(() => {
        if (wanted.current !== source) recovered.current = false;
        wanted.current = source;
        setError(undefined);
        host.worker?.submit(source);
    }, [source, host]);
    const current = ready?.source === source && ready.owner === transport && !error ? ready.reader : undefined;
    return (
        <Current.Provider value={current}>
            {error ? (
                <Button
                    tone="secondary"
                    type="button"
                    onClick={() => {
                        recovered.current = false;
                        setReady(undefined);
                        setRestart((n) => n + 1);
                    }}
                >
                    {tx("Retry")}
                </Button>
            ) : null}
            {children}
        </Current.Provider>
    );
}

/**
 * Read the step's first listener only when the user adds an extraction or switches to a network assertion; prior
 * revisions and receipts superseded by later operations are never written into the form.
 */
export function useNetworkDefault(provided?: string[]) {
    const reader = useContext(Current);
    const stepIndex = useContext(StepIndex);
    const operation = useMemo(
        () => ({
            reader,
            stepIndex,
            controller: undefined as AbortController | undefined,
        }),
        [reader, stepIndex],
    );
    const [pending, setPending] = useState(false);
    const [error, setError] = useState("");
    function cancel() {
        operation.controller?.abort();
        operation.controller = undefined;
        setPending(false);
        setError("");
    }
    useLayoutEffect(() => {
        setPending(false);
        setError("");
        return () => operation.controller?.abort();
    }, [operation]);
    function apply(commit: (first?: string) => void) {
        cancel();
        if (provided !== undefined) {
            commit(provided[0]);
            return;
        }
        if (!operation.reader) return;
        const request = new AbortController();
        operation.controller = request;
        setPending(true);
        void operation.reader
            .read({ choiceField: "network", stepIndex: operation.stepIndex }, { page: 1, size: 1 }, request.signal)
            .then(
                (page) => {
                    if (request.signal.aborted) return;
                    setPending(false);
                    commit(page.items[0]?.value);
                },
                (failure) => {
                    if (request.signal.aborted) return;
                    setPending(false);
                    setError(failure instanceof Error ? failure.message : String(failure));
                },
            );
    }
    return { apply, cancel, pending, error, available: provided !== undefined || !!reader };
}

/**
 * Keep search and paging inside the popup so leaving the picker cannot move the dialog actions during a click.
 */
export function RequestParameterSelect({
    id,
    value,
    onChange,
    "aria-describedby": describedBy,
}: {
    id: string;
    value: string;
    onChange: (name: string) => void;
    "aria-describedby"?: string;
}) {
    const reader = useContext(Current);
    return (
        <PagedSearchCombobox
            id={id}
            aria-describedby={describedBy}
            required
            portal
            enabled={!!reader}
            sourceLoading={reader === undefined}
            queryKey={["editor-choices", reader?.key, { choiceField: "parameters" }]}
            read={(page, signal) => requirePresent(reader).read({ choiceField: "parameters" }, page, signal)}
            readSelected={async (name, signal) =>
                (await reader?.read({ choiceField: "parameters", exactChoice: name }, { page: 1, size: 1 }, signal))
                    ?.items[0]
            }
            gcTime={0}
            rowId={(row) => row.value}
            rowLabel={(row) => row.value}
            value={value}
            fallbackLabel={value}
            onChange={onChange}
            toggleLabel={tx("Parameter name")}
            placeholder={tx("选择 / Select")}
            loadingLabel={tx("正在加载 / Loading…")}
            emptyLabel={(term) => tx(term ? "No matching values" : "No parameters")}
        />
    );
}

/**
 * Read the candidates for the corresponding step only when the user enters the field; stop the subscription after
 * focus leaves the control and its popup, and later edits do not trigger a query for that field.
 */
export function EditorChoiceSelect({
    field,
    label,
    value,
    onChange,
    optional,
    id,
    "aria-describedby": ariaDescribedBy,
    "aria-invalid": ariaInvalid,
}: {
    field: EditorChoiceField;
    label: string;
    value: string;
    onChange: (value: string) => void;
    optional?: boolean;
    id?: string;
    "aria-describedby"?: string;
    "aria-invalid"?: boolean;
}) {
    const reader = useContext(Current);
    const step = useContext(StepIndex);
    const group = useRef<HTMLDivElement>(null);
    const [engaged, setEngaged] = useState(false);
    useEffect(() => {
        if (!engaged) return;
        function leave(event: Event) {
            const target = event.target;
            if (!(target instanceof Element) || group.current?.contains(target)) return;
            const popup = target.closest('[role="listbox"]');
            if (popup && popup.id === group.current?.querySelector('[role="combobox"]')?.getAttribute("aria-controls"))
                return;
            setEngaged(false);
        }
        document.addEventListener("pointerdown", leave, true);
        document.addEventListener("focusin", leave, true);
        return () => {
            document.removeEventListener("pointerdown", leave, true);
            document.removeEventListener("focusin", leave, true);
        };
    }, [engaged]);
    const filter: EditorChoiceFilter =
        field === "bindings" || field === "checkpoints" || field === "parameters"
            ? { choiceField: field }
            : { choiceField: field, stepIndex: step };
    const key = ["editor-choices", reader?.key, filter];
    const list = useCollectionPage({
        queryKey: key,
        enabled: engaged && !!reader,
        subscribed: engaged && !!reader,
        gcTime: 0,
        queryFn: ({ pageParam, signal }) => requirePresent(reader).read(filter, pageParam, signal),
    });
    const rows = list.data?.items ?? [];
    const missing = !!value && !rows.some((row) => row.value === value);
    const exact = useQuery({
        queryKey: [...key, "exact", value],
        enabled: engaged && !!reader && list.isSuccess && missing,
        subscribed: engaged && !!reader,
        gcTime: 0,
        retry: false,
        queryFn: ({ signal }) =>
            requirePresent(reader).read({ ...filter, exactChoice: value }, { page: 1, size: 1 }, signal),
    });
    return (
        <div
            className="vq-editor-choice"
            ref={group}
            onFocusCapture={() => setEngaged(true)}
            onPointerDownCapture={() => setEngaged(true)}
        >
            <ResourceSelect
                id={id}
                aria-label={label}
                aria-describedby={ariaDescribedBy}
                aria-invalid={ariaInvalid}
                value={value}
                onValueChange={onChange}
                required={!optional}
            >
                {optional && <ResourceSelectItem value="">—</ResourceSelectItem>}
                {missing && (
                    <ResourceSelectItem value={value} disabled={!exact.data?.items.length}>
                        {value}
                    </ResourceSelectItem>
                )}
                {rows.map((row) => (
                    <ResourceSelectItem key={row.id} value={row.value}>
                        {row.value}
                    </ResourceSelectItem>
                ))}
            </ResourceSelect>
            {engaged && (list.view.pageCount > 1 || !!list.view.search) && (
                <CollectionControls label={label} view={list.view} busy={list.isFetching} />
            )}
            {engaged && (list.isError || exact.isError) && (
                <Button
                    tone="secondary"
                    type="button"
                    onClick={() => {
                        // The retry button disappears when the read restarts.
                        group.current?.querySelector<HTMLButtonElement>('[role="combobox"]')?.focus();
                        void list.refetch();
                        if (missing) void exact.refetch();
                    }}
                >
                    {tx("Retry")}
                </Button>
            )}
        </div>
    );
}
