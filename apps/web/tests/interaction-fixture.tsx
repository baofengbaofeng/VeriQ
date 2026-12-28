import "../src/app/agent-forms/agent-panel.css";
import "../src/app/register-locales";
import { canExportWorkspaceTable } from "../src/features/workspaces/workspace-access";
import { HttpDatasetFields, newHttpDataset } from "../src/features/resources/datasets/HttpDatasetFields";
import { Markdown } from "../src/features/agent/conversation/Markdown";
import { EditorChoices, EditorChoiceSelect } from "../src/features/resources/editor-choices";
import { ReportWorkspaceView } from "../src/features/reports/ReportPage";
import { CaseEditor } from "../src/features/resources/cases/CaseEditor";
import { VersionSelectionScope } from "../src/features/resources/version-selection";
import { TemporaryTableScope, useTemporaryTable } from "../src/features/temporary-tables/temporary-table";
import { CollectionControls, useCollectionPage } from "../src/components/collection-page";
import { pageQueryString, type Page } from "../src/lib/page-query";
/**
 * The browser fixture composes only the actual drawer, fields, inputs, and shared confirmation box, keeping
 * production styles and strict mode without copying focus or dialog implementations.
 * This entry is loaded only by the development server under the test path; it is not registered with product
 * routes and not added to the release build entry.
 * Synthetic resources have no backend; confirmation counts serve as user-visible state to verify the button
 * really receives ordinary pointer operations.
 */
import { lazy, StrictMode, Suspense, useState } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider, QueryObserver, focusManager } from "@tanstack/react-query";
import { BrowserRouter } from "react-router-dom";
import { FormProvider, useForm, useWatch } from "react-hook-form";
import * as DropdownMenu from "@radix-ui/react-dropdown-menu";
import { ChoiceTooltip, ConfirmDialog } from "@veriq/ui";
import { Button } from "../src/components/Button";
import { Field } from "../src/components/Field";
import { Input, Textarea } from "../src/components/Input";
import { Select, SelectItem } from "../src/components/Select";
import { Sheet } from "../src/components/Sheet";
import { StatusTag } from "../src/components/StatusTag";
import { TableActionCell, TableActionHeader } from "../src/components/TableActions";
import { AgentPreferences } from "../src/features/agent/AgentPreferences";
import { CloudAgentAdapter } from "../src/features/agent/adapters";
import { CloudAiAdapter } from "../src/features/ai/adapters";
import { CloudReportAdapter } from "../src/features/reports/adapters";
import { OperationFeedbackProvider } from "../src/components/operation-feedback";
import { useInlineFormValidation } from "../src/components/inline-form-validation";
import { ResourceForms, newDocument } from "../src/features/resources/ResourceForms";
import { DatasetFields, newStaticDataset } from "../src/features/resources/datasets/DatasetFields";
import { CloudResourceAdapter } from "../src/features/resources/adapters";
import { CloudBundleAdapter } from "../src/features/bundles/adapters";
import { BundleWorkspaceView } from "../src/features/bundles/BundlePage";
import { ChoiceFilter } from "../src/features/workspaces/ChoiceFilter";
import { SettingsPanel, SettingsTabList } from "../src/components/SettingsTabs";
import {
    Table,
    TableViewport,
    TableStateCell,
    DataTable,
    TableBody,
    TablePagination,
    TableSearch,
} from "../src/components/table-view";
import "../src/features/agent/agent.css";
import "../src/features/resources/resources.css";
import "../src/features/resources/resource-console.css";
import "../src/styles/style.css";
import "../src/styles/admin.css";
import "../src/styles/web-theme.css";

const FocusEditor = lazy(async () => ({ default: (await import("../src/components/SourceEditor")).SourceEditor }));
const FixtureAgent = lazy(async () => ({
    default: (await import("../src/features/agent/WebAgentWorkspaceView")).WebAgentWorkspaceView,
}));
const HistoryFixture = lazy(async () => ({
    default: (await import("../src/features/resources/VersionHistory")).VersionHistory,
}));
const ResourceDirectory = lazy(async () => ({
    default: (await import("../src/features/resources/ResourceWorkspaceView")).ResourceWorkspaceView,
}));

/**
 * The directory fixture mounts the production resource list under strict mode, with requests intercepted by
 * the browser test, ensuring replay uses real queries and cancellation signals.
 */
function ReceiptTable() {
    const table = useTemporaryTable(["row"], { kind: "MESSAGE_TABLE" });
    return <output>{table.view.rows.length}</output>;
}

function BindingFixture() {
    const [workspace, setWorkspace] = useState("bindings");
    const lifecycle = new URLSearchParams(location.search).has("receipt");
    const large = new URLSearchParams(location.search).has("large");
    const [client] = useState(() => new QueryClient());
    const [adapter] = useState(() => new CloudResourceAdapter("bindings"));
    const [controller] = useState(() => new AbortController());
    const choiceFixture = new URLSearchParams(location.search).has("editor-choices");
    const stepFixture = new URLSearchParams(location.search).has("scope");
    const steps = stepFixture
        ? [
              {
                  id: "scoped-previous",
                  action: "goto",
                  path: "/",
                  observers: Array.from({ length: large ? 60 : 27 }, (_, i) => ({
                      kind: "newPage",
                      pageKey: "tab" + i,
                  })),
              },
              {
                  id: "scoped-current",
                  action: "goto",
                  path: "/",
                  pageKey: "tab26",
                  observers: [{ id: "api", method: "GET", path: "/" }],
                  extract: [{ source: "request:api", pointer: "", to: "v", valueType: "string", required: true }],
                  afterAssertions: [
                      { id: "rule", type: "responseField", source: "response:api", operator: "equals", expected: "ok" },
                  ],
              },
          ]
        : [];
    if (large)
        steps.push(
            ...Array.from({ length: 58 }, (_, i) => ({
                id: "extra" + i,
                action: "goto",
                path: "/",
                observers: [{ id: "api", method: "GET", path: "/" }],
            })),
        );
    const form = useForm({
        defaultValues: {
            content: {
                document: {
                    datasetBindings: { sample: "original" },
                    steps,
                    fixtureInput: choiceFixture ? { destination: "" } : {},
                    initialVariables: Object.fromEntries(
                        Array.from({ length: choiceFixture ? 201 : 0 }, (_, i) => ["key" + i, "string"]),
                    ),
                },
            },
        },
    });
    const bindings = useWatch({ control: form.control, name: "content.document.datasetBindings" });
    return (
        <QueryClientProvider client={client}>
            <OperationFeedbackProvider>
                <VersionSelectionScope workspaceId="bindings" adapter={adapter} signal={controller.signal}>
                    <FormProvider {...form}>
                        {lifecycle && (
                            <>
                                <button type="button" onClick={() => setWorkspace("alternate")}>
                                    Workspace B
                                </button>
                                <button type="button" onClick={() => setWorkspace("bindings")}>
                                    Workspace A
                                </button>
                                <button type="button" onClick={() => setWorkspace("")}>
                                    Unmount editors
                                </button>
                            </>
                        )}
                        {workspace && (
                            <TemporaryTableScope workspaceId={workspace}>
                                {lifecycle ? (
                                    <>
                                        <EditorChoices source='{"fields":{},"variables":{},"steps":[]}'>
                                            {null}
                                        </EditorChoices>
                                        <ReceiptTable />
                                    </>
                                ) : (
                                    <CaseEditor versions={[]} />
                                )}
                            </TemporaryTableScope>
                        )}
                    </FormProvider>
                    <output aria-label="Bound version">{JSON.stringify(bindings)}</output>
                </VersionSelectionScope>
            </OperationFeedbackProvider>
        </QueryClientProvider>
    );
}

const markdownMessages = Array.from({ length: 17 }, (_, i) =>
    ["| Heading |", "|---|", "| first-" + i + " |", "", "| Heading |", "|---|", "| second-" + i + " |"].join("\n"),
);
function ManyTablesFixture() {
    const [queries, setQueries] = useState(false);
    const [open, setOpen] = useState(true);
    return (
        <TemporaryTableScope workspaceId="bindings">
            <button type="button" onClick={() => setOpen(false)}>
                Close conversation
            </button>
            {open && (
                <>
                    {markdownMessages.map((message) => (
                        <Markdown key={message}>{message}</Markdown>
                    ))}
                    <button type="button" onClick={() => setQueries(true)}>
                        Open temporary queries
                    </button>
                    {queries &&
                        markdownMessages.map((message) => (
                            <div key={message}>
                                <ReceiptTable />
                                <ReceiptTable />
                            </div>
                        ))}
                </>
            )}
        </TemporaryTableScope>
    );
}

let serializedTerms = 0;
const valuesFixture = Array.from({ length: 75 }, (_, i) => ({
    id: "row" + i,
    get terms() {
        serializedTerms++;
        return ["row" + i];
    },
}));
const fixtureRowId = (row: { id: string }) => row.id;
function MemoTableFixture() {
    const table = useTemporaryTable(valuesFixture, { kind: "FORM_ROWS", rowId: fixtureRowId });
    return (
        <>
            <CollectionControls view={table.view} label="Memo rows" busy={table.busy} />
            <output aria-label="Serialized terms">{serializedTerms}</output>
            <output aria-label="Visible rows">{table.view.rows.map((r) => r.id).join(" ")}</output>
        </>
    );
}

function HttpFixture() {
    const [initial] = useState(() => newHttpDataset(params.get("httpShape") === "TREE" ? "TREE" : "TABLE"));
    const form = useForm({ defaultValues: { content: { document: initial } } });
    const dataset = useWatch({ control: form.control, name: "content.document" });
    const [adapter] = useState(() => new CloudResourceAdapter("bindings"));
    const [controller] = useState(() => new AbortController());
    if (dataset.source.kind !== "HTTP") throw Error("HTTP fixture source unavailable");
    return (
        <FormProvider {...form}>
            <TemporaryTableScope workspaceId="bindings">
                <fieldset className="vq-editor-fields">
                    <VersionSelectionScope
                        workspaceId="bindings"
                        adapter={adapter}
                        signal={controller.signal}
                        searchable
                        filters={{ excludeArchived: true }}
                    >
                        <HttpDatasetFields
                            dataset={dataset}
                            source={dataset.source}
                            readOnly={params.has("readOnly")}
                            actions={
                                <>
                                    <button type="button">Save draft</button>
                                    <button type="button">Compile check</button>
                                    <button type="button">Publish version</button>
                                </>
                            }
                            preview={(body, signal) => adapter.httpPreview("dataset", body, signal)}
                        />
                    </VersionSelectionScope>
                </fieldset>
                <output aria-label="HTTP dataset document">{JSON.stringify(dataset)}</output>
            </TemporaryTableScope>
        </FormProvider>
    );
}

function PagedFormFixture({ catalog, wide }: { catalog: boolean; wide: boolean }) {
    const kind = catalog ? "ELEMENT_CATALOG" : "DATASET";
    const columns = wide
        ? Object.fromEntries(Array.from({ length: 31 }, (_, i) => ["col_" + i, "string"]))
        : { a: "string" };
    const rows = Array.from({ length: 30 }, (_, i) => ({
        key: "row_" + i,
        values: wide
            ? {
                  col_30: "row-value-" + i,
                  ...Object.fromEntries(Array.from({ length: 32 }, (_, j) => ["extra_" + j, "private-" + i])),
                  "Odd.字段": "private-" + i,
              }
            : { a: "value" },
    }));
    const [snapshot, setSnapshot] = useState("");
    const elements = rows.map(({ key }) => ({ key, locator: { by: "veriqId", value: key } }));
    const form = useForm({
        defaultValues: {
            content: {
                kind,
                document: catalog ? { schemaVersion: "1.0", elements } : { schemaVersion: "1.0", columns, rows },
            },
        },
    });
    return (
        <FormProvider {...form}>
            <TemporaryTableScope workspaceId="bindings">
                <ResourceForms kind={kind} versions={[]} />
                {wide && (
                    <>
                        <button
                            type="button"
                            onClick={() =>
                                setSnapshot(JSON.stringify(form.getValues().content.document.rows?.slice(10, 12)))
                            }
                        >
                            Inspect saved paths
                        </button>
                        <output aria-label="Saved paths">{snapshot}</output>
                    </>
                )}
            </TemporaryTableScope>
        </FormProvider>
    );
}

function BundleFixture() {
    const workspaceId = "00000000-0000-4000-8000-000000000001";
    const [client] = useState(() => new QueryClient({ defaultOptions: { queries: { retry: false } } }));
    const [adapter] = useState(() => new CloudBundleAdapter(workspaceId));
    const [canEdit, setCanEdit] = useState(true);
    const [canDownload, setCanDownload] = useState(true);
    return (
        <QueryClientProvider client={client}>
            <OperationFeedbackProvider>
                <BundleWorkspaceView
                    workspaceId={workspaceId}
                    adapter={adapter}
                    signal={undefined}
                    canDownload={canDownload}
                    canEdit={canEdit}
                />
                {params.has("permissions") && (
                    <>
                        <Button onClick={() => setCanEdit(false)}>Revoke editing</Button>
                        <Button onClick={() => setCanDownload(false)}>Revoke downloads</Button>
                        <Button onClick={() => void client.invalidateQueries()}>Reload choices</Button>
                    </>
                )}
            </OperationFeedbackProvider>
        </QueryClientProvider>
    );
}

function ResourceDirectoryFixture() {
    const workspace = {
        id: "00000000-0000-4000-8000-000000000001",
        name: "Synthetic resource workspace",
        key: "synthetic-resource-workspace",
        role: "OWNER",
        archived: false,
        createdAt: "2026-01-01T00:00:00Z",
    } as const;
    const [adapter] = useState(() => new CloudResourceAdapter(workspace.id));
    const [client] = useState(() => new QueryClient({ defaultOptions: { queries: { retry: false } } }));
    return (
        <BrowserRouter>
            <QueryClientProvider client={client}>
                <OperationFeedbackProvider>
                    <Suspense>
                        <ResourceDirectory
                            workspace={workspace}
                            adapter={adapter}
                            fixedKind={
                                new URLSearchParams(location.search).has("element-catalog")
                                    ? "ELEMENT_CATALOG"
                                    : "DATASET"
                            }
                            webConsole
                            library
                        />
                    </Suspense>
                </OperationFeedbackProvider>
            </QueryClientProvider>
        </BrowserRouter>
    );
}

/**
 * The conversation and settings fixture mounts real components and transport adapters, with the test
 * intercepting requests for a synthetic workspace, avoiding reading or writing records from the development
 * database.
 */
function AgentFixture({ conversation = false, panel = false }: { conversation?: boolean; panel?: boolean }) {
    const workspace = {
        id: "00000000-0000-4000-8000-000000000001",
        name: "Synthetic model workspace",
        key: "synthetic-model-workspace",
        role: "OWNER",
        archived: false,
        createdAt: "2026-01-01T00:00:00Z",
    } as const;
    const [client] = useState(() => new QueryClient({ defaultOptions: { queries: { retry: false } } }));
    const [adapter] = useState(() => new CloudAgentAdapter(workspace.id));
    const [providers] = useState(() => new CloudAiAdapter(workspace.id));
    const [reports] = useState(() => new CloudReportAdapter(workspace.id));
    const conversationView = (
        <Suspense>
            <FixtureAgent
                workspace={workspace}
                owner="synthetic-owner"
                ownerName="Synthetic owner"
                adapter={adapter}
                providers={providers}
                reports={reports}
                navigate={() => null}
            />
        </Suspense>
    );
    return (
        <QueryClientProvider client={client}>
            <OperationFeedbackProvider>
                {panel ? (
                    <div className="vq-header">
                        <section className="vq-agent-panel" role="dialog" aria-label="Agent">
                            <div className="vq-agent-panel-body">{conversationView}</div>
                        </section>
                    </div>
                ) : conversation ? (
                    conversationView
                ) : (
                    <AgentPreferences workspace={workspace} owner="synthetic-owner" />
                )}
            </OperationFeedbackProvider>
        </QueryClientProvider>
    );
}

/**
 * The focus fixture uses actual combo search, input controls, and default tabs to verify background changes;
 * the editor loads language and command services only in its dedicated scenarios.
 */
function FocusFixture({ editor, longOptions }: { editor: boolean; longOptions: boolean }) {
    const [tab, setTab] = useState<"basic" | "members">("basic");
    const [search, setSearch] = useState("");
    const [selection, setSelection] = useState("alpha");
    const [status, setStatus] = useState("");
    const longOption = `Long synthetic option ${"identifier".repeat(20)}`;
    return (
        <main>
            <SettingsTabList
                tabs={[
                    { id: "basic", label: "Basic information" },
                    { id: "members", label: "Members" },
                ]}
                selected={tab}
                prefix="focus-fixture"
                activate={setTab}
                label="Workspace settings"
                variant="default"
            />
            <TableSearch label="Search synthetic items" value={search} onChange={setSearch} />
            <Field label="Synthetic name">
                <Input defaultValue="Sample" />
            </Field>
            <Field label="Synthetic email">
                <Input type="email" />
            </Field>
            <Field label="Synthetic description">
                <Textarea />
            </Field>
            <DropdownMenu.Root>
                <DropdownMenu.Trigger asChild>
                    <Button>Synthetic dropdown</Button>
                </DropdownMenu.Trigger>
                <DropdownMenu.Portal>
                    <DropdownMenu.Content className="vq-dropdown" sideOffset={4}>
                        <DropdownMenu.CheckboxItem className="vq-dropdown-item" checked>
                            Alpha
                        </DropdownMenu.CheckboxItem>
                        <DropdownMenu.CheckboxItem className="vq-dropdown-item" checked={false}>
                            Beta
                        </DropdownMenu.CheckboxItem>
                        <DropdownMenu.CheckboxItem className="vq-dropdown-item" disabled>
                            Disabled option
                        </DropdownMenu.CheckboxItem>
                        {longOptions ? (
                            <ChoiceTooltip content={longOption}>
                                <DropdownMenu.Item className="vq-dropdown-item">
                                    <span>{longOption}</span>
                                </DropdownMenu.Item>
                            </ChoiceTooltip>
                        ) : null}
                    </DropdownMenu.Content>
                </DropdownMenu.Portal>
            </DropdownMenu.Root>
            <Select
                value={selection}
                onValueChange={setSelection}
                aria-label="Synthetic select"
                appearance="default-dropdown"
            >
                <SelectItem value="alpha">Alpha</SelectItem>
                <SelectItem value="beta">Beta</SelectItem>
                <SelectItem value="disabled" disabled>
                    Disabled option
                </SelectItem>
                {longOptions ? (
                    <SelectItem value="long" tooltip={longOption}>
                        {longOption}
                    </SelectItem>
                ) : null}
            </Select>
            <ChoiceFilter
                label="Status"
                value={status}
                onChange={setStatus}
                choices={[
                    ["", "All"],
                    ["true", "Enabled"],
                    ["false", "Disabled"],
                ]}
            />
            {editor ? (
                <Suspense>
                    <FocusEditor label="Synthetic JSON" value={'{"name":"Example"}'} />
                </Suspense>
            ) : null}
        </main>
    );
}

/**
 * The paging fixture places real pagination after the admin console body and table, using longer page
 * numbers to measure the actual layout of page buttons in both viewports.
 */
function PaginationFixture() {
    const [page, setPage] = useState(10001);
    return (
        <div className="vq-shell">
            <main className="vq-content">
                <Table appearance="standard">
                    <thead>
                        <tr>
                            <th scope="col">Name</th>
                        </tr>
                    </thead>
                    <tbody>
                        <tr>
                            <td>Synthetic member</td>
                        </tr>
                    </tbody>
                </Table>
                <TablePagination view={{ page, pageCount: 10002, setPage }} label="Synthetic table pages" />
            </main>
        </div>
    );
}

/**
 * The table fixture uses the same paging state and production table frame, retaining filterable display
 * columns while using synthetic text to check escaping behavior after export.
 */
function DataTableFixture({ exportAllowed }: { exportAllowed: boolean }) {
    const collection = useCollectionPage({
        queryKey: ["example-table"],
        queryFn: async ({ pageParam, signal }): Promise<Page<{ name: string; note: string; badges?: string[] }>> => {
            const response = await fetch("/fixture/data-table" + pageQueryString(pageParam), { signal });
            return response.json();
        },
    });
    const view = { ...collection.view, rows: collection.data?.items ?? [] };
    const table = (
        <TableViewport>
            <Table appearance="standard" aria-label="Example records">
                <thead>
                    <tr>
                        <th scope="col">Name</th>
                        <th scope="col">Note</th>
                        <TableActionHeader scope="col" />
                    </tr>
                </thead>
                <TableBody columns={3} loading={collection.isFetching && !view.rows.length}>
                    {view.rows.map((row) => (
                        <tr key={row.name}>
                            <td>{row.name}</td>
                            <td>
                                {row.badges?.map((label) => <StatusTag key={label}>{label}</StatusTag>) ?? row.note}
                            </td>
                            <TableActionCell>Open</TableActionCell>
                        </tr>
                    ))}
                    {view.rows.length === 0 && (
                        <tr>
                            <TableStateCell colSpan={3}>No matching records.</TableStateCell>
                        </tr>
                    )}
                </TableBody>
            </Table>
        </TableViewport>
    );
    return (
        <div className="vq-shell">
            <main className="vq-content">
                <DataTable
                    label="Example records"
                    view={view}
                    searchLabel="Search records"
                    paginationLabel="Example record pages"
                    exportAllowed={exportAllowed}
                    exportColumns={[
                        { label: "Name", value: (row) => row.name },
                        { label: "Note", value: (row) => row.note },
                    ]}
                >
                    {table}
                </DataTable>
            </main>
        </div>
    );
}

/**
 * Dataset tests use the actual form document and drawer, observing controlled values after field type
 * changes and preserving table scroll and overlay focus scope.
 * The graphical form sits below the primary tab, ensuring controls can use the drawer's full content width;
 * the fixture does not participate in backend resource reads or writes.
 */
function DatasetFixture({ shape = "TABLE" }: { shape?: "TABLE" | "TREE" }) {
    const [open, setOpen] = useState(false);
    const readOnly = new URLSearchParams(location.search).has("readOnly");
    const [initial] = useState(() => {
        const document = newStaticDataset(shape);
        if (shape === "TREE" && new URLSearchParams(location.search).get("datasetRows") === "105")
            document.source.rows = Array.from({ length: 105 }, (_, index) => ({
                key: `node_${String(index + 1).padStart(3, "0")}`,
                parentKey: null,
                order: index,
                values: { name: `Node ${index + 1}` },
            }));
        return document;
    });
    const form = useForm({ defaultValues: { content: { document: initial } } });
    const dataset = useWatch({ control: form.control, name: "content.document" });
    const title = shape === "TREE" ? "Synthetic tree dataset" : "Synthetic dataset";
    const prefix = `synthetic-dataset-${shape}`;
    return (
        <>
            <button type="button" onClick={() => setOpen(true)}>
                Edit {title.toLowerCase()}
            </button>
            <Sheet open={open} onOpenChange={setOpen} title={title} resizable>
                <FormProvider {...form}>
                    <SettingsTabList
                        tabs={[{ id: "form", label: "Data (Form)", icon: "design" }]}
                        selected="form"
                        prefix={prefix}
                        activate={() => {}}
                        label="Dataset editor"
                        variant="default"
                    />
                    <div className="vq-dataset-panels">
                        <SettingsPanel tab="form" selected="form" prefix={prefix}>
                            <fieldset className="vq-editor-fields">
                                <TemporaryTableScope workspaceId="synthetic-dataset">
                                    <DatasetFields dataset={dataset} readOnly={readOnly} />
                                </TemporaryTableScope>
                            </fieldset>
                        </SettingsPanel>
                    </div>
                </FormProvider>
            </Sheet>
        </>
    );
}

/**
 * The fixture holds only open state and confirmation counts; two naturally named entries simulate list editing
 * and resource creation, making original focus ownership easy to verify.
 * Closing, nested cancel, focus trapping, and hint display are all left to actual components, with no extra
 * event handlers patching interaction.
 * Field content is public synthetic suggestion and contains no real recovery phrase, user information, or test
 * locator marker.
 */
function InteractionFixture() {
    const [open, setOpen] = useState(false);
    const [archives, setArchives] = useState(0);
    const [queryClient] = useState(() => new QueryClient({ defaultOptions: { queries: { retry: false } } }));
    const advice = "Use a unique synthetic recovery phrase. Store it offline and never reuse an account password.";
    return (
        <main>
            <h1>Synthetic resource interactions</h1>
            <button type="button" onClick={() => setOpen(true)}>
                Edit synthetic resource
            </button>
            <button type="button" onClick={() => setOpen(true)}>
                Create synthetic resource
            </button>
            <Button>Default synthetic action</Button>
            <Button size="regular">Regular synthetic action</Button>
            <QueryClientProvider client={queryClient}>
                <TemporaryTableScope workspaceId="bindings">
                    <OperationFeedbackProvider>
                        <DatasetFixture />
                        <DatasetFixture shape="TREE" />
                    </OperationFeedbackProvider>
                </TemporaryTableScope>
            </QueryClientProvider>
            <Sheet
                open={open}
                onOpenChange={setOpen}
                title="Synthetic resource"
                description="Component regression fixture"
                resizable
            >
                <p role="status">Archive confirmations: {archives}</p>
                <Field label="Synthetic recovery phrase" htmlFor="synthetic-phrase" longHint={advice}>
                    <Input id="synthetic-phrase" defaultValue="public synthetic phrase" />
                </Field>
                <ConfirmDialog
                    title="Archive synthetic resource?"
                    trigger="Archive synthetic resource"
                    confirmLabel="Confirm archive"
                    cancelLabel="Cancel archive"
                    onConfirm={() => setArchives((n) => n + 1)}
                >
                    This synthetic archive only increments the visible confirmation count.
                </ConfirmDialog>
                <span id="synthetic-nickname-status" className="vq-visually-hidden">
                    Visible to current members.
                </span>
                <Field
                    label="Synthetic nickname"
                    htmlFor="synthetic-nickname"
                    hint="Shown to synthetic peers."
                    required
                >
                    <Input id="synthetic-nickname" aria-describedby="synthetic-nickname-status" required />
                </Field>
                <Field label="Synthetic initials" hint="Used in the avatar.">
                    <Input />
                </Field>
            </Sheet>
        </main>
    );
}

/**
 * Mounting under real strict mode makes components experience development effect replay; an ordinary root
 * node must not mask focus lifecycle problems during the drawer's first mount.
 * The entry container only handles React mounting, and browser cases always access content through
 * user-perceivable roles, names, and labels.
 */
const container = document.getElementById("root");
if (!container) throw new Error("INTERACTION_FIXTURE_ROOT_MISSING");
function CatalogFormFixture() {
    const content = params.has("legacy-role")
        ? {
              kind: "ELEMENT_CATALOG",
              document: {
                  schemaVersion: "1.0",
                  elements: [{ key: "legacy", locator: { by: "role", role: "legacy-role", exact: true } }],
              },
          }
        : newDocument("ELEMENT_CATALOG", "catalog", "Catalog");
    if (params.has("many-elements"))
        content.document.elements = Array.from({ length: 27 }, (_, index) => ({
            key: `element_${index + 1}`,
            locator: { by: "css", value: `#element-${index + 1}` },
        }));
    const form = useForm({ defaultValues: { content } });
    return (
        <FormProvider {...form}>
            <TemporaryTableScope workspaceId="bindings">
                <ResourceForms
                    kind="ELEMENT_CATALOG"
                    versions={[]}
                    lockCatalogEdits={params.has("readonly")}
                    allowDatasetExport
                />
            </TemporaryTableScope>
            <output aria-label="Catalog JSON">{JSON.stringify(useWatch({ control: form.control }))}</output>
        </FormProvider>
    );
}
const params = new URLSearchParams(location.search);
let content = <InteractionFixture />;
if (params.has("pagination")) content = <PaginationFixture />;
if (params.has("data-table")) {
    content = (
        <QueryClientProvider client={new QueryClient()}>
            <DataTableFixture exportAllowed={canExportWorkspaceTable(params.has("viewer") ? "VIEWER" : "OWNER")} />
        </QueryClientProvider>
    );
    document.documentElement.dataset.veriqWeb = "";
}
if (params.has("memo-table"))
    content = (
        <TemporaryTableScope workspaceId="bindings">
            <MemoTableFixture />
        </TemporaryTableScope>
    );
if (params.has("sample"))
    Object.assign(window, {
        refocusSample: () => {
            focusManager.setFocused(false);
            focusManager.setFocused(true);
        },
    });
if (params.has("sample"))
    content = (
        <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
            <OperationFeedbackProvider>
                <HttpFixture />
            </OperationFeedbackProvider>
        </QueryClientProvider>
    );
if (params.has("review-versions"))
    content = (
        <QueryClientProvider client={new QueryClient()}>
            <Suspense>
                <HistoryFixture
                    active
                    workspaceId="bindings"
                    adapter={new CloudResourceAdapter("bindings")}
                    resource={{
                        id: "dataset",
                        key: "dataset",
                        name: "Dataset",
                        kind: "DATASET",
                        status: "PUBLISHED",
                        workspaceId: "bindings",
                        latestVersionId: "00000000-0000-4000-8000-000000000004",
                    }}
                    signal={new AbortController().signal}
                    content={{
                        kind: "DATASET",
                        document: { schemaVersion: "1.0", columns: { label: "string" }, rows: [] },
                    }}
                />
            </Suspense>
        </QueryClientProvider>
    );
if (params.has("many-tables")) content = <ManyTablesFixture />;
if (params.has("markdown-links"))
    content = (
        <Markdown>
            {[
                "[Plain](/help)",
                '[Guide](https://example.invalid/docs "Read &lt;b&gt;carefully&lt;/b&gt;")',
                '[Unsupported](ftp://example.invalid/file "Unavailable")',
                "![Remote image](https://example.invalid/image.png)",
                "",
                "| Name |",
                "| --- |",
                '| [Table guide](/table "Table details") |',
            ].join("\n")}
        </Markdown>
    );
if (params.has("blur-choice")) {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    let leave: (() => void) | undefined;
    Object.assign(window, {
        choicePeer: (enabled: boolean) => {
            if (!enabled) {
                leave?.();
                return;
            }
            const read = client
                .getQueryCache()
                .getAll()
                .find((query) => query.state.fetchStatus === "fetching");
            if (!read) throw Error("MISSING_CHOICE_QUERY");
            leave = new QueryObserver(client, { queryKey: read.queryKey, queryFn: read.options.queryFn }).subscribe(
                () => {},
            );
        },
    });
    content = (
        <QueryClientProvider client={client}>
            <TemporaryTableScope workspaceId="bindings">
                <EditorChoices source='{"parameters":{"selected":"string"}}'>
                    <EditorChoiceSelect field="parameters" value="" label="Parameter" onChange={() => {}} />
                </EditorChoices>
                <button type="button">Outside</button>
            </TemporaryTableScope>
        </QueryClientProvider>
    );
}
if (params.has("review-form"))
    content = (
        <PagedFormFixture
            catalog={params.get("review-form") === "catalog"}
            wide={params.get("review-form") === "wide"}
        />
    );
if (params.has("review-report"))
    content = (
        <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
            <OperationFeedbackProvider>
                <ReportWorkspaceView
                    adapter={new CloudReportAdapter("bindings")}
                    initialRunId="sample"
                    initialAuditOpen
                    operationAudit={
                        params.has("audit") ? { identity: "synthetic-actor", workspaceId: "bindings" } : undefined
                    }
                />
            </OperationFeedbackProvider>
        </QueryClientProvider>
    );
if (params.has("binding-race")) content = <BindingFixture />;
if (params.has("catalog-form")) content = <CatalogFormFixture />;
if (params.has("resource-directory")) content = <ResourceDirectoryFixture />;
if (params.has("bundle-workspace")) content = <BundleFixture />;
if (params.has("model-settings") || params.has("agent-appearance")) {
    const appearance = params.get("agent-appearance");
    content = <AgentFixture conversation={params.has("agent-appearance")} panel={appearance === "panel"} />;
}
if (params.has("focus")) {
    const mode = params.get("focus");
    content = <FocusFixture editor={mode === "editor"} longOptions={mode === "long-menu"} />;
}
if (params.has("pagination") || params.has("focus") || params.has("model-settings") || params.has("agent-appearance")) {
    document.documentElement.dataset.veriqWeb = "";
}
function FixtureWithValidation() {
    useInlineFormValidation();
    return content;
}
createRoot(container).render(
    <StrictMode>
        <FixtureWithValidation />
    </StrictMode>,
);
