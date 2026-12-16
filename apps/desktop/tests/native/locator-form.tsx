import { useState } from "react";
import { createRoot } from "react-dom/client";
import {
    AppLocaleProvider,
    setAppLanguage,
    TemporaryTableScope,
    type TemporaryTableTransport,
} from "@veriq/web/desktop";
import "@veriq/web/desktop.css";
import "../../src/renderer/style.css";
import { LocatorEditor, validLocator } from "../../src/renderer/features/recording/LocatorEditor";
import type { LocatorV1 } from "@veriq/contracts";

const call = <T,>(command: unknown): Promise<T> => Reflect.get(window, "locatorFixtureTable")(command);
const tables: TemporaryTableTransport = {
    create: (kind, rows) => call({ action: "create", kind, rows: typeof rows === "string" ? JSON.parse(rows) : rows }),
    replace: (id, revision, rows) =>
        call({ action: "replace", id, revision, rows: typeof rows === "string" ? JSON.parse(rows) : rows }),
    query: (id, revision, page, size, q) => call({ action: "query", id, revision, query: { page, size, q } }),
    close: (id) => call({ action: "close", id }),
    preflight: (dataset, columns) => call({ action: "preflight", data: { dataset, columns } }),
};

function Form() {
    const [locator, change] = useState<LocatorV1>({ by: "veriqId", value: "" });
    return (
        <AppLocaleProvider>
            <TemporaryTableScope workspaceId="locator-fixture" transport={tables}>
                <main style={{ width: 400, padding: 20 }}>
                    <button type="button" onClick={() => setAppLanguage("zh")}>
                        中文
                    </button>
                    <button type="button" onClick={() => setAppLanguage("en")}>
                        English
                    </button>
                    <button type="button" onClick={() => change({ by: "role", role: "retired" as "button" })}>
                        Restore invalid role
                    </button>
                    <LocatorEditor locator={locator} change={change} />
                    <button type="button" disabled={!validLocator(locator)}>
                        Add locator
                    </button>
                    <output>{JSON.stringify(locator)}</output>
                </main>
            </TemporaryTableScope>
        </AppLocaleProvider>
    );
}
createRoot(document.body).render(<Form />);
