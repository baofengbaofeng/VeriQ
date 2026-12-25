// Controlled race barrier. Only this test launcher installs the maintenance extensions.
import { start } from "../demo-app/app.mjs";
import { check } from "../demo-app/store.mjs";
const accepted = Promise.withResolvers(),
    released = Promise.withResolvers();
const demo = await start(
    { ...process.env, VERIQ_DEMO_PORT: "0", VERIQ_DEMO_BIND: "127.0.0.1" },
    {
        async validate(name) {
            if (name === "controlled-late") {
                accepted.resolve();
                await released.promise;
            }
        },
        async handle(path, data, store) {
            if (path === "/test/accepted") await accepted.promise;
            else if (path === "/test/release") released.resolve();
            else if (path === "/test/expire")
                store.db.prepare("UPDATE veriq_fixtures SET expires=0 WHERE namespace=?").run(data.namespace);
            else check(false, 404);
            return { ok: true };
        },
    },
);
process.once("SIGTERM", demo.close);
console.log(demo.port);
