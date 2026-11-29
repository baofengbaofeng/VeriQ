import { useState } from "react";
import { createRoot } from "react-dom/client";
import { AppLocaleProvider, setAppLanguage } from "@veriq/web/desktop";
import "@veriq/web/desktop.css";
import "../../src/renderer/style.css";
import { LocatorEditor, validLocator } from "../../src/renderer/recording/LocatorEditor";
import type { LocatorV1 } from "@veriq/contracts";

function Form() {
    const [locator, change] = useState<LocatorV1>({ by: "veriqId", value: "" });
    return (
        <AppLocaleProvider>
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
        </AppLocaleProvider>
    );
}
createRoot(document.body).render(<Form />);
