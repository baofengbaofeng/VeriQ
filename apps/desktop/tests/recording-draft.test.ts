import assert from "node:assert/strict";
import { test } from "node:test";
import { validateCaseSchema, type ElementCatalogV1 } from "@veriq/contracts";
import {
    applyRecordingEvent,
    buildCaseDraft,
    confirmTarget,
    copyRecordingDraft,
    editRecordingStep,
    migrateRecordingDrafts,
    readRecordingDraft,
    newRecordingDraft,
    recordingResourceKey,
    sameLocator,
} from "../src/renderer/features/recording/draft-model";

const firstVersion = "6091645d-c261-4042-bad0-2229628e9078";
const secondVersion = "7297ef3b-b010-442c-8aab-6aef90f50e16";
const locator = { by: "veriqId", value: "submit" } as const;
const document: ElementCatalogV1 = {
    schemaVersion: "1.0",
    elements: [{ key: "submitButton", locator: { by: "role", role: "button", name: "Submit", exact: true } }],
};

test("an ambiguous recorded locator remains editable and a catalog revision requires reconfirmation", () => {
    const draft = {
        ...newRecordingDraft(),
        title: "Submit",
        roleKey: "operator",
        catalogVersionId: firstVersion,
    };
    const captured = applyRecordingEvent(draft, {
        sessionId: "session",
        navigation: 1,
        id: "click_1",
        type: "click",
        candidates: [{ locator, matches: 2 }],
    });
    assert.equal(captured.steps.length, 1);
    assert.equal(
        buildCaseDraft(captured, { versionId: firstVersion, document }, validateCaseSchema).content,
        undefined,
    );
    assert.equal(
        buildCaseDraft(captured, { versionId: firstVersion, document }, validateCaseSchema).diagnostics[0]?.code,
        "AMBIGUOUS_LOCATOR",
    );
    const confirmed = confirmTarget(captured, "step_click_1", firstVersion, "submitButton");
    assert.equal(
        buildCaseDraft(confirmed, { versionId: firstVersion, document }, validateCaseSchema).content?.document.steps[0]
            ?.action,
        "click",
    );
    const switched = { ...confirmed, catalogVersionId: secondVersion };
    assert.equal(
        buildCaseDraft(switched, { versionId: secondVersion, document }, validateCaseSchema).diagnostics[0]?.code,
        "CATALOG_CHANGED",
    );
    const restored = confirmTarget(switched, "step_click_1", secondVersion, "submitButton");
    assert.equal(
        buildCaseDraft(restored, { versionId: secondVersion, document }, validateCaseSchema).content?.document
            .catalogVersionId,
        secondVersion,
    );
});

test("navigation after a recorded click does not add a duplicate execution action", () => {
    const draft = newRecordingDraft();
    const click = {
        sessionId: "session",
        navigation: 1,
        id: "click_1",
        type: "click",
        candidates: [{ locator, matches: 1 }],
    } as const;
    const recorded = applyRecordingEvent(draft, { ...click, candidates: [...click.candidates] });
    const next = applyRecordingEvent(recorded, {
        sessionId: "session",
        navigation: 2,
        id: "nav_2",
        type: "navigation",
        path: "/done",
    });
    assert.equal(next, recorded);
    assert.equal(next.steps.length, 1);
});

test("the ordered preparation and cleanup phases export using the existing Step schema", () => {
    const makeStep = (id: string) => ({ step: { id, action: "goto", path: "/" } }) as const;
    const draft = {
        ...newRecordingDraft(),
        title: "Trial case",
        roleKey: "operator",
        catalogVersionId: firstVersion,
        prepare: [makeStep("prepare")],
        steps: [makeStep("action"), { ...makeStep("disabled"), disabled: true }],
        SUCCESS: [makeStep("success")],
        FAILURE: [makeStep("failure")],
        CANCELLED: [makeStep("cancel")],
    };
    const result = buildCaseDraft(draft, { versionId: firstVersion, document }, validateCaseSchema);
    assert.deepEqual(result.diagnostics, []);
    assert.deepEqual(
        result.content?.document.steps.map(({ id }) => id),
        ["action"],
    );
    assert.deepEqual(
        result.content?.document.lifecycle?.prepare?.map(({ id }) => id),
        ["prepare"],
    );
    assert.deepEqual(
        result.content?.document.lifecycle?.cleanup?.map(({ on, steps }) => [on, steps[0]?.id]),
        [
            ["SUCCESS", "success"],
            ["FAILURE", "failure"],
            ["CANCELLED", "cancel"],
        ],
    );
});

test("a standalone toolbar navigation becomes one goto action", () => {
    const draft = newRecordingDraft();
    const event = {
        sessionId: "session",
        navigation: 2,
        id: "nav_2",
        type: "navigation",
        path: "/settings",
        cause: "explicit",
    } as const;
    const recorded = applyRecordingEvent(draft, event);
    assert.deepEqual(
        recorded.steps.map(({ step }) => step),
        [{ id: "step_nav_2", action: "goto", path: "/settings" }],
    );
    assert.equal(applyRecordingEvent(recorded, event), recorded);
});

test("local draft recovery is isolated by origin, account and workspace", async () => {
    const backing = new Map<string, string>();
    const storage: Storage = {
        get length() {
            return backing.size;
        },
        key: (index) => [...backing.keys()][index] ?? null,
        getItem: (key) => backing.get(key) ?? null,
        setItem: (key, value) => {
            backing.set(key, value);
        },
        removeItem: (key) => {
            backing.delete(key);
        },
        clear: () => backing.clear(),
    };
    const draft = { ...newRecordingDraft(), title: "Original", existing: { resourceId: "cloud", revision: 2 } };
    const scope = JSON.stringify(["https://platform.example", "account", "space"]);
    storage.setItem(`veriq:recording:1:${scope}:${draft.id}`, JSON.stringify(draft));
    async function migrated(scope: string) {
        const rows: { id: string }[] = [];
        await migrateRecordingDrafts(
            storage,
            scope,
            async (command) => {
                if (command.action === "migration") return { version: 0, unreadable: 0 };
                if (command.action === "legacyHandled") return false;
                if (command.action === "import") rows.push({ id: command.draft.id });
                if (command.action === "complete") return { version: 1, unreadable: 0 };
            },
            new AbortController().signal,
        );
        return rows;
    }
    for (const mismatch of [
        ["https://second.example", "account", "space"],
        ["https://platform.example", "another", "space"],
        ["https://platform.example", "account", "elsewhere"],
    ])
        assert.deepEqual(await migrated(JSON.stringify(mismatch)), []);
    const copy = copyRecordingDraft(draft);
    storage.setItem(`veriq:recording:1:${scope}:${copy.id}`, JSON.stringify(copy));
    assert.notEqual(copy.id, draft.id);
    assert.equal(copy.existing, undefined);
    assert.deepEqual(
        (await migrated(scope)).map(({ id }) => [id, readRecordingDraft(storage, scope, id)?.existing?.revision]),
        [
            [draft.id, 2],
            [copy.id, undefined],
        ],
    );
});

test("an initial approved page is replayed before a click and added only once", () => {
    const draft = newRecordingDraft();
    const initial = {
        sessionId: "session",
        navigation: 0,
        id: "initial",
        type: "navigation",
        path: "/",
        cause: "initial",
    } as const;
    const ready = applyRecordingEvent(draft, initial);
    assert.equal(applyRecordingEvent(ready, { ...initial, id: "repeated" }), ready);
    const clicked = applyRecordingEvent(ready, {
        sessionId: "session",
        navigation: 0,
        id: "click",
        type: "click",
        candidates: [{ locator, matches: 1 }],
    });
    assert.deepEqual(
        clicked.steps.map(({ step }) => step.action),
        ["goto", "click"],
    );
});

test("recording keeps the query, fragment and committed field value in action order", () => {
    const event = { sessionId: "session", navigation: 1 };
    const path = "/search?q=杭州#tomorrow";
    const start = applyRecordingEvent(newRecordingDraft(), {
        ...event,
        type: "navigation",
        cause: "explicit",
        id: "open",
        path,
    });
    const edit = applyRecordingEvent(start, {
        ...event,
        type: "fill",
        id: "edit",
        candidates: [],
        value: "杭州明天的天气",
    });
    assert.deepEqual(
        edit.steps.map(({ step }) => step),
        [
            { id: "step_open", action: "goto", path },
            { id: "step_edit", action: "fill", value: "杭州明天的天气", target: "" },
        ],
    );
});

test("an omitted fill stays incomplete through persistence and accepts an explicit empty or business value", () => {
    const draft = { ...newRecordingDraft(), title: "Record", roleKey: "operator", catalogVersionId: firstVersion };
    const catalog = { versionId: firstVersion, document };
    const recorded = applyRecordingEvent(draft, {
        sessionId: "session",
        navigation: 1,
        id: "edit",
        type: "fill-pending",
        candidates: [{ locator: document.elements[0].locator, matches: 1 }],
    });
    const write = (draft: typeof recorded) => buildCaseDraft(draft, catalog, validateCaseSchema);
    const item = recorded.steps[0];
    assert.ok(item);
    assert.deepEqual(item.step, { id: "step_edit", action: "fill", target: "" });
    const restored = JSON.parse(JSON.stringify(recorded));
    assert.deepEqual(write(restored), { diagnostics: [{ code: "MISSING_FILL_VALUE", stepId: "step_edit" }] });
    for (const value of ["", "business query"]) {
        assert.equal(item.step.action, "fill");
        const completed = { ...recorded, steps: [{ ...item, step: { ...item.step, value } }] };
        assert.deepEqual(write(completed).content?.document.steps, [
            { id: "step_edit", target: "submitButton", action: "fill", value },
        ]);
    }
});

test("choosing a fill annotation supplies the selected locator and leaves the business value pending", () => {
    const event = {
        sessionId: "session",
        navigation: 1,
        id: "annotation",
        type: "annotation-action" as const,
        targetId: "picked",
        candidates: [{ locator, matches: 1 }],
    };
    const draft = newRecordingDraft();
    const selected = applyRecordingEvent(draft, { ...event, action: "fill" });
    assert.deepEqual(selected.steps[0], {
        step: { id: "step_annotation", action: "fill", target: "" },
        recording: { catalogVersionId: draft.catalogVersionId, candidates: event.candidates },
    });
    assert.equal(applyRecordingEvent(draft, { ...event, action: "click" }).steps[0]?.step.action, "click");
});

test("changing back to fill cannot confirm an editor-generated empty value", () => {
    const click = { id: "edit", action: "click", target: "" } as const;
    const fill = { ...click, action: "fill", value: "" } as const;
    assert.deepEqual(editRecordingStep(click, fill), { id: "edit", action: "fill", target: "" });
    assert.deepEqual(editRecordingStep(fill, fill), fill);
});

test("all seven locator types retain distinct identity and text exact defaults to true", () => {
    for (const by of ["css", "xpath", "text", "label", "placeholder"] as const) {
        assert.equal(sameLocator({ by, value: "City" }, { by, value: "City" }), true);
        assert.equal(sameLocator({ by, value: "City" }, { by, value: "Other" }), false);
        assert.equal(sameLocator({ by, value: "City" }, { by: "role", role: "button" }), false);
    }
    for (const by of ["text", "label", "placeholder"] as const) {
        assert.equal(sameLocator({ by, value: "City" }, { by, value: "City", exact: true }), true);
        assert.equal(sameLocator({ by, value: "City" }, { by, value: "City", exact: false }), false);
    }
    assert.equal(sameLocator({ by: "role", role: "button" }, { by: "role", role: "button", exact: false }), true);
    assert.equal(sameLocator({ by: "role", role: "button" }, { by: "role", role: "button", exact: true }), true);
    assert.equal(
        sameLocator(
            { by: "role", role: "button", name: "Save" },
            { by: "role", role: "button", name: "Save", exact: true },
        ),
        false,
    );
    assert.equal(sameLocator({ by: "text", value: "City" }, { by: "label", value: "City" }), false);
});

test("document-wide candidates cannot automatically bind scoped or record-key catalog entries", () => {
    const draft = applyRecordingEvent(
        { ...newRecordingDraft(), catalogVersionId: firstVersion },
        {
            type: "click",
            id: "contextual",
            sessionId: "session",
            navigation: 1,
            candidates: [{ locator, matches: 1 }],
        },
    );
    for (const context of [{ scope: "parent" }, { recordKey: "{{vars.row}}" }]) {
        const catalog: ElementCatalogV1 = {
            schemaVersion: "1.0",
            elements: [
                { key: "parent", locator: { by: "veriqId", value: "parent" } },
                { key: "submit", locator, ...context },
            ],
        };
        const result = buildCaseDraft(draft, { versionId: firstVersion, document: catalog }, () => []);
        assert.equal(result.content, undefined);
        assert.ok(result.diagnostics.some(({ code }) => code === "SELECT_ELEMENT_KEY"));
        const explicit = confirmTarget(draft, "step_contextual", firstVersion, "submit");
        assert.equal(
            buildCaseDraft(explicit, { versionId: firstVersion, document: catalog }, () => []).content?.document
                .steps[0]?.action,
            "click",
        );
        const ambiguous = applyRecordingEvent(
            { ...newRecordingDraft(), catalogVersionId: firstVersion },
            {
                type: "click",
                id: "ambiguous-contextual",
                sessionId: "session",
                navigation: 1,
                candidates: [{ locator, matches: 2 }],
            },
        );
        const confirmed = confirmTarget(ambiguous, "step_ambiguous-contextual", firstVersion, "submit");
        assert.equal(
            buildCaseDraft(confirmed, { versionId: firstVersion, document: catalog }, () => []).content?.document
                .steps[0]?.action,
            "click",
        );
    }
});

test("new recording keys include uppercase hex and match the case document", () => {
    for (const kind of ["CASE", "CATALOG", "CAPTURE", "SUITE"] as const)
        assert.equal(recordingResourceKey(kind, firstVersion), kind + "_6091645DC2614042BAD02229628E9078");
    const draft = {
        ...newRecordingDraft(),
        id: firstVersion,
        title: "Trial",
        roleKey: "operator",
        catalogVersionId: firstVersion,
        steps: [{ step: { id: "one", action: "goto" as const, path: "/" } }],
    };
    const result = buildCaseDraft(draft, { versionId: firstVersion, document }, validateCaseSchema);
    assert.equal(result.content?.document.caseKey, recordingResourceKey("CASE", draft.id));
    assert.ok(result.content);
    const originalKey = "case_" + draft.id.replaceAll("-", "");
    const pending = {
        ...draft,
        pendingCaseCreate: { name: "Original", document: { ...result.content.document, caseKey: originalKey } },
    };
    const render = (value: typeof draft) =>
        buildCaseDraft(value, { versionId: firstVersion, document }, validateCaseSchema).content?.document.caseKey;
    assert.equal(render(pending), originalKey);
    const copy = copyRecordingDraft(pending);
    assert.notEqual(copy.id, pending.id);
    assert.equal(copy.pendingCaseCreate, undefined);
    assert.equal(pending.pendingCaseCreate.document.caseKey, originalKey);
    assert.equal(
        buildCaseDraft(copy, { versionId: firstVersion, document }, validateCaseSchema).content?.document.caseKey,
        recordingResourceKey("CASE", copy.id),
    );
});
