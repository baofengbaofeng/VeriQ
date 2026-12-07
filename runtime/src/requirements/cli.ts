/**
 * Register employee-only requirement commands with the ordinary VeriQ control API.
 */
import { basename, extname } from "node:path";
import { attachmentFileBytes } from "@veriq/contracts";
import type { Command } from "commander";
import { RuntimeError } from "../agent/enrollment.ts";
import {
    employeeWorkspaceClient,
    readBoundedFile,
    workspaceListOptions,
    workspaceOptions,
    workspaceQuery,
    type WorkspaceListOptions,
    type WorkspaceOptions,
} from "../cli/employee-workspace.ts";

const documentTypes = new Map([
    [".md", "text/markdown"],
    [".markdown", "text/markdown"],
    [".xlsx", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"],
    [".docx", "application/vnd.openxmlformats-officedocument.wordprocessingml.document"],
    [".xmind", "application/x-xmind"],
]);

const requirementsPath = "/api/v1/workspaces/{workspaceId}/requirement-documents";
const requirementPath = `${requirementsPath}/{documentId}` as const;
const linksPath = `${requirementPath}/case-links` as const;
const sourceErrors = { invalid: "REQUIREMENT_SOURCE_INVALID", limit: "REQUIREMENT_SOURCE_LIMIT" };

/**
 * Register commands whose authorization comes from employee OAuth on stdin, independent of the device profile.
 */
export function registerRequirements(program: Command, signal: AbortSignal) {
    const requirements = program.command("requirements").description("Manage requirement sources with employee OAuth");
    const request = employeeWorkspaceClient(signal, "REQUIREMENT_REQUEST_FAILED");
    workspaceOptions(
        requirements.command("import <file>").description("Import a Markdown, Excel, Word or XMind revision"),
    )
        .requiredOption("--key <key>", "Stable document key")
        .requiredOption("--request-id <uuid>", "Reuse this UUID if the submission must be retried")
        .action(async (path: string, options: WorkspaceOptions & { key: string; requestId: string }) => {
            const ext = extname(path).toLowerCase();
            const mediaType = documentTypes.get(ext);
            if (!mediaType) throw new RuntimeError(sourceErrors.invalid, 0);
            const dataBase64 = (await readBoundedFile(path, attachmentFileBytes, signal, sourceErrors)).toString(
                "base64",
            );
            await request(options, {
                method: "POST",
                path: requirementsPath,
                body: {
                    key: options.key,
                    requestId: options.requestId,
                    file: { name: basename(path), mediaType, dataBase64 },
                },
            });
        });
    workspaceListOptions(
        requirements.command("list").description("Query requirement revisions and print JSON"),
        "Search by document key or file name",
    ).action(async (options: WorkspaceListOptions) => {
        await request(options, { method: "GET", path: requirementsPath, query: workspaceQuery(options) });
    });
    workspaceOptions(
        requirements.command("show <document-id>").description("Read one exact parsed requirement revision"),
    ).action(async (documentId: string, options: WorkspaceOptions) => {
        await request(options, { method: "GET", path: requirementPath, params: { documentId } });
    });
    workspaceListOptions(
        requirements.command("links <document-id>").description("List linked cases and change impact"),
        "Search by case name or key",
    ).action(async (documentId: string, options: WorkspaceListOptions) => {
        await request(options, {
            method: "GET",
            path: linksPath,
            params: { documentId },
            query: workspaceQuery(options),
        });
    });
    workspaceOptions(
        requirements.command("link <document-id>").description("Link a source location to a published case"),
    )
        .requiredOption("--case-version <id>", "Published case version UUID")
        .option("--line <number>", "Source line for Markdown")
        .option("--sheet <name>", "Worksheet name for Excel")
        .option("--cell <reference>", "Cell reference for Excel")
        .action(
            async (
                documentId: string,
                options: WorkspaceOptions & { caseVersion: string; line?: string; sheet?: string; cell?: string },
            ) => {
                const { line, sheet, cell } = options;
                const location =
                    line && !sheet && !cell && /^[1-9][0-9]*$/.test(line)
                        ? { line: Number(line) }
                        : !line && sheet && cell
                          ? { sheet, cell: cell.toUpperCase() }
                          : undefined;
                if (!location) throw new RuntimeError("REQUIREMENT_LOCATION_INVALID", 0);
                await request(options, {
                    method: "POST",
                    path: linksPath,
                    params: { documentId },
                    body: { caseVersionId: options.caseVersion, location },
                });
            },
        );
    workspaceOptions(requirements.command("design <session-id>").description("Continue a test design conversation"))
        .requiredOption("--document <id>", "Exact requirement document revision UUID")
        .requiredOption("--message-file <file>", "UTF-8 prompt or answers to the Agent's questions")
        .requiredOption("--request-id <uuid>", "Reuse this UUID if the submission must be retried")
        .action(
            async (
                sessionId: string,
                options: WorkspaceOptions & { document: string; messageFile: string; requestId: string },
            ) => {
                const text = new TextDecoder("utf-8", { fatal: true }).decode(
                    await readBoundedFile(options.messageFile, 32000, signal, sourceErrors),
                );
                await request(options, {
                    method: "POST",
                    path: "/api/v1/workspaces/{workspaceId}/agent/sessions/{sessionId}/turns",
                    params: { sessionId },
                    body: { text, requirementDocumentId: options.document, requestId: options.requestId },
                });
            },
        );
}
