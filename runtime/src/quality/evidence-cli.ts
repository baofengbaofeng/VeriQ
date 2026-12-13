import type { Command } from "commander";
import {
    employeeWorkspaceClient,
    readBoundedFile,
    workspaceListOptions,
    workspaceOptions,
    workspaceQuery,
    type WorkspaceListOptions,
    type WorkspaceOptions,
} from "../cli/employee-workspace.ts";

export function registerQualityEvidence(program: Command, signal: AbortSignal): void {
    const request = employeeWorkspaceClient(signal, "QUALITY_EVIDENCE_REQUEST_FAILED");
    const group = program.command("evidence").description("Read and manage workspace test evidence");
    const sources = "/api/v1/workspaces/{workspaceId}/quality/evidence-sources";
    const connections = "/api/v1/workspaces/{workspaceId}/quality/evidence-connections";
    const connection = `${connections}/{connectionId}` as const;

    workspaceListOptions(group.command("connections").description("Page evidence connections"), "Search names")
        .option("--kind <kind>", "LOCAL, ELK, SSH, GIT or DATABASE")
        .action(async (options: WorkspaceListOptions & { kind?: string }) => {
            const query = workspaceQuery(options);
            if (options.kind) query.set("kind", options.kind);
            await request(options, { method: "GET", path: connections, query });
        });

    const connectionBody = async (file: string) =>
        (
            await readBoundedFile(file, 256 * 1024, signal, {
                invalid: "QUALITY_EVIDENCE_BODY_INVALID",
                limit: "QUALITY_EVIDENCE_BODY_LIMIT",
            })
        ).toString("utf8");
    workspaceOptions(group.command("connection-create").description("Add a workspace evidence connection"))
        .requiredOption("--body-file <path>", "JSON connection input")
        .action(async (options: WorkspaceOptions & { bodyFile: string }) =>
            request(options, { method: "POST", path: connections, body: await connectionBody(options.bodyFile) }),
        );
    workspaceOptions(group.command("connection-update <id>").description("Edit an exact evidence connection revision"))
        .requiredOption("--body-file <path>", "JSON connection update input")
        .action(async (connectionId: string, options: WorkspaceOptions & { bodyFile: string }) =>
            request(options, {
                method: "PUT",
                path: connection,
                params: { connectionId },
                body: await connectionBody(options.bodyFile),
            }),
        );
    workspaceOptions(group.command("connection-check <id>").description("Test a saved evidence connection")).action(
        async (connectionId: string, options: WorkspaceOptions) =>
            request(options, { method: "POST", path: `${connection}/check`, params: { connectionId }, body: {} }),
    );

    workspaceOptions(group.command("sources").description("Read workspace evidence settings")).action(
        async (options: WorkspaceOptions) => request(options, { method: "GET", path: sources }),
    );
    workspaceOptions(group.command("configure").description("Submit an exact-revision evidence settings body"))
        .requiredOption("--body-file <path>", "JSON evidence settings input")
        .action(async (options: WorkspaceOptions & { bodyFile: string }) => {
            const bytes = await readBoundedFile(options.bodyFile, 16 * 1024, signal, {
                invalid: "QUALITY_EVIDENCE_BODY_INVALID",
                limit: "QUALITY_EVIDENCE_BODY_LIMIT",
            });
            await request(options, { method: "PUT", path: sources, body: bytes.toString("utf8") });
        });
    const database = "/api/v1/workspaces/{workspaceId}/runs/{runId}/database-evidence";
    workspaceOptions(group.command("database <run-id>").description("List database snapshots and verification plans"))
        .option("--attempt <id>", "Limit results to one execution attempt")
        .action(async (runId: string, options: WorkspaceOptions & { attempt?: string }) =>
            request(options, {
                method: "GET",
                path: database,
                params: { runId },
                query: new URLSearchParams({
                    includeObservedAt: "true",
                    ...(options.attempt ? { attemptId: options.attempt } : {}),
                }),
            }),
        );
    workspaceOptions(group.command("database-verify <run-id>").description("Verify a configured database plan"))
        .requiredOption("--body-file <path>", "JSON plan selection with connectionRevision and request ID")
        .action(async (runId: string, options: WorkspaceOptions & { bodyFile: string }) =>
            request(options, {
                method: "POST",
                path: `${database}/verify-v2`,
                params: { runId },
                body: await connectionBody(options.bodyFile),
            }),
        );
    workspaceListOptions(
        group.command("logs <run-id>").description("Read retained system logs"),
        "Search log records",
    ).action(async (runId: string, options: WorkspaceListOptions) =>
        request(options, {
            method: "GET",
            path: "/api/v1/workspaces/{workspaceId}/runs/{runId}/system-logs",
            params: { runId },
            query: workspaceQuery(options),
        }),
    );
    workspaceOptions(group.command("collect <run-id>").description("Collect correlated system logs")).action(
        async (runId: string, options: WorkspaceOptions) =>
            request(options, {
                method: "POST",
                path: "/api/v1/workspaces/{workspaceId}/runs/{runId}/system-logs/collect",
                params: { runId },
                body: {},
            }),
    );
    workspaceOptions(
        group.command("repair-context <defect-id>").description("Read defect evidence and repair guidance"),
    ).action(async (defectId: string, options: WorkspaceOptions) =>
        request(options, {
            method: "GET",
            path: "/api/v1/workspaces/{workspaceId}/test-defects/{defectId}/repair-context",
            params: { defectId },
        }),
    );
}
