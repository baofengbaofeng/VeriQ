import { Option, type Command } from "commander";
import { employeeWorkspaceClient, workspaceOptions, type WorkspaceOptions } from "../cli/employee-workspace.ts";

/**
 * Read the workspace quality dashboard with an employee token on stdin.
 */
export function registerQualityDashboard(program: Command, signal: AbortSignal): void {
    const request = employeeWorkspaceClient(signal, "QUALITY_DASHBOARD_REQUEST_FAILED");
    const quality = program.command("quality").description("Read workspace quality metrics with employee OAuth");
    workspaceOptions(quality.command("dashboard").description("Read the quality dashboard and print JSON"))
        .addOption(new Option("--days <days>", "Dashboard window in days").choices(["7", "30", "90"]).default("30"))
        .action(async (options: WorkspaceOptions & { days: string }) => {
            await request(options, {
                method: "GET",
                path: "/api/v1/workspaces/{workspaceId}/quality/dashboard",
                query: new URLSearchParams({ days: options.days }),
            });
        });
}
