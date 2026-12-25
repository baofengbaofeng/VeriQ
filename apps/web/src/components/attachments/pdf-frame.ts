import * as pdfjs from "pdfjs-dist/legacy/build/pdf.mjs";
declare const PDF_WORKER: string;
const url = URL.createObjectURL(new Blob([PDF_WORKER], { type: "text/javascript" }));
pdfjs.GlobalWorkerOptions.workerPort = new Worker(url);

// The Office link layer expects the rectangle helper removed in PDF.js 6.
// Keep PDF.js's own viewport transform for both corners, including rotated pages.
function adaptPages(doc: pdfjs.PDFDocumentProxy) {
    const getPage = doc.getPage.bind(doc);
    const adapted = new WeakSet<pdfjs.PDFPageProxy>();
    doc.getPage = async (number) => {
        const page = await getPage(number);
        if (adapted.has(page)) return page;
        adapted.add(page);
        const getViewport = page.getViewport.bind(page);
        page.getViewport = (params) => {
            const viewport = getViewport(params);
            return Object.assign(viewport, {
                convertToViewportRectangle([x1, y1, x2, y2]: [number, number, number, number]) {
                    return [...viewport.convertToViewportPoint(x1, y1), ...viewport.convertToViewportPoint(x2, y2)];
                },
            });
        };
        return page;
    };
    return doc;
}

function getDocument(options: Parameters<typeof pdfjs.getDocument>[0]) {
    const task = pdfjs.getDocument({
        ...options,
        useWasm: false,
        enableXfa: false,
        maxImageSize: 16_000_000,
    });
    // Leave password handling and cancellation on the original task.
    return Object.defineProperty(task, "promise", { value: task.promise.then(adaptPages) });
}

Object.assign(window, { previewPdf: { ...pdfjs, getDocument } });
