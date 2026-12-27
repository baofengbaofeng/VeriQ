import { test as base } from "@playwright/test";

export { expect } from "@playwright/test";
export type { APIResponse, BrowserContext, Download, Locator, Page, Response, Route } from "@playwright/test";

const attachment = "veriq-dialog-actions";
type RecordEntry = { action: "click" | "keydown"; origins: string[] };

// Only retain locations in the development build. Do not include key values,
// form contents, user text, URLs, credentials or the absolute checkout path.
function observeDialogs() {
    if (window.top !== window || !["localhost", "127.0.0.1"].includes(location.hostname)) return;
    type Owner = { _debugSource?: { fileName: string; lineNumber: number }; return?: Owner };
    const observe = (event: Event) => {
        if (!event.isTrusted || !(event.target instanceof Element)) return;
        const dialog = event.target.closest('[role="dialog"],[role="alertdialog"],dialog[open]');
        if (!dialog || !dialog.getClientRects().length || dialog.closest('[aria-hidden="true"],[inert]')) return;
        const key = Object.keys(dialog).find((name) => name.startsWith("__reactFiber$"));
        if (!key) return;
        const origins = new Set<string>();
        let owner = Reflect.get(dialog, key) as Owner | undefined;
        while (owner) {
            const source = owner._debugSource;
            const file = source?.fileName
                ?.replaceAll("\\", "/")
                .match(/\/(apps\/(?:web|desktop)\/src|packages\/ui\/src)\/([\w./-]+\.tsx)$/);
            if (file && source) origins.add(file[1] + "/" + file[2] + ":" + source.lineNumber);
            owner = owner.return;
        }
        if (!origins.size) return;
        const send = Reflect.get(window, "__veriqRecordDialog");
        if (typeof send === "function") void send(event.type, [...origins]);
    };
    document.addEventListener("click", observe, true);
    document.addEventListener("keydown", observe, true);
}

// This optional observation is independent of the business assertions.
// A recorded key or click says nothing about the outcome of a submission.
export const test =
    process.env.VERIQ_E2E_SURFACES === "1"
        ? base.extend({
              context: async ({ context }, use, info) => {
                  const actions = new Map<string, RecordEntry>();
                  await context.exposeBinding("__veriqRecordDialog", ({ frame }, action: unknown, origins: unknown) => {
                      if (frame.parentFrame() || (action !== "click" && action !== "keydown")) return;
                      if (!Array.isArray(origins) || !origins.length || origins.length > 150) return;
                      const pattern = /^(?:apps\/(?:web|desktop)\/src|packages\/ui\/src)\/[\w/-]+\.tsx:\d+$/;
                      if (!origins.every((item) => typeof item === "string" && pattern.test(item))) return;
                      actions.set(JSON.stringify([action, origins]), { action, origins });
                  });
                  await context.addInitScript(observeDialogs);
                  await use(context);
                  if (actions.size)
                      await info.attach(attachment, {
                          body: Buffer.from(JSON.stringify([...actions.values()])),
                          contentType: "application/json",
                      });
              },
          })
        : base;
