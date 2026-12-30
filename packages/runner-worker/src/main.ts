/**
 * Bind one Worker process to one supervisor session. Control traffic must keep flowing while a managed
 * case waits for data. Acknowledging cancellation and proving process exit belong to different ends of
 * the channel.
 */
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
// Reject mixed transport configuration before sending READY. Falling back to another transport could
// attach an inherited descriptor that the supervisor did not designate for this platform.
if ((process.platform === "win32") !== !!name) process.exit(1);
const commands = name ? createConnection(`${name}-commands`) : new Socket({ fd: 3, readable: true, writable: true });
const channel = name ? createConnection(`${name}-events`) : commands;
channel.on("error", () => process.exit(1));
const session = new Session();
const emit = (event: Event) => session.send(channel, event);
// The frame reader and the asynchronous case must share one pending request slot. Creating a new
// channel for each response would lose the correlation established by the SDK.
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
            // Session validation confirms the attempt and sequence. The dataset channel separately
            // requires a matching live request so a late reply cannot satisfy an unrelated read.
            case "DATASET_RESULT":
                datasets.reply(command.id, command.result);
                break;
            // This handshake is specific to the macOS exit watch. A spurious acknowledgement on another
            // platform indicates that the two endpoints disagree about the launch protocol.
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
    // A command parsing or correlation failure invalidates the session. Exit without echoing the malformed
    // frame, which can contain protected inputs.
    process.exit(1);
}
// On supervisor loss there is no authority to continue the test.
process.exit(1);
