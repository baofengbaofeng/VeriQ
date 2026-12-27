import { createConnection, Socket } from "node:net";
import { DatasetChannel } from "./datasets.ts";
import { engine } from "./engine.ts";
import { execute } from "./execution.ts";
import { frames, Session, type Event } from "./protocol.ts";

// Independent named pipes avoid having a blocking Windows read prevent START.
// Unix uses a full-duplex socket pair directly inherited through descriptor 3.
const name = process.env.VERIQ_CHANNEL;
// The pipe prefix belongs to this handshake and must never reach case code or its child processes.
delete process.env.VERIQ_CHANNEL;
if ((process.platform === "win32") !== !!name) process.exit(1);
const commands = name ? createConnection(`${name}-commands`) : new Socket({ fd: 3, readable: true, writable: true });
const channel = name ? createConnection(`${name}-events`) : commands;
channel.on("error", () => process.exit(1));
const session = new Session();
const emit = (event: Event) => session.send(channel, event);
const datasets = new DatasetChannel(emit);
const { promise: observed, resolve: confirmObservation } = Promise.withResolvers<void>();

try {
    for await (const frame of frames(commands)) {
        const command = session.accept(frame);
        switch (command.type) {
            case "HELLO":
                // Advertise the current process identity only after binding the first frame to an attempt.
                if (!engine) throw Error("ENGINE_MISMATCH");
                emit({ type: "READY", pid: process.pid, engine });
                break;
            case "START":
                // Keep reading the control channel while Playwright awaits I/O.
                void execute(command.data, emit, observed, command.managed, datasets.read).catch(() =>
                    emit({ type: "ERROR", code: "SCRIPT_ERROR" }),
                );
                break;
            case "DATASET_RESULT":
                datasets.reply(command.id, command.result);
                break;
            case "BROWSER_OBSERVED":
                if (process.platform !== "darwin") throw Error("unexpected browser observation");
                confirmObservation();
                break;
            case "CANCEL":
                // Flush receipt of the command before exiting. The supervisor independently observes exit.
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
