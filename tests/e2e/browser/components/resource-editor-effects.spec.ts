import { workspacePage, createWorkspace, renameWorkspace } from "../support/control-session";
import { installed, signInAdministrator } from "../support/install-console";
import { test } from "../support/editor-fixture";
/**
 * The VeriQ resource regression establishes test preconditions only through real installation, sign-in, and
 * space APIs; the editor regression separately mounts the actually exported Monaco and observes controlled
 * updates through browser input and public lifecycle state.
 */
import { chooseWorkspace, openWorkspaceMenu, workspaceOption, workspacePicker } from "../support/console-controls";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { expect } from "@playwright/test";
import { resourceCreateForm, selectResourceOption } from "../support/editor-fixture";
import { captureTextResponse } from "../support/capture-text-response";
import type { editor } from "monaco-editor/editor";

/**
 * The in-browser probe stores only the real editor, model, and root node owned by the test and exposes parent
 * re-render and unmount actions; it does not replace product components, modify model content, or enter the
 * business page's runtime path.
 */
interface EditorProbe {
    editor: editor.ICodeEditor;
    model: editor.ITextModel;
    events: { generation: number; value: string }[];
    baselineModels: number;
    models: () => number;
    rerender: () => void;
    updateValue: (next: string) => void;
    replace: () => void;
    unmount: () => void;
    remount: () => void;
}

declare global {
    /**
     * The test page stores its own probe in a separate document so browser automation can read the real model
     * and subscription state; type declarations generate no product entry and add no debugging capability or
     * state-persistence promise to the formal resource page.
     */
    interface Window {
        resourceEditor: EditorProbe;
    }
}

test("resources restore workspace focus on selection and retain unsaved values across refresh", async ({
    baseURL,
    page,
}) => {
    if (!baseURL) throw new Error("Missing Playwright base URL");
    const origin = new URL(baseURL).origin;
    await installed(page);
    const session = await signInAdministrator(page);
    const ids: string[] = [];
    for (const name of ["Alpha", "Beta"]) {
        const response = await createWorkspace(page.request, session.headers, {
            key: `aaa-resource-${randomUUID()}`,
            name: `Resource ${name}`,
        });
        ids.push(response.workspaceId);
    }
    const [alpha, beta] = ids as [string, string];
    const firstDirectoryPage = (url: URL) =>
        url.origin === origin &&
        url.pathname === "/api/v1/workspaces" &&
        url.searchParams.get("page") === "1" &&
        url.searchParams.get("size") === "100";
    const queried: string[] = [];
    page.on("request", (request) => {
        if (request.method() === "GET" && /\/workspaces\/[^/]+\/resources$/.test(new URL(request.url()).pathname))
            queried.push(request.url());
    });
    const listing = await captureTextResponse(page, "GET", firstDirectoryPage, () => page.goto("/resources/datasets"));
    expect(listing.status).toBe(200);
    const firstPage = workspacePage(JSON.parse(listing.body));
    const selector = workspacePicker(page);
    // This tab can restore an authorized selection that predates the two new workspaces.
    await expect(selector).toHaveAttribute("data-workspace-id", /.+/);
    const selected = await selector.getAttribute("data-workspace-id");
    await expect
        .poll(() => queried.some((url) => new URL(url).pathname === `/api/v1/workspaces/${selected}/resources`))
        .toBe(true);
    await openWorkspaceMenu(page);
    const seenIds = new Set<string>(firstPage.items.map((row) => row.workspaceId));
    while (!seenIds.has(alpha) || !seenIds.has(beta)) {
        const more = page.getByRole("button", { name: "Load more", exact: true });
        await expect(more).toBeVisible();
        const nextPage = page.waitForResponse(
            (response) =>
                response.request().method() === "GET" &&
                new URL(response.url()).pathname === "/api/v1/workspaces" &&
                Number(new URL(response.url()).searchParams.get("page")) > 1,
        );
        await more.click();
        const response = await nextPage;
        expect(response.status()).toBe(200);
        const items = workspacePage(await response.json()).items;
        for (const item of items) seenIds.add(item.workspaceId);
        const last = items.at(-1);
        if (!last) throw new Error("Expected a populated workspace page");
        await expect(workspaceOption(page, last.workspaceId)).toHaveCount(1);
    }
    await page.keyboard.press("Escape");
    await chooseWorkspace(page, beta);
    await expect(selector).toHaveAttribute("data-workspace-id", beta);
    await selector.focus();
    await expect(selector).toBeFocused();
    await chooseWorkspace(page, alpha);
    await expect(selector).toHaveAttribute("data-workspace-id", alpha);
    await expect.soft(selector).toBeFocused();
    await expect(page.getByText("No data")).toBeVisible();
    expect(queried.some((url) => new URL(url).pathname === `/api/v1/workspaces/${alpha}/resources`)).toBe(true);

    /**
     * When leaving the resource entry, first wait for the current directory page's real refresh; when returning
     * to the entry, defer only the response of the same set of paging conditions. Select Beta before the response
     * arrives and verify the form and selected space are retained after release.
     */
    const staged = page.waitForResponse((response) => {
        const url = new URL(response.url());
        return (
            response.request().method() === "GET" &&
            url.origin === origin &&
            url.pathname === "/api/v1/workspaces" &&
            Number(url.searchParams.get("page")) >= 1 &&
            url.searchParams.get("size") === "100"
        );
    });
    await page.getByRole("link", { name: "Workspace settings", exact: true }).click();
    const stagedResponse = await staged;
    await stagedResponse.finished();
    expect(stagedResponse.status()).toBe(200);
    const loaded = new URL(stagedResponse.url());
    expect(workspacePage(await stagedResponse.json()).page).toBe(Number(loaded.searchParams.get("page")));
    const selectedDirectoryPage = (url: URL) =>
        url.origin === loaded.origin &&
        url.pathname === loaded.pathname &&
        ["page", "size", "q"].every((name) => url.searchParams.get(name) === loaded.searchParams.get(name));
    await renameWorkspace(page.request, session.headers, beta, {
        expectedRevision: 1,
        name: "Resource Beta refreshed",
    });
    let captured!: () => void;
    let release!: () => void;
    let completed!: () => void;
    const backendCompleted = new Promise<void>((resolve) => {
        captured = resolve;
    });
    const released = new Promise<void>((resolve) => {
        release = resolve;
    });
    const finished = new Promise<void>((resolve) => {
        completed = resolve;
    });
    let held = false;
    let heldRequest: import("@playwright/test").Request | undefined;
    const barrier = async (route: import("@playwright/test").Route) => {
        if (held || route.request().method() !== "GET") return route.continue();
        held = true;
        heldRequest = route.request();
        let response: import("@playwright/test").APIResponse | undefined;
        try {
            response = await route.fetch();
            expect(response.status()).toBe(200);
            captured();
            await released;
            if (!route.request().failure()) await route.fulfill({ response });
        } finally {
            await response?.dispose();
            completed();
        }
    };
    await page.route(selectedDirectoryPage, barrier);
    try {
        await page.getByRole("link", { name: "Datasets", exact: true }).click();
        await backendCompleted;
        await chooseWorkspace(page, beta);
        await expect(page.getByText("No data")).toBeVisible();
        const start = page.getByRole("button", { name: "New dataset", exact: true });
        const form = resourceCreateForm(page);
        await start.click();
        const key = form.getByLabel("Key", { exact: true });
        const name = form.getByLabel("Name", { exact: true });
        const format = form.getByRole("combobox", { name: "Dataset format", exact: true });
        await selectResourceOption(format, "Static tree");
        // Wait for the select portal to return focus before testing focus across the held refresh.
        await expect(format).toBeFocused();
        await key.fill("unsaved_beta");
        await name.fill("Unsaved Beta resource");
        await expect(name).toBeFocused();
        const refreshed = page.waitForResponse((response) => response.request() === heldRequest);
        release();
        await finished;
        const refreshedPage = await refreshed;
        await refreshedPage.finished();
        expect(workspacePage(await refreshedPage.json()).page).toBe(Number(loaded.searchParams.get("page")));
        // The held directory can be a different page than Beta. Verify its
        // authoritative label with a scoped server search, then check the live picker.
        const exact = await page.request.get("/api/v1/workspaces", {
            params: { q: "Resource Beta refreshed", page: 1, size: 100 },
        });
        expect(exact.status()).toBe(200);
        expect(workspacePage(await exact.json()).items).toContainEqual(
            expect.objectContaining({ workspaceId: beta, name: "Resource Beta refreshed" }),
        );
        await expect(selector).toHaveValue("Resource Beta refreshed");
        await expect(selector).toHaveAttribute("data-workspace-id", beta);
        await expect(format).toContainText("Static tree");
        await expect(key).toHaveValue("UNSAVED_BETA");
        await expect(name).toHaveValue("Unsaved Beta resource");
        await expect(name).toBeFocused();
        expect(queried.some((url) => new URL(url).pathname === `/api/v1/workspaces/${beta}/resources`)).toBe(true);
        await page.keyboard.press("Escape");
        await expect(form).toHaveCount(0);
        await expect(start).toBeFocused();
        await selector.focus();
        await expect(selector).toBeFocused();
        await chooseWorkspace(page, alpha);
        await expect(selector).toHaveAttribute("data-workspace-id", alpha);
        await expect(selector).toBeFocused();
        await expect(page.getByText("No data")).toBeVisible();
        await expect(form).toHaveCount(0);
        await start.click();
        await expect(key).toHaveValue("");
        await expect(name).toHaveValue("");
        await expect(format).toContainText("Static table");
    } finally {
        release();
        if (held) await finished;
        await page.unroute(selectedDirectoryPage, barrier);
    }
});

test("actual Monaco preserves controlled edits and model lifetime", async ({ page }) => {
    await page.goto("/");
    await expect(page.getByRole("main")).toBeVisible();
    await page.goto(`/@fs${fileURLToPath(new URL("../../../../apps/web/package.json", import.meta.url))}`);
    await page.evaluate(async () => {
        const refreshPath = "/@react-refresh";
        const refresh = await import(/* @vite-ignore */ refreshPath);
        refresh.default.injectIntoGlobalHook(window);
        Object.assign(window, {
            $RefreshReg$: () => {},
            $RefreshSig$: () => (type: unknown) => type,
            __vite_plugin_react_preamble_installed__: true,
        });
        /**
         * Obtain the browser module address from Vite's actual transform result, ensuring the test root and
         * product components share the same React and Monaco instance; here only dependency addresses are
         * resolved, and source strings are not used as proof of product behavior.
         */
        const source = await (await fetch("/src/components/MonacoSourceEditor.tsx")).text();
        const reactPath = source.match(/from "([^"\n]+\/react\.js[^"\n]*)"/)?.[1];
        const monacoPath = source.match(/import \* as monaco from "([^"\n]+)"/)?.[1];
        if (!reactPath || !monacoPath) throw new Error("Missing browser editor modules");
        const load = (path: string) => import(/* @vite-ignore */ path);
        const React = (await load(reactPath)).default;
        const { createRoot } = (await load(reactPath.replace("/react.js", "/react-dom_client.js"))).default;
        const { flushSync } = (await load(reactPath.replace("/react.js", "/react-dom.js"))).default;
        // The synchronous lifetime probe loads Monaco directly. Its production lazy wrapper owns the host size.
        await load("/src/components/source-editor.css");
        const { SourceEditor } = await load("/src/components/MonacoSourceEditor.tsx");
        const monaco = (await load(monacoPath)) as typeof import("monaco-editor/editor");
        const baselineModels = monaco.editor.getModels().length;
        const events: EditorProbe["events"] = [];
        let value = "alpha";
        let generation = 1;
        let label = "Lifecycle source";
        let language = "plaintext";
        let readOnly = false;
        let turn = 0;
        let host: HTMLDivElement;
        let root: ReturnType<typeof createRoot>;
        const render = () => {
            const callbackGeneration = generation;
            flushSync(() =>
                root.render(
                    React.createElement(
                        "section",
                        { "data-turn": turn },
                        React.createElement(SourceEditor, {
                            value,
                            language,
                            readOnly,
                            label,
                            onChange: (next: string) => {
                                events.push({ generation: callbackGeneration, value: next });
                                value = next;
                                render();
                            },
                        }),
                    ),
                ),
            );
        };
        const mount = () => {
            host = document.createElement("div");
            host.dataset.testid = "component-editor-host";
            document.body.append(host);
            root = createRoot(host);
            render();
        };
        mount();
        const current = () => {
            const actual = monaco.editor.getEditors().find((item) => host.contains(item.getDomNode()));
            const model = actual?.getModel();
            if (!actual || !model) throw new Error("Missing actual owned Monaco editor");
            return { editor: actual, model };
        };
        window.resourceEditor = {
            ...current(),
            events,
            baselineModels,
            models: () => monaco.editor.getModels().length,
            rerender: () => {
                generation = 2;
                turn++;
                render();
            },
            updateValue: (next) => {
                value = next;
                render();
            },
            replace: () => {
                value = "latest controlled replacement";
                label = "Recreated source";
                language = "json";
                readOnly = true;
                render();
            },
            unmount: () => {
                const owned = current();
                flushSync(() => root.unmount());
                host.remove();
                if (!owned.model.isDisposed() || owned.editor.getModel() !== null)
                    throw new Error("Owned editor survived unmount");
            },
            remount: () => {
                generation = 3;
                value = "remounted";
                label = "Remounted source";
                language = "plaintext";
                readOnly = false;
                mount();
                Object.assign(window.resourceEditor, current());
            },
        };
    });
    // Monaco's browser platform detection uses user-agent information; cursor and undo are still triggered by
    // the corresponding platform's native keyboard shortcuts.
    const mac = await page.evaluate(() => navigator.userAgent.includes("Macintosh"));
    const bufferEnd = mac ? "Meta+ArrowDown" : "Control+End";
    const undo = mac ? "Meta+z" : "Control+z";
    const input = page.getByRole("textbox", { name: "Lifecycle source", exact: true });
    await input.focus();
    await expect(input).toBeFocused();
    await input.press(bufferEnd);
    await input.pressSequentially(" beta");
    await expect.poll(() => page.evaluate(() => window.resourceEditor.model.getValue())).toBe("alpha beta");
    /**
     * Fix the early state already formed through real keyboard input using the editor's public undo boundary,
     * avoiding assumptions about how the browser merges per-key events; later undo must return to this observed
     * content rather than manually setting the model to fabricate success.
     */
    const selection = await page.evaluate(() => {
        const probe = window.resourceEditor;
        probe.editor.pushUndoStop();
        return probe.editor.getSelection()?.toString();
    });
    for (const theme of ["dark", "light"]) {
        await page.evaluate((mode) => {
            document.documentElement.dataset.theme = mode;
        }, theme);
        const editor = page.getByTestId("component-editor-host").locator(".monaco-editor");
        await expect(editor).toHaveClass(theme === "dark" ? /\bvs-dark\b/ : /\bvs(?:\s|$)/);
        await expect(input).toBeFocused();
        expect(await page.evaluate(() => window.resourceEditor.editor.getModel() === window.resourceEditor.model)).toBe(
            true,
        );
    }
    await page.evaluate(() => window.resourceEditor.rerender());
    expect(
        await page.evaluate(() => {
            const probe = window.resourceEditor;
            return {
                sameModel: probe.editor.getModel() === probe.model,
                selection: probe.editor.getSelection()?.toString(),
                canUndo: probe.model.canUndo(),
                models: probe.models() - probe.baselineModels,
            };
        }),
    ).toEqual({ sameModel: true, selection, canUndo: true, models: 1 });
    await input.pressSequentially(" gamma");
    await expect
        .poll(() => page.evaluate(() => window.resourceEditor.events.at(-1)))
        .toEqual({
            generation: 2,
            value: "alpha beta gamma",
        });
    await input.press(undo);
    await expect.poll(() => page.evaluate(() => window.resourceEditor.model.getValue())).toBe("alpha beta");
    expect(
        await page.evaluate(() => {
            const probe = window.resourceEditor;
            const before = probe.events.length;
            probe.updateValue("incoming source");
            return {
                sameModel: probe.editor.getModel() === probe.model,
                value: probe.model.getValue(),
                edits: probe.events.length - before,
            };
        }),
    ).toEqual({ sameModel: true, value: "incoming source", edits: 0 });
    expect(
        await page.evaluate(() => {
            const probe = window.resourceEditor;
            probe.replace();
            return {
                oldDisposed: probe.model.isDisposed(),
                models: probe.models() - probe.baselineModels,
            };
        }),
    ).toEqual({ oldDisposed: true, models: 1 });
    await expect(page.getByRole("textbox", { name: "Recreated source", exact: true })).toBeVisible();
    await expect(page.locator(".vq-monaco")).toContainText("latest controlled replacement");
    const previousEvents = await page.evaluate(() => {
        const probe = window.resourceEditor;
        probe.unmount();
        if (probe.models() !== probe.baselineModels) throw new Error("Owned model survived unmount");
        return probe.events.filter((event) => event.generation !== 3).length;
    });
    await expect(page.getByRole("textbox", { name: "Recreated source", exact: true })).toHaveCount(0);
    await page.evaluate(() => window.resourceEditor.remount());
    const remounted = page.getByRole("textbox", { name: "Remounted source", exact: true });
    await page.locator(".vq-monaco .view-line").getByText("remounted", { exact: true }).click();
    await expect(remounted).toBeFocused();
    await remounted.press(bufferEnd);
    await remounted.pressSequentially(" fresh");
    await expect
        .poll(() => page.evaluate(() => window.resourceEditor.events.at(-1)))
        .toEqual({
            generation: 3,
            value: "remounted fresh",
        });
    expect(
        await page.evaluate(() => window.resourceEditor.events.filter((event) => event.generation !== 3).length),
    ).toBe(previousEvents);
    await page.evaluate(() => {
        const probe = window.resourceEditor;
        probe.unmount();
        if (!probe.model.isDisposed() || probe.editor.getModel() !== null || probe.models() !== probe.baselineModels)
            throw new Error("Remounted editor survived unmount");
    });
    await expect(page.getByRole("textbox", { name: "Remounted source", exact: true })).toHaveCount(0);
});
