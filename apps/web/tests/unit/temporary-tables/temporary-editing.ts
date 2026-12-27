/**
 * Real components verify stable identity and late synchronization of temporary editing; import records and
 * tree candidates render only the specified page returned by a trusted query and cannot restore full
 * client-side filtering.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { chromium } from "@playwright/test";
import { build, transformWithEsbuild } from "vite";

test("deleted rows cannot write through stale indices and import previews query later pages", async () => {
    const entry = "virtual:temporary-editing.tsx";
    const id = `\0${entry}`;
    const source = `
import React, {useState} from "react";
import {createRoot} from "react-dom/client";
import {TemporaryTableScope, useTemporaryTable} from "/src/features/temporary-tables/temporary-table.tsx";
import {OperationFeedbackProvider} from "/src/components/operation-feedback.tsx";
import {ImportRows} from "/src/features/resources/datasets/DatasetImportRows.tsx";
import {DatasetFields} from "/src/features/resources/datasets/DatasetFields.tsx";
import {FormProvider,useForm} from "react-hook-form";
import {QueryClient,QueryClientProvider} from "@tanstack/react-query";
import {VersionSelectionScope,VersionSelection} from "/src/features/resources/version-selection.tsx";
import "/src/app/register-locales.ts";
import {appI18n} from "/src/i18n/locale.ts";
let snapshot = [], revision = 1, hold = true;
const contexts = new Map();
window.queries = [];
const transport = {
  preflight: async () => ({issues: []}),
  create: async (kind, rows) => {
    const id = String(contexts.size + 1); contexts.set(id, rows); snapshot = rows;
    return {id, revision:1, expiresAt:"2099-01-01T00:00:00Z"};
  },
  replace: async (id, before, rows) => {
    if (hold) await new Promise(resolve => {window.release = resolve;});
    contexts.set(id, rows); snapshot = rows; revision = before + 1;
    return {id, revision, expiresAt:"2099-01-01T00:00:00Z"};
  },
  query: async (id, revision, page, size, q) => {
    window.queries.push({page, size, q});
    const all = contexts.get(id).filter(r => !q || r.value.row?.key.includes(q));
    return {items:all.slice((page-1)*size,page*size),page,size,
      total:all.length,totalPages:Math.ceil(all.length/size),revision};
  },
  close: async () => {},
};
function Editing() {
  const [rows,setRows] = useState(["a","b","c"].map(key => ({key,values:{text:key}})));
  window.currentRows = rows;
  const indexed = rows.map((row,index)=>({row,index}));
  const state = useTemporaryTable(indexed,{kind:"DATASET_ROWS",rowId:({row})=>row.key});
  return <><button onClick={()=>setRows(rows.filter(r=>r.key!=="a"))}>Delete a</button>
    {state.view.rows.map(({row,index})=><input key={row.key} aria-label={row.key}
      value={row.values.text} onChange={e=>setRows(rows.map((r,i)=>i===index?
        {...r,values:{text:e.target.value}}:r))}/>)}</>;
}
const dataset = {schemaVersion:"2.0",shape:"TABLE",fields:{
  text:{type:"string",required:true,nullable:false}},source:{kind:"STATIC",rows:[]}};
const root = createRoot(document.querySelector("main"));
const client = new QueryClient();
const scope = child => <QueryClientProvider client={client}>
  <OperationFeedbackProvider>
    <TemporaryTableScope workspaceId="test" transport={transport}>{child}</TemporaryTableScope>
  </OperationFeedbackProvider>
</QueryClientProvider>;
window.showImport = () => {hold=false; root.render(scope(<ImportRows dataset={dataset} readOnly={false}
  allowTableExport={false} apply={()=>{}}/>));};
function Tree() {
  const tree={...dataset,shape:"TREE",source:{kind:"STATIC",rows:Array.from({length:61},(_,i)=>({
    key:"parent_"+i,parentKey:null,order:i,values:{text:"parent "+i}}))}};
  const form=useForm({defaultValues:{content:{kind:"DATASET",document:tree}}});
  return <FormProvider {...form}><DatasetFields dataset={tree} readOnly={false}/></FormProvider>;
}
window.showTree=()=>root.render(scope(<Tree/>));
window.versionQueries=[];
const versionAdapter={versionOptions:async options=>{
  window.versionQueries.push(options);
  const names=options.excludeArchived?["Active"]:["Active","Archived"];
  return {page:options.page,size:options.size,total:names.length,totalPages:1,
    items:names.map((name,i)=>({id:"version_"+i,resourceId:"resource_"+i,
      kind:"DATASET",versionNo:1,resourceName:name,resourceKey:name}))};
},versionOption:async()=>{throw new Error("UNEXPECTED_DETAIL_READ");}};
function Versions(){
  const [exclude,setExclude]=useState(false);
  return <QueryClientProvider client={client}><VersionSelectionScope workspaceId="same-workspace"
    adapter={versionAdapter} signal={new AbortController().signal} filters={{excludeArchived:exclude}}>
    <button onClick={()=>setExclude(true)}>Exclude archived</button>
    <VersionSelection label="Dataset version" kind="DATASET" value="" onChange={()=>{}}/>
  </VersionSelectionScope></QueryClientProvider>;
}
window.showVersions=()=>root.render(<Versions/>);

void appI18n.changeLanguage("en").then(()=>root.render(scope(<Editing/>)));
`;
    const fixture = await build({
        root: fileURLToPath(new URL("../../..", import.meta.url)),
        configFile: false,
        logLevel: "silent",
        esbuild: { jsx: "automatic" },
        plugins: [
            {
                name: "temporary-editing",
                resolveId: (v) => (v === entry ? id : undefined),
                load: async (v) =>
                    v === id
                        ? transformWithEsbuild(source, "temporary-editing.tsx", { loader: "tsx", jsx: "automatic" })
                        : undefined,
            },
        ],
        build: { write: false, rollupOptions: { input: entry, output: { format: "iife" } } },
    });
    const output = Array.isArray(fixture) ? fixture[0] : fixture;
    assert.ok("output" in output);
    const bundle = output.output.find((item) => item.type === "chunk");
    assert.ok(bundle);
    const browser = await chromium.launch(
        process.env.VERIQ_TEST_CHROMIUM ? { executablePath: process.env.VERIQ_TEST_CHROMIUM } : {},
    );
    try {
        const page = await browser.newPage();
        const errors: string[] = [];
        page.on("pageerror", (error) => errors.push(error.stack ?? error.message));
        await page.route("https://veriq.test/", (route) =>
            route.fulfill({
                contentType: "text/html",
                body: "<main></main>",
            }),
        );
        await page.goto("https://veriq.test/");
        await page.addScriptTag({ content: bundle.code });
        await page.getByRole("textbox", { name: "a", exact: true }).waitFor();
        await page.getByRole("button", { name: "Delete a" }).click();
        assert.equal(await page.getByRole("textbox", { name: "a", exact: true }).count(), 0);
        await page.getByRole("textbox", { name: "b", exact: true }).fill("edited b");
        const rows = await page.evaluate(
            () =>
                (
                    window as unknown as {
                        currentRows: { key: string; values: { text: string } }[];
                    }
                ).currentRows,
        );
        assert.deepEqual(rows, [
            { key: "b", values: { text: "edited b" } },
            { key: "c", values: { text: "c" } },
        ]);
        await page.evaluate(() => (window as unknown as { release(): void }).release());
        await page.evaluate(() => (window as unknown as { showImport(): void }).showImport());
        const rowsToImport = Array.from({ length: 61 }, (_, i) => ({
            key: `row_${i}`,
            values: { text: `value ${i}` },
        }));
        await page.getByRole("combobox", { name: "Import format" }).click();
        await page.getByRole("option", { name: "JSON", exact: true }).click();
        await page.getByRole("textbox", { name: "Import text" }).fill(JSON.stringify(rowsToImport));
        const preview = page.getByRole("table", { name: "Import preview", exact: true });
        await preview.getByRole("cell", { name: "row_0", exact: true }).waitFor();
        await preview.getByRole("columnheader", { name: "text (String)", exact: true }).waitFor();
        const section = page.locator(".vq-data-table").filter({ has: preview });
        await section.getByRole("button", { name: "3", exact: true }).click();
        await preview.getByRole("cell", { name: "row_20", exact: true }).waitFor();
        await preview.getByRole("cell", { name: "value 20", exact: true }).waitFor();
        await section.getByRole("combobox", { name: "Search row keys", exact: true }).fill("row_60");
        await preview.getByRole("cell", { name: "row_60", exact: true }).waitFor();
        const queries = await page.evaluate(
            () =>
                (
                    window as unknown as {
                        queries: { page: number; size: number; q: string }[];
                    }
                ).queries,
        );
        assert.ok(queries.some((q) => q.page === 3 && q.size === 10));
        assert.ok(queries.some((q) => q.page === 1 && q.q === "row_60"));
        await page.evaluate(() => (window as unknown as { showTree(): void }).showTree());
        await page.getByRole("combobox", { name: "Parent node", exact: true }).first().click();
        const choices = page.getByRole("listbox").getByRole("option");
        await page.getByRole("option", { name: "parent_60", exact: true }).waitFor();
        assert.equal(await choices.count(), 62);
        await page.getByRole("combobox", { name: "Parent node", exact: true }).first().fill("parent_60");
        await page.waitForFunction(() => document.querySelectorAll('[role="option"]').length === 1);
        assert.equal(await choices.count(), 1);
        await page.evaluate(() => (window as unknown as { showVersions(): void }).showVersions());
        await page.waitForFunction(
            () => (window as unknown as { versionQueries: unknown[] }).versionQueries.length === 1,
        );
        await page.getByRole("combobox", { name: "Dataset version" }).click();
        await page.getByRole("option", { name: /Archived/ }).waitFor();
        await page.keyboard.press("Escape");
        await page.getByRole("button", { name: "Exclude archived" }).click();
        await page.waitForFunction(
            () => (window as unknown as { versionQueries: unknown[] }).versionQueries.length === 2,
            undefined,
            { timeout: 5000 },
        );
        await page.getByRole("combobox", { name: "Dataset version" }).click();
        assert.equal(await page.getByRole("option", { name: /Archived/ }).count(), 0);
        const versionQueries = await page.evaluate(
            () =>
                (
                    window as unknown as {
                        versionQueries: { excludeArchived?: boolean }[];
                    }
                ).versionQueries,
        );
        assert.deepEqual(
            versionQueries.map((query) => query.excludeArchived),
            [false, true],
        );
        assert.deepEqual(errors, []);
    } finally {
        await browser.close();
    }
});
