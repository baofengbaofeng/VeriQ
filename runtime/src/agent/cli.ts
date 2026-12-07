import {
    attachmentBatchCount,
    attachmentBodyBytes,
    serializeContract,
    type AgentSessionCreate,
} from "@veriq/contracts";
import type { Command } from "commander";
import {
    employeeWorkspaceClient,
    readBoundedFile,
    workspaceOptions,
    type WorkspaceOptions,
} from "../cli/employee-workspace.ts";
import { RuntimeError } from "./enrollment.ts";

const sessions = "/api/v1/workspaces/{workspaceId}/agent/sessions";
const bodyLimit = attachmentBodyBytes(attachmentBatchCount);
const bodyErrors = { invalid: "AGENT_BODY_INVALID", limit: "AGENT_BODY_LIMIT" };

async function readTurnBody(path: string, signal: AbortSignal): Promise<string> {
    const bytes = await readBoundedFile(path, bodyLimit, signal, bodyErrors);
    let body: string;
    try {
        const value: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
        const payload =
            value !== null && typeof value === "object" && !Array.isArray(value) && !Object.hasOwn(value, "domain")
                ? { ...value, domain: "AUTO" }
                : value;
        body = serializeContract("AgentTurnSubmit", payload);
    } catch {
        throw new RuntimeError(bodyErrors.invalid, 0);
    }
    if (Buffer.byteLength(body) > bodyLimit) throw new RuntimeError(bodyErrors.limit, 0);
    return body;
}

/**
 * Start or continue a private employee Agent session using the existing workspace operations.
 */
export function registerAgentConversation(program: Command, signal: AbortSignal): void {
    const request = employeeWorkspaceClient(signal, "AGENT_REQUEST_FAILED");
    const agent = program.command("agent").description("Use private Test Agent conversations with employee OAuth");
    workspaceOptions(agent.command("session-create").description("Create a private Agent session and print JSON"))
        .option("--title <text>", "Set an explicit session title")
        .action(async (options: WorkspaceOptions & { title?: string }) => {
            const body: AgentSessionCreate = options.title === undefined ? {} : { title: options.title };
            await request(options, { method: "POST", path: sessions, body });
        });
    workspaceOptions(
        agent.command("send <session-id>").description("Submit a turn to a private session and print JSON"),
    )
        .requiredOption(
            "--body-file <file>",
            "UTF-8 JSON AgentTurnSubmit request; keep the same requestId when retrying",
        )
        .action(async (sessionId: string, options: WorkspaceOptions & { bodyFile: string }) => {
            const body = await readTurnBody(options.bodyFile, signal);
            await request(options, {
                method: "POST",
                path: `${sessions}/{sessionId}/turns`,
                params: { sessionId },
                body,
            });
        });
}
