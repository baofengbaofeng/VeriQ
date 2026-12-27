import type { ManagedSummary } from "@veriq/runner-sdk/managed";
import { TextDecoder } from "node:util";
import type { Socket } from "node:net";

/**
 * Limit the UTF-8 JSON body in both directions, excluding the four-byte length prefix.
 */
export const maxFrame = 1 << 20;
const decoder = new TextDecoder("utf-8", { fatal: true });

type Command =
    | { type: "HELLO" }
    | { type: "START"; data: unknown; managed?: true }
    | { type: "DATASET_RESULT"; id: string; result: unknown }
    | { type: "BROWSER_OBSERVED" }
    | { type: "CANCEL" };
/**
 * Distinguish a failed case assertion from an error that interrupted its execution.
 */
export type Outcome = "FAILED" | "PASSED" | "ERROR";
/**
 * Describe a supervisor event without carrying raw browser errors or local filesystem paths.
 */
export type Event =
    | { type: "READY"; pid: number; engine: string }
    | { type: "DATASET_REQUEST"; id: string; version: string; parameters: object; filePart?: number }
    | { type: "STEP_STARTED" | "CANCEL_ACK" }
    | {
          type: "CASE_RESULT";
          result: ManagedSummary;
      }
    | { type: "STEP_FINISHED" | "COMPLETED"; outcome: Outcome }
    | {
          type: "ARTIFACT" | "ARTIFACT_MISSING";
          name: "screenshot.png" | "trace.zip" | "video.webm" | "downloads.tar";
      }
    | {
          type: "ERROR";
          code: "BROWSER_CRASH" | "ENGINE_UNAVAILABLE" | "ENGINE_MISMATCH" | "SCRIPT_ERROR";
      };

/**
 * Reassemble split frames, rejecting invalid UTF-8 and incomplete messages at stream end.
 */
export async function* frames(input: AsyncIterable<Buffer>): AsyncGenerator<unknown> {
    let pending: Buffer = Buffer.alloc(0);
    for await (const bytes of input) {
        pending = Buffer.concat([pending, bytes]);
        while (pending.length >= 4) {
            const length = pending.readUInt32BE();
            if (length < 1 || length > maxFrame) throw Error("frame length");
            if (pending.length < length + 4) break;
            yield JSON.parse(decoder.decode(pending.subarray(4, length + 4)));
            pending = pending.subarray(length + 4);
        }
    }
    if (pending.length) throw Error("truncated frame");
}

function exact(value: unknown, keys: string[]): value is Record<string, unknown> {
    return (
        value !== null &&
        typeof value === "object" &&
        !Array.isArray(value) &&
        Object.keys(value).length === keys.length &&
        keys.every((key) => Object.hasOwn(value, key))
    );
}

/**
 * Bind one command stream and its independently sequenced replies to a single attempt.
 */
export class Session {
    private attempt = "";
    private binding = "";
    private received = 0;
    private sent = 0;
    private managed = false;
    private cancelled = false;

    /**
     * Advance the receive sequence only after validating command shape, identity and phase.
     */
    accept(frame: unknown): Command {
        if (
            !exact(frame, ["v", "seq", "attempt", "binding", "command"]) ||
            frame.v !== 1 ||
            frame.seq !== this.received + 1
        )
            throw Error("sequence");
        const command = frame.command;
        if (frame.seq === 1) {
            if (
                typeof frame.attempt !== "string" ||
                !/^[\w.-]{1,128}$/.test(frame.attempt) ||
                typeof frame.binding !== "string" ||
                !/^[a-f0-9-]{36}$/.test(frame.binding) ||
                !exact(command, ["type"]) ||
                command.type !== "HELLO"
            )
                throw Error("handshake");
            this.attempt = frame.attempt;
            this.binding = frame.binding;
            this.received++;
            return { type: "HELLO" };
        }
        if (frame.attempt !== this.attempt || frame.binding !== this.binding) throw Error("identity");
        if (
            frame.seq === 2 &&
            exact(command, ["type", "data", "managed"]) &&
            command.type === "START" &&
            command.managed === true
        ) {
            this.received++;
            this.managed = true;
            return { type: "START", managed: true, data: command.data };
        }
        if (frame.seq === 2 && exact(command, ["type", "data"]) && command.type === "START") {
            this.received++;
            return { type: "START", data: command.data };
        }
        if (frame.seq === 3 && exact(command, ["type"]) && command.type === "BROWSER_OBSERVED") {
            if (this.cancelled) throw Error("cancelled");
            this.received++;
            return { type: "BROWSER_OBSERVED" };
        }
        if (
            !this.cancelled &&
            this.managed &&
            exact(command, ["type", "id", "result"]) &&
            command.type === "DATASET_RESULT" &&
            typeof command.id === "string" &&
            /^[a-f0-9-]{36}$/.test(command.id)
        ) {
            this.received++;
            return { type: "DATASET_RESULT", id: command.id, result: command.result };
        }
        if (!this.cancelled && this.received >= 2 && exact(command, ["type"]) && command.type === "CANCEL") {
            this.cancelled = true;
            this.received++;
            return { type: "CANCEL" };
        }
        throw Error("command");
    }

    /**
     * Emit a length-prefixed event with the attempt and binding retained from HELLO.
     */
    send(channel: Socket, event: Event) {
        const body = Buffer.from(
            JSON.stringify({
                v: 1,
                attempt: this.attempt,
                binding: this.binding,
                seq: ++this.sent,
                event,
            }),
        );
        if (body.length > maxFrame) throw Error("frame length");
        const header = Buffer.alloc(4);
        header.writeUInt32BE(body.length);
        channel.write(Buffer.concat([header, body]));
    }
}
