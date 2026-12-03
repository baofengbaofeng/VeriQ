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
 * 浏览器夹具仅组合实际抽屉、字段、输入和共享确认框，保留生产样式与严格模式，不复制焦点或对话框实现。
 * 本入口只由开发服务器按测试路径加载，未注册到产品路由，也未加入发布构建入口。
 * 合成资源没有后端；确认次数作为用户可见状态验证按钮确实收到普通指针操作。
 */
import { lazy, StrictMode, Suspense, useState } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider, QueryObserver, focusManager } from "@tanstack/react-query";
import { BrowserRouter } from "react-router-dom";
import { FormProvider, useForm, useWatch } from "react-hook-form";
import * as DropdownMenu from "@radix-ui/react-dropdown-menu";
import { ConfirmDialog } from "@veriq/ui";
import { Button } from "../src/components/Button";
import { Field } from "../src/components/Field";
import { Input, Textarea } from "../src/components/Input";
import { Select, SelectItem } from "../src/components/Select";
import { Sheet } from "../src/components/Sheet";
import { AgentModelControls } from "../src/features/agent/ModelSettings";
import { CloudAgentAdapter } from "../src/features/agent/adapters";
import { CloudAiAdapter } from "../src/features/ai/adapters";
import { CloudReportAdapter } from "../src/features/reports/adapters";
import { OperationFeedbackProvider } from "../src/components/operation-feedback";
import { ResourceForms, newDocument } from "../src/features/resources/ResourceForms";
import { DatasetFields, newStaticDataset } from "../src/features/resources/datasets/DatasetFields";
import { CloudResourceAdapter } from "../src/features/resources/adapters";
import { ChoiceFilter } from "../src/features/workspaces/ChoiceFilter";
import { SettingsPanel, SettingsTabList } from "../src/components/SettingsTabs";
import { DataTable, TablePagination, TableSearch } from "../src/components/table-view";
import "../src/components/menu-focus";
import "../src/features/agent/agent.css";
import "../src/features/resources/resources.css";
import "../src/features/resources/resource-console.css";
import "../src/styles/style.css";
import "../src/styles/admin.css";
import "../src/styles/web-theme.css";

const FocusEditor = lazy(async () => ({ default: (await import("../src/features/resources/Monaco")).Monaco }));
const FixtureAgent = lazy(async () => ({
    default: (await import("../src/features/agent/AgentWorkspaceView")).AgentWorkspaceView,
}));
const HistoryFixture = lazy(async () => ({
    default: (await import("../src/features/resources/VersionHistory")).VersionHistory,
}));
const ResourceDirectory = lazy(async () => ({
    default: (await import("../src/features/resources/ResourceWorkspaceView")).ResourceWorkspaceView,
}));

/**
 * 目录夹具在严格模式挂载生产资源列表，请求由浏览器测试拦截，保证重放时使用真实查询和取消信号。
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
                        Array.from({ length: choiceFixture ? 60 : 0 }, (_, i) => ["key" + i, "string"]),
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
    const [open, setOpen] = useState(true);
    return (
        <TemporaryTableScope workspaceId="bindings">
            <button type="button" onClick={() => setOpen(false)}>
                Close conversation
            </button>
            {open && markdownMessages.map((message) => <Markdown key={message}>{message}</Markdown>)}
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
    if (dataset.source.kind !== "HTTP") throw Error("HTTP fixture source unavailable");
    return (
        <FormProvider {...form}>
            <TemporaryTableScope workspaceId="bindings">
                <fieldset className="vq-editor-fields">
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
                                setSnapshot(JSON.stringify(form.getValues().content.document.rows?.slice(25, 27)))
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
 * 会话与设置夹具挂载真实组件和传输适配器，由测试拦截合成工作区的请求，避免测试从开发数据库读取或写入记录。
 */
function AgentFixture({
    conversation = false,
    wide = false,
    sheet = false,
}: {
    conversation?: boolean;
    wide?: boolean;
    sheet?: boolean;
}) {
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
    const renderConversation = (fullWidth: boolean) => (
        <Suspense>
            <FixtureAgent
                workspace={workspace}
                owner="synthetic-owner"
                ownerName="Synthetic owner"
                adapter={adapter}
                providers={providers}
                reports={reports}
                wide={fullWidth}
                navigate={() => null}
            />
        </Suspense>
    );
    return (
        <QueryClientProvider client={client}>
            <OperationFeedbackProvider>
                {sheet ? (
                    <Sheet title="Test Agent" open onOpenChange={() => {}} size="third" resizable>
                        {renderConversation}
                    </Sheet>
                ) : conversation ? (
                    renderConversation(wide)
                ) : (
                    <AgentModelControls
                        workspace={workspace}
                        owner="synthetic-owner"
                        adapter={adapter}
                        providers={providers}
                    />
                )}
            </OperationFeedbackProvider>
        </QueryClientProvider>
    );
}

/**
 * 焦点夹具用实际的组合搜索、输入控件与线型标签验证背景变化，编辑器仅在其专属场景加载语言和命令服务。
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
                className="vq-settings-tabs"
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
                    <Button size="compact">Synthetic dropdown</Button>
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
                            <DropdownMenu.Item className="vq-dropdown-item">{longOption}</DropdownMenu.Item>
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
                {longOptions ? <SelectItem value="long">{longOption}</SelectItem> : null}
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
 * 分页夹具把真实分页放在管理台正文与表格之后，使用较长的页码测量换页按钮在两档视口中的实际排版。
 */
function PaginationFixture() {
    const [page, setPage] = useState(10001);
    return (
        <div className="vq-shell">
            <main className="vq-content">
                <table className="vq-user-table">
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
                </table>
                <TablePagination view={{ page, pageCount: 10002, setPage }} label="Synthetic table pages" />
            </main>
        </div>
    );
}

/**
 * 表格夹具使用相同的分页状态和生产表格框架，保留可筛选的显示列，同时用合成文本检查导出后的转义行为。
 */
function DataTableFixture({ exportAllowed }: { exportAllowed: boolean }) {
    const collection = useCollectionPage({
        queryKey: ["example-table"],
        queryFn: async ({ pageParam, signal }): Promise<Page<{ name: string; note: string }>> => {
            const response = await fetch("/fixture/data-table" + pageQueryString(pageParam), { signal });
            return response.json();
        },
    });
    const view = { ...collection.view, rows: collection.data?.items ?? [] };
    const table = (
        <div className="table-scroll">
            <table className="vq-user-table" aria-label="Example records">
                <thead>
                    <tr>
                        <th scope="col">Name</th>
                        <th scope="col">Note</th>
                    </tr>
                </thead>
                <tbody>
                    {view.rows.map((row) => (
                        <tr key={row.name}>
                            <td>{row.name}</td>
                            <td>{row.note}</td>
                        </tr>
                    ))}
                    {view.rows.length === 0 && (
                        <tr>
                            <td className="vq-table-empty" colSpan={2}>
                                No matching records.
                            </td>
                        </tr>
                    )}
                </tbody>
            </table>
        </div>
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
 * 数据集测试使用实际表单文档和抽屉，观察字段类型变更后的受控值，并保留表格滚动和弹层焦点范围。
 * 图形表单置于一级页签下方，确保控件可使用抽屉的整个内容宽度；夹具不参与后端资源读取或写入。
 */
function DatasetFixture({ shape = "TABLE" }: { shape?: "TABLE" | "TREE" }) {
    const [open, setOpen] = useState(false);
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
            <Sheet open={open} onOpenChange={setOpen} title={title} size="third">
                <FormProvider {...form}>
                    <SettingsTabList
                        tabs={[{ id: "form", label: "Data (Form)", icon: "design" }]}
                        selected="form"
                        prefix={prefix}
                        activate={() => {}}
                        label="Dataset editor"
                        className="vq-settings-tabs vq-dataset-tabs"
                    />
                    <div className="vq-dataset-panels">
                        <SettingsPanel tab="form" selected="form" prefix={prefix}>
                            <fieldset className="vq-editor-fields">
                                <TemporaryTableScope workspaceId="synthetic-dataset">
                                    <DatasetFields dataset={dataset} />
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
 * 夹具只持有打开状态与确认计数，两个自然命名的入口分别模拟列表编辑和新增资源，便于核对原始焦点归属。
 * 关闭、嵌套取消、焦点圈定和提示展示全部交给实际组件，不设置额外事件处理器修补交互。
 * 字段内容是公开合成建议，不包含真实恢复短语、用户信息或测试定位标记。
 */
function InteractionFixture() {
    const [open, setOpen] = useState(false);
    const [archives, setArchives] = useState(0);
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
            <Button size="compact">Compact synthetic action</Button>
            <Button size="regular">Regular synthetic action</Button>
            <TemporaryTableScope workspaceId="bindings">
                <DatasetFixture />
                <DatasetFixture shape="TREE" />
            </TemporaryTableScope>
            <Sheet
                open={open}
                onOpenChange={setOpen}
                title="Synthetic resource"
                description="Component regression fixture"
                size="third"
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
 * 使用真实严格模式挂载使组件经历开发期效果重放，不能用普通根节点掩盖抽屉首次挂载时的焦点生命周期问题。
 * 入口容器只承担 React 挂载职责，浏览器用例始终通过用户可感知的角色、名称和标签访问内容。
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
        <QueryClientProvider client={new QueryClient()}>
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
            <ReportWorkspaceView adapter={new CloudReportAdapter("bindings")} initialRunId="sample" initialAuditOpen />
        </QueryClientProvider>
    );
if (params.has("binding-race")) content = <BindingFixture />;
if (params.has("catalog-form")) content = <CatalogFormFixture />;
if (params.has("resource-directory")) content = <ResourceDirectoryFixture />;
if (params.has("model-settings") || params.has("agent-appearance")) {
    const appearance = params.get("agent-appearance");
    content = (
        <AgentFixture
            conversation={params.has("agent-appearance")}
            wide={appearance === "wide"}
            sheet={appearance === "sheet"}
        />
    );
}
if (params.has("focus")) {
    const mode = params.get("focus");
    content = <FocusFixture editor={mode === "editor"} longOptions={mode === "long-menu"} />;
}
if (params.has("pagination") || params.has("focus") || params.has("model-settings") || params.has("agent-appearance")) {
    document.documentElement.dataset.veriqWeb = "";
}
createRoot(container).render(<StrictMode>{content}</StrictMode>);
