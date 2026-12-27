import { mount } from "@p10node/office-engine/embed";
import { zhCn } from "@p10node/office-engine/locales/zh-cn";

declare const OFFICE_WORKER: string;
const workerUrl = URL.createObjectURL(new Blob([OFFICE_WORKER], { type: "text/javascript" }));
// The channel carries only display state and read-only commands. No endpoint or session is passed to the viewer.
window.open = () => null;
for (const type of ["click", "auxclick", "submit", "drop", "dragover"]) {
    window.addEventListener(
        type,
        (e) => {
            if (type !== "click" || e.composedPath().some((node) => node instanceof Element && node.closest("a"))) {
                e.preventDefault();
                e.stopImmediatePropagation();
            }
        },
        true,
    );
}
function openDocument(event: MessageEvent) {
    if (
        event.source !== parent ||
        event.data?.kind !== "veriq-open-document" ||
        !event.ports[0] ||
        !(event.data.file instanceof File)
    )
        return;
    window.removeEventListener("message", openDocument);
    const port = event.ports[0];
    const { file, zh, dark } = event.data;
    const failed = () => port.postMessage("error");
    window.addEventListener("keydown", (e) => {
        if (e.key !== "Escape" || e.repeat) return;
        // The presenter handles its own Escape. Its node may already be detached when the event reaches window.
        const presenting = e.composedPath().some((node) => node instanceof Element && node.matches(".de-present"));
        port.postMessage(presenting ? "presentation-ended" : "close");
    });
    try {
        const root = document.getElementById("viewer");
        if (!root) return failed();
        const { controller } = mount(root, {
            worker: () => new Worker(workerUrl, { name: "veriq-office" }),
            src: file,
            name: file.name,
            style: { height: "100%" },
            locale: zh ? "zh-CN" : "en-US",
            strings: zh ? zhCn : undefined,
            theme: dark ? "dark" : "light",
            editable: false,
            allowEdit: false,
            fileMenu: false,
            allowDownload: false,
            allowOpen: false,
            allowSave: false,
            toolbar: false,
            thumbnails: true,
            pdfjs: (window as Window & { previewPdf?: { getDocument: unknown } }).previewPdf,
            // The engine can finish parsing before the first page or sheet is painted.
            onLoad: () => {
                const selector = /\.docx$/i.test(file.name)
                    ? ".de-page-inner.de-doc"
                    : /\.xlsx$/i.test(file.name)
                      ? ".de-xlsx .de-grid-view"
                      : null;
                function painted() {
                    const content = selector ? root?.querySelector(selector) : root;
                    const hasBody =
                        selector === null ||
                        !!content?.textContent?.trim() ||
                        !!content?.querySelector("img,canvas,svg");
                    if (hasBody && content?.getClientRects().length && content.clientHeight > 0) {
                        port.postMessage("ready");
                    } else requestAnimationFrame(painted);
                }
                requestAnimationFrame(painted);
            },
            onError: failed,
        });
        let previous = "";
        function publish() {
            const { status, zoom, kind } = controller.snapshot();
            const view = { kind: "view", status, scale: zoom?.effective, slides: kind === "pptx" };
            const key = JSON.stringify(view);
            if (key === previous) return;
            previous = key;
            port.postMessage(view);
        }
        controller.subscribe(publish);
        publish();
        port.onmessage = ({ data }) => {
            if (data === "zoomIn") controller.zoomIn();
            if (data === "zoomOut") controller.zoomOut();
            if (data === "fit") controller.setZoom("fit");
            if (data === "present" && controller.snapshot().kind === "pptx") controller.present();
        };
    } catch {
        failed();
    }
}
window.addEventListener("message", openDocument);
