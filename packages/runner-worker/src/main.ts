import { Socket } from "node:net";
import { execute, engine } from "./execution.ts";
import { frames, Session, type Event } from "./protocol.ts";

const channel = new Socket({ fd: 3, readable: true, writable: true });
const session = new Session();
const emit = (event: Event) => session.send(channel, event);

try {
    for await (const frame of frames(channel)) {
        const command = session.accept(frame);
        switch (command.type) {
            case "HELLO":
                emit({ type: "READY", pid: process.pid, engine });
                break;
            case "START":
                // Keep reading the control channel while Playwright awaits I/O.
                void execute(command.data, emit).catch(() => emit({ type: "ERROR", code: "SCRIPT_ERROR" }));
                break;
            case "CANCEL":
                emit({ type: "CANCEL_ACK" });
                channel.end(() => process.exit(0));
                break;
        }
    }
} catch {
    process.exit(1);
}
// On supervisor loss there is no authority to continue the test.
process.exit(1);
