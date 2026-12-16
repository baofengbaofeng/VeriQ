/**
 * During slow transport the input version may keep only the in-flight and the last pending snapshots;
 * repeated edits must not retain every large body long-term through a closure queue.
 */
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import test from "node:test";
import { promisify } from "node:util";
import { latestTask } from "../../../src/lib/latest-task";

test("a stalled worker retains only the active and latest snapshots", async () => {
    const module = new URL("../../../src/lib/latest-task.ts", import.meta.url).href;
    const code = `
import assert from "node:assert/strict";
import {latestTask} from ${JSON.stringify(module)};
let release, finish;
const held = new Promise(resolve => { release=resolve; });
const idle = new Promise(resolve => { finish=resolve; });
const executed=[],refs=[],counts=[];
const worker=latestTask({
  run:async task => { executed.push(task.id); if(task.id===0) await held; },
  failed:(_task,error)=>{throw error;},
  busy:count => {counts.push(count);if(!count)finish();}
});
function enqueue(){
  for(let id=0;id<=32;id++){
    const task={id,source:"x".repeat(256*1024)+id};
    refs.push(new WeakRef(task));worker.submit(task);
  }
}
enqueue();
await new Promise(setImmediate);global.gc();
const alive=refs.filter(ref=>ref.deref()).length;
assert.equal(alive,2);
release();await idle;
assert.deepEqual(executed,[0,32]);
assert.equal(Math.max(...counts),2);
console.log(JSON.stringify({alive,executed}));
`;
    const { stdout } = await promisify(execFile)(process.execPath, [
        "--expose-gc",
        "--import",
        "tsx",
        "--input-type=module",
        "-e",
        code,
    ]);
    assert.deepEqual(JSON.parse(stdout), { alive: 2, executed: [0, 32] });
});

test("an older failure does not discard the latest pending input", async () => {
    let reject!: (error: Error) => void;
    let idle!: () => void;
    const done = new Promise<void>((resolve) => {
        idle = resolve;
    });
    const first = new Promise<void>((_, fail) => {
        reject = fail;
    });
    const seen: number[] = [],
        failures: number[] = [];
    const worker = latestTask<number>({
        run: async (value) => {
            seen.push(value);
            if (value === 1) await first;
        },
        failed: (value) => failures.push(value),
        busy: (count) => {
            if (!count) idle();
        },
    });
    worker.submit(1);
    worker.submit(2);
    worker.submit(3);
    reject(new Error("synthetic transport failure"));
    await done;
    assert.deepEqual(seen, [1, 3]);
    assert.deepEqual(failures, [1]);
});

test("closing discards unsent snapshots and prevents a later dispatch", async () => {
    let release!: () => void;
    let idle!: () => void;
    const held = new Promise<void>((resolve) => {
        release = resolve;
    });
    const done = new Promise<void>((resolve) => {
        idle = resolve;
    });
    const seen: number[] = [];
    const worker = latestTask<number>({
        run: async (value) => {
            seen.push(value);
            await held;
        },
        failed: () => {
            assert.fail("Unexpected failure");
        },
        busy: (count) => {
            if (!count) idle();
        },
    });
    worker.submit(1);
    worker.submit(2);
    worker.close();
    worker.submit(3);
    release();
    await done;
    assert.deepEqual(seen, [1]);
});
