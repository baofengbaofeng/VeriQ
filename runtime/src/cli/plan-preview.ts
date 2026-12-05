import type { Command } from "commander";
import { employeeWorkspaceClient, workspaceOptions, type WorkspaceOptions } from "./employee-workspace.ts";

type PreviewOptions = WorkspaceOptions & { revision: string; page: string; size: string };

export function registerPlanPreview(program: Command, signal: AbortSignal): void {
    const request = employeeWorkspaceClient(signal, "PLAN_MATRIX_PREVIEW_FAILED");
    const plan = program.command("plan").description("Read execution plans with employee OAuth");
    workspaceOptions(plan.command("preview <plan-id>").description("Read a frozen execution matrix page as JSON"))
        .requiredOption("--revision <number>", "Current plan revision")
        .option("--page <number>", "Page number", "1")
        .option("--size <number>", "Page size", "25")
        .action(async (planId: string, options: PreviewOptions) => {
            const { revision, page, size } = options;
            await request(options, {
                method: "GET",
                path: "/api/v1/workspaces/{workspaceId}/execution-plans/{planId}/matrix-preview",
                params: { planId },
                query: new URLSearchParams({ revision, page, size }),
            });
        });
}
