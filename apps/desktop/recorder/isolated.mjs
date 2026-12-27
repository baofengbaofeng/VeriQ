import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { existsSync } from "node:fs";

async function bundles() {
    const observer = new URL("./observer.js", import.meta.url);
    if (existsSync(observer)) {
        const { RecordingSession } = await import("./policy.mjs");
        return { RecordingSession, source: await readFile(observer, "utf8") };
    }
    // The source checkout has the builder. Installed products contain only the two compiled files.
    const { recorderBundles } = await import("../scripts/recorder.mjs");
    const result = await recorderBundles();
    const { RecordingSession } = await import(
        `data:text/javascript;base64,${Buffer.from(result.policy).toString("base64")}`
    );
    return { RecordingSession, source: result.observer };
}
let compiled;
export async function isolate(page, origin, observe, publish, record) {
    compiled ??= bundles();
    const { RecordingSession, source } = await compiled;
    const lifecycle = new RecordingSession(1);
    lifecycle.setMode("annotate");
    const channel = await page.context().newCDPSession(page);
    const name = `veriq-${randomUUID()}`;
    let frame,
        capture,
        expiry,
        mode = "annotate";
    function discard() {
        clearTimeout(expiry);
        capture = undefined;
    }
    const clear = () => {
        discard();
        lifecycle.beginNavigation();
        frame = undefined;
    };
    const sender = () => ({ contentsId: 1, frame });
    function accept(event) {
        if (!event) return;
        if (event.type === "annotation-target") discard();
        if (event.table || event.options) {
            const { table, options, ...header } = event;
            discard();
            expiry = setTimeout(discard, 1800000).unref();
            capture = { id: event.id, at: performance.now(), data: table ? { table } : { options } };
            publish({
                ...header,
                preview: table ? { columns: table.columns, count: table.rows.length } : { count: options.length },
            });
        } else publish(event);
    }
    await channel.send("Page.enable");
    await channel.send("Runtime.enable");
    await channel.send("Runtime.addBinding", { name: "sendRecording", executionContextName: name });
    channel.on("Runtime.bindingCalled", ({ executionContextId, name: binding, payload }) => {
        if (binding !== "sendRecording" || executionContextId !== frame?.id || payload.length > 131072) return;
        const message = JSON.parse(payload);
        if (message.structural) {
            if (mode === "record" && message.generation === lifecycle.arm?.generation)
                record(message.kind, message.selector);
        } else accept(lifecycle.acceptEvent(sender(), message));
    });
    channel.on("Runtime.executionContextDestroyed", ({ executionContextId }) => {
        if (frame?.id === executionContextId) clear();
    });
    channel.on("Runtime.executionContextsCleared", clear);
    // History changes retain the execution context. Retire the old target
    // immediately and re-arm the same observer at the new navigation number.
    channel.on("Page.navigatedWithinDocument", ({ frameId }) => {
        if (frame?.frameId !== frameId) return;
        const previous = frame;
        clear();
        frame = { ...previous };
        lifecycle.finishNavigation(frame);
        void arm().catch(clear);
    });
    page.on("close", clear);
    const run = async (expression) => {
        const current = frame;
        if (!current || new URL(page.url()).origin !== origin) throw Error("RECORDING_SESSION_DENIED");
        const reply = await channel.send("Runtime.evaluate", {
            contextId: current.id,
            expression,
            returnByValue: true,
        });
        if (reply.exceptionDetails || current !== frame) throw Error("RECORDING_SESSION_DENIED");
        return reply.result.value;
    };
    async function arm() {
        const params = lifecycle.arm;
        if (params) await run(`globalThis.veriqObserver.arm(${JSON.stringify(params)})`);
    }
    return {
        async attach() {
            clear();
            const { frameTree } = await channel.send("Page.getFrameTree");
            const { executionContextId: id } = await channel.send("Page.createIsolatedWorld", {
                frameId: frameTree.frame.id,
                worldName: name,
            });
            frame = { id, frameId: frameTree.frame.id };
            lifecycle.finishNavigation(frame);
            await run(`(()=>{
                if(globalThis.veriqObserver) return;
                ${source}
                let state, response;
                const observer = recording.observeRecording(event=>{
                    if(event.type==="annotation-target") sendRecording(JSON.stringify(event));
                    else response=event;
                });
                (${observe.toString()})( (kind,selector)=>{
                    if(state?.mode==="record") sendRecording(JSON.stringify({
                        structural:true,kind,selector,generation:state.generation
                    }));
                });
                globalThis.veriqObserver={
                    arm(value){state=value;observer.arm(value.mode==="annotate"?value:undefined);},
                    read(value){response=undefined;observer.capture(value);return response;}
                };
            })()`);
            await arm();
        },
        async mode(next) {
            lifecycle.setMode(next);
            mode = next;
            discard();
            await arm();
        },
        async choose(target, action) {
            const choice = lifecycle.chooseAnnotation(target, action);
            if (!choice) return { denied: true };
            discard();
            if (choice.type === "annotation-action") accept(choice);
            else {
                const result = await run(`globalThis.veriqObserver.read(${JSON.stringify(choice)})`);
                const event = lifecycle.acceptEvent(sender(), result);
                if (!event) return { denied: true };
                accept(event);
            }
            return {};
        },
        get(id, query) {
            if (!frame || !capture || capture.id !== id || performance.now() - capture.at >= 1800000)
                return { denied: true };
            if (query === undefined) return capture.data;
            if (!query || typeof query !== "object" || Array.isArray(query)) return { denied: true };
            const { page = 1, size = 25, q = "", sort } = query;
            if (
                !Number.isSafeInteger(page) ||
                page < 1 ||
                !Number.isInteger(size) ||
                size < 1 ||
                size > 100 ||
                typeof q !== "string" ||
                q.length > 254 ||
                ![undefined, "position:asc", "position:desc"].includes(sort) ||
                Object.keys(query).some((k) => !["page", "size", "q", "sort"].includes(k))
            )
                return { denied: true };
            const { table, options } = capture.data;
            const needle = q.trim().toLowerCase();
            const rows = (table?.rows ?? options.map((v) => [v.label, v.value]))
                .map((cells, index) => ({ key: `row_${index + 1}`, cells }))
                .filter(({ cells }) => cells.some((v) => v.toLowerCase().includes(needle)));
            if (sort === "position:desc") rows.reverse();
            return {
                page,
                size,
                total: rows.length,
                totalPages: Math.ceil(rows.length / size),
                items: rows.slice((page - 1) * size, page * size),
            };
        },
    };
}
