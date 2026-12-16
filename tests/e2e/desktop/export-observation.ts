import type { _electron } from "../../../apps/desktop/tests/fixtures";

type Desktop = Awaited<ReturnType<typeof _electron.launch>>;
type DesktopPage = Awaited<ReturnType<Desktop["firstWindow"]>>;

/**
 * Export diagnostics observe only ordinary session requests and real button events of the current test workspace.
 *
 * They read no request bodies, authentication headers, download addresses, or business responses; each record
 * class has a count limit, and the caller still performs the original keyboard actions, request budget, and
 * success assertions.
 */
export async function observeExport(electron: Desktop, page: DesktopPage, endpoint: string) {
    await electron.evaluate(({ session }, endpoint) => {
        const transport = session.fromPartition("persist:veriq-host").webRequest;
        const filter = { urls: [endpoint] };
        let count = 0;
        const record = (event: string, id: number, method: string, status?: number, error?: string) => {
            if (count++ >= 16) return;
            console.error(
                "Bundle export request observation",
                JSON.stringify({
                    event,
                    at: Date.now(),
                    id,
                    method,
                    status,
                    error: error && /^net::ERR_[A-Z_]+$/.test(error) ? error : undefined,
                }),
            );
        };
        // This dedicated host partition has none of these passive event listeners in production code; do not register a
        // cancellable-request before event, replace fetch or IPC, or touch the renderer external-network denial rules.
        transport.onSendHeaders(filter, (details) => record("sent", details.id, details.method));
        transport.onResponseStarted(filter, (details) =>
            record("response", details.id, details.method, details.statusCode),
        );
        transport.onCompleted(filter, (details) => record("completed", details.id, details.method, details.statusCode));
        transport.onErrorOccurred(filter, (details) =>
            record("error", details.id, details.method, undefined, details.error),
        );
    }, endpoint);
    const logInput = (message: { text(): string }) => {
        if (message.text().startsWith("Bundle export input observation ")) console.log(message.text());
    };
    page.on("console", logInput);
    const input = await page.getByTestId("bundle-export").evaluateHandle((button) => {
        let count = 0;
        const record = (event: Event) => {
            if (count++ >= 8) return;
            const key = event instanceof KeyboardEvent ? (event.key === "Enter" ? "Enter" : "other") : undefined;
            console.info(
                "Bundle export input observation " +
                    JSON.stringify({
                        event: event.type,
                        at: Date.now(),
                        trusted: event.isTrusted,
                        key,
                        disabled: (button as HTMLButtonElement).disabled,
                        focused: document.activeElement === button,
                    }),
            );
        };
        button.addEventListener("keydown", record, { passive: true });
        button.addEventListener("click", record, { passive: true });
        return () => {
            button.removeEventListener("keydown", record);
            button.removeEventListener("click", record);
        };
    });
    // Record only verifiable boolean states and bounded counts, outputting no form values or error messages; a finally
    // snapshot after a failed check can still distinguish a busy button, a request-error notice, and an
    // unrefreshed list, and the snapshot must not be used to auto-retry write operations.
    const snapshot = async (stage: "before-focus" | "focused" | "after-enter" | "settled") => {
        const state = await page.evaluate(() => {
            const button = document.querySelector<HTMLButtonElement>('[data-testid="bundle-export"]');
            const environment = document.querySelector<HTMLSelectElement>('[data-testid="bundle-environment-version"]');
            const statuses = [...document.querySelectorAll('[role="status"]')].map((node) => node.textContent ?? "");
            return {
                disabled: button?.disabled ?? null,
                focused: !!button && document.activeElement === button,
                environmentSelected: !!environment?.value,
                selectedCases: document.querySelectorAll('[data-testid="bundle-selected-case"]').length,
                items: document.querySelectorAll('[data-testid="bundle-item"]').length,
                alert: !!document.querySelector('[role="alert"]'),
                working: statuses.some((text) => text.includes("Working")),
                exported: statuses.some((text) => text.includes("Exported")),
            };
        });
        console.log("Bundle export DOM observation", JSON.stringify({ stage, at: Date.now(), ...state }));
    };
    return {
        snapshot,
        /**
         * The current test exclusively owns these four otherwise-unused host event slots.
         *
         * On completion, revoke only the slots registered this time and the exact DOM/console callbacks; if
         * production later adds similar listeners, diagnostics must move first and must not overwrite existing
         * listeners to obtain evidence.
         */
        async dispose() {
            page.off("console", logInput);
            const results = await Promise.allSettled([
                input.evaluate((remove) => remove()).finally(() => input.dispose()),
                electron.evaluate(({ session }) => {
                    const transport = session.fromPartition("persist:veriq-host").webRequest;
                    transport.onSendHeaders(null);
                    transport.onResponseStarted(null);
                    transport.onCompleted(null);
                    transport.onErrorOccurred(null);
                }),
            ]);
            if (results.some((result) => result.status === "rejected"))
                throw new Error("EXPORT_OBSERVATION_CLEANUP_FAILED");
        },
    };
}
