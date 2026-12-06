/**
 * Manual execution and defect commands use the ordinary employee workspace operations.
 */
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
    type WorkspaceRoute,
} from "../cli/employee-workspace.ts";

const manualTests = "/api/v1/workspaces/{workspaceId}/manual-tests";
const manualTest = `${manualTests}/{executionId}` as const;
const defects = "/api/v1/workspaces/{workspaceId}/test-defects";
const defect = `${defects}/{defectId}` as const;
const bodyErrors = { invalid: "QUALITY_BODY_INVALID", limit: "QUALITY_BODY_LIMIT" };

type WriteOptions = WorkspaceOptions & { bodyFile: string };

function writeOptions(command: Command, contract: string): Command {
    return workspaceOptions(command).requiredOption("--body-file <file>", `UTF-8 JSON file with a ${contract} request`);
}

async function readBody(path: string, signal: AbortSignal): Promise<string> {
    const raw = await readBoundedFile(path, 8 * 1024 * 1024, signal, bodyErrors);
    let text: string;
    let value: unknown;
    try {
        text = new TextDecoder("utf-8", { fatal: true }).decode(raw);
        value = JSON.parse(text);
    } catch {
        throw new RuntimeError(bodyErrors.invalid, 0);
    }
    if (value === null || typeof value !== "object" || Array.isArray(value)) {
        throw new RuntimeError(bodyErrors.invalid, 0);
    }
    return text;
}

export function registerQuality(program: Command, signal: AbortSignal): void {
    const request = employeeWorkspaceClient(signal, "QUALITY_REQUEST_FAILED");
    const manual = program.command("manual").description("Manage manual test executions with employee OAuth");
    const issues = program.command("defect").description("Manage test defects with employee OAuth");

    function registerReads(
        command: Command,
        listRoute: WorkspaceRoute<"GET">,
        showRoute: WorkspaceRoute<"GET">,
        parameter: string,
        argument: string,
    ): void {
        workspaceListOptions(
            command.command("list").description("List results and print JSON"),
            "Search by title",
        ).action(async (options: WorkspaceListOptions) => {
            await request(options, { method: "GET", path: listRoute, query: workspaceQuery(options) });
        });
        workspaceOptions(command.command(`show <${argument}>`).description("Read one record and print JSON")).action(
            async (id: string, options: WorkspaceOptions) => {
                await request(options, { method: "GET", path: showRoute, params: { [parameter]: id } });
            },
        );
    }

    registerReads(manual, manualTests, manualTest, "executionId", "execution-id");
    registerReads(issues, defects, defect, "defectId", "defect-id");

    writeOptions(
        manual.command("assign").description("Assign a manual test execution"),
        "ManualExecutionCreate",
    ).action(async (options: WriteOptions) => {
        await request(options, { method: "POST", path: manualTests, body: await readBody(options.bodyFile, signal) });
    });
    writeOptions(
        manual.command("step <execution-id> <number>").description("Record a manual step result"),
        "ManualStepWrite",
    ).action(async (executionId: string, number: string, options: WriteOptions) => {
        await request(options, {
            method: "PUT",
            path: `${manualTest}/steps/{number}`,
            params: { executionId, number },
            body: await readBody(options.bodyFile, signal),
        });
    });
    writeOptions(
        manual.command("complete <execution-id>").description("Complete a manual test"),
        "ManualExecutionComplete",
    ).action(async (executionId: string, options: WriteOptions) => {
        await request(options, {
            method: "POST",
            path: `${manualTest}/complete`,
            params: { executionId },
            body: await readBody(options.bodyFile, signal),
        });
    });
    writeOptions(issues.command("create").description("Create a defect from a test result"), "TestDefectCreate").action(
        async (options: WriteOptions) => {
            await request(options, { method: "POST", path: defects, body: await readBody(options.bodyFile, signal) });
        },
    );
    writeOptions(issues.command("update <defect-id>").description("Update a test defect"), "TestDefectUpdate").action(
        async (defectId: string, options: WriteOptions) => {
            await request(options, {
                method: "PATCH",
                path: defect,
                params: { defectId },
                body: await readBody(options.bodyFile, signal),
            });
        },
    );
}
