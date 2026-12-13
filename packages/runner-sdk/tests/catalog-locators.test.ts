import { requirePresent } from "@veriq/contracts/required";
import { afterAll, beforeAll, expect, expectTypeOf, it } from "vitest";
import type { ariaRoles, ElementCatalogV1, LocatorV1 } from "@veriq/contracts";
import type { Page } from "@playwright/test";
import { createStepContext } from "../src/index.js";
import { locator } from "../src/context.js";
import { fixture } from "./helpers.js";
let f: Awaited<ReturnType<typeof fixture>>;
beforeAll(async () => {
    f = await fixture();
    await f.page.setContent(`<section id="first" veriq-id="first"><label for="name">Name</label>
        <input id="name" placeholder="Enter name"><button data-record-key="one">Save</button>
        <button>Save all</button></section><section id="second"><button>Save</button></section>`);
});
afterAll(async () => {
    await f?.close();
});
function context(value: unknown, scope = "first") {
    return createStepContext({
        ...f.options,
        vars: { caption: "Save" },
        catalog: {
            schemaVersion: "1.0",
            elements: [
                { key: "first", locator: { by: "veriqId", value: "first" } },
                { key: "target", locator: value as LocatorV1, ...(scope ? { scope } : {}) },
            ],
        },
    });
}
it.each([
    [{ by: "css", value: "#name" }, "name"],
    [{ by: "label", value: "Name" }, "name"],
    [{ by: "placeholder", value: "Enter name" }, "name"],
])("locates %j inside a scope", async (value, expected) => {
    await f.page.locator("#first").evaluate((element) => element.setAttribute("veriq-id", "first"));
    const ctx = context(value);
    try {
        expect(await locator("target", ctx).getAttribute("id")).toBe(expected);
    } finally {
        ctx.dispose();
    }
});
it.each(["text", "xpath"])("locates %s exactly inside a scope", async (by) => {
    const ctx = context({ by, value: by === "text" ? "{{vars.caption}}" : ".//button[text()='Save']" });
    try {
        expect(await locator("target", ctx).count()).toBe(1);
    } finally {
        ctx.dispose();
    }
});
it("supports nonexact text and record filtering without matching outside the scope", async () => {
    const ctx = context({ by: "text", value: "Save", exact: false });
    requirePresent(ctx.catalog.elements[1]).recordKey = "one";
    try {
        expect(await locator("target", ctx).count()).toBe(1);
    } finally {
        ctx.dispose();
    }
});
it("does not allow XPath to escape its scope through ancestor and sibling axes", async () => {
    const ctx = context({ by: "xpath", value: "../section[@id='second']/button" });
    try {
        expect(await locator("target", ctx).count()).toBe(0);
    } finally {
        ctx.dispose();
    }
});
it.each([
    { by: "css", value: "button >> xpath=//*" },
    { by: "xpath", value: "//button >> css=*" },
    { by: "unknown", value: "button" },
])("rejects engine switching and unknown types %j", (value) => {
    const ctx = context(value);
    try {
        expect(() => locator("target", ctx)).toThrow("INVALID_LOCATOR");
    } finally {
        ctx.dispose();
    }
});

it("keeps the shared role enumeration aligned with the pinned browser toolchain", () => {
    expectTypeOf<(typeof ariaRoles)[number]>().toEqualTypeOf<Parameters<Page["getByRole"]>[0]>();
});
it("preserves selector syntax characters inside quoted literal attribute values", async () => {
    await f.page.locator("#name").evaluate((element) => element.setAttribute("data-caption", "a >> b"));
    const ctx = context({ by: "css", value: '[data-caption="a >> b"]' });
    try {
        expect(await locator("target", ctx).getAttribute("id")).toBe("name");
    } finally {
        ctx.dispose();
    }
});

it.each([
    { by: "css", value: "button[" },
    { by: "xpath", value: "//button[" },
])("fails malformed browser selector %j without changing locator strategy", async (value) => {
    const ctx = context(value);
    try {
        await expect(locator("target", ctx).count()).rejects.toThrow();
    } finally {
        ctx.dispose();
    }
});
it("resolves a scope declared after its child without depending on definition order", async () => {
    const ctx = context({ by: "text", value: "Save" });
    ctx.catalog.elements.reverse();
    try {
        expect(await locator("target", ctx).count()).toBe(1);
    } finally {
        ctx.dispose();
    }
});

it("keeps deep catalog scopes bounded and resolves the innermost target", async () => {
    const elements: ElementCatalogV1["elements"] = [{ key: "scope-0", locator: { by: "veriqId", value: "scope-0" } }];
    let content = '<button veriq-id="deep-target">Deep target</button>';
    for (let depth = 11; depth >= 0; depth--) {
        content = `<section veriq-id="scope-${depth}">${content}</section>`;
    }
    for (let depth = 1; depth < 12; depth++) {
        elements.push({
            key: `scope-${depth}`,
            locator: { by: "veriqId" as const, value: `scope-${depth}` },
            ...(depth ? { scope: `scope-${depth - 1}` } : {}),
        });
    }
    elements.push({ key: "target", locator: { by: "veriqId" as const, value: "deep-target" }, scope: "scope-11" });
    await f.page.setContent(content);
    const ctx = createStepContext({ ...f.options, catalog: { schemaVersion: "1.0", elements } });
    try {
        const target = locator("target", ctx);
        expect(target.toString().length).toBeLessThan(32768);
        expect(await target.count()).toBe(1);
    } finally {
        ctx.dispose();
    }
});

it.each([
    [{ by: "veriqId", value: "save" }, "save"],
    [{ by: "role", role: "button", name: "{{vars.caption}}", exact: true }, "save"],
    [{ by: "css", value: "#save" }, "save"],
    [{ by: "text", value: "{{vars.caption}}" }, "save"],
    [{ by: "label", value: "Name" }, "name"],
    [{ by: "placeholder", value: "Enter name" }, "name"],
    [{ by: "xpath", value: ".//*[@id='save']" }, "save"],
])("resolves scoped %j with an independent record binding", async (value, expected) => {
    await f.page.setContent(`<section veriq-id="first">
        <div role="button" aria-label="Save" id="save" veriq-id="save" data-record-key="one">Save</div>
        <label for="name">Name</label><input id="name" placeholder="Enter name" data-record-key="one">
        <label for="outside">External</label>
        </section><div role="button">Save</div><input id="outside">`);
    const ctx = context(value);
    ctx.vars.record = "one";
    requirePresent(ctx.catalog.elements[1]).recordKey = "{{vars.record}}";
    try {
        expect(await locator("target", ctx).getAttribute("id")).toBe(expected);
    } finally {
        ctx.dispose();
    }
});
it("rejects a scope-local label associated with a control outside the parent", async () => {
    await f.page.setContent(`<section veriq-id="first"><label for="external-input">External</label></section>
        <input id="external-input">`);
    expect(await f.page.getByLabel("External", { exact: true }).count()).toBe(1);
    const ctx = context({ by: "label", value: "External" });
    try {
        expect(await locator("target", ctx).count()).toBe(0);
    } finally {
        ctx.dispose();
    }
});
