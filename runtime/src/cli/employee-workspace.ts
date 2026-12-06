/**
 * Shared employee-authenticated commands for the published workspace API.
 */
import { constants } from "node:fs";
import { open } from "node:fs/promises";
import type { PlatformPaths } from "@veriq/contracts";
import type { Command } from "commander";
import { controlOrigin, RuntimeError } from "../agent/enrollment.ts";

export interface WorkspaceOptions {
    server: string;
    workspace: string;
}

export interface WorkspaceListOptions extends WorkspaceOptions {
    page: string;
    size: string;
    query?: string;
}

type Method = "GET" | "POST" | "PUT" | "PATCH";
type WorkspacePath = Extract<keyof PlatformPaths, `/api/v1/workspaces/{workspaceId}/${string}`>;
export type WorkspaceRoute<M extends Method> = {
    [Path in WorkspacePath]: NonNullable<PlatformPaths[Path][Lowercase<M>]> extends never ? never : Path;
}[WorkspacePath];

type Operation = {
    [M in Method]: {
        method: M;
        path: WorkspaceRoute<M>;
        params?: Record<string, string>;
        query?: URLSearchParams;
    } & (M extends "GET" ? { body?: never } : { body: object | string });
}[Method];

export function workspaceOptions(command: Command): Command {
    return command
        .requiredOption("--server <origin>", "VeriQ control origin")
        .requiredOption("--workspace <id>", "Workspace UUID; read the employee OAuth access token from stdin");
}

export function workspaceListOptions(command: Command, search: string): Command {
    return workspaceOptions(command)
        .option("--page <number>", "Page number", "1")
        .option("--size <number>", "Page size", "25")
        .option("--query <text>", search);
}

export function workspaceQuery({ page, size, query }: WorkspaceListOptions): URLSearchParams {
    const params = new URLSearchParams({ page, size });
    if (query) params.set("q", query);
    return params;
}

export async function readBoundedFile(
    path: string,
    limit: number,
    signal: AbortSignal,
    errors: { invalid: string; limit: string },
): Promise<Buffer> {
    signal.throwIfAborted();
    const file = await open(path, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
    try {
        const stat = await file.stat();
        if (!stat.isFile()) throw new RuntimeError(errors.invalid, 0);
        if (stat.size > limit) throw new RuntimeError(errors.limit, 0);
        const bytes = Buffer.allocUnsafe(limit + 1);
        let length = 0;
        while (length < bytes.length) {
            signal.throwIfAborted();
            const { bytesRead } = await file.read(bytes, length, bytes.length - length);
            if (!bytesRead) return bytes.subarray(0, length);
            length += bytesRead;
        }
        throw new RuntimeError(errors.limit, 0);
    } finally {
        await file.close();
    }
}

async function readToken(): Promise<string> {
    if (process.stdin.isTTY) throw new RuntimeError("EMPLOYEE_TOKEN_STDIN_REQUIRED", 0);
    const pieces: string[] = [];
    let length = 0;
    for await (const chunk of process.stdin.setEncoding("utf8")) {
        length += chunk.length;
        if (length > 32 * 1024) throw new RuntimeError("EMPLOYEE_TOKEN_INVALID", 0);
        pieces.push(chunk);
    }
    const token = pieces.join("").trim();
    if (!/^[A-Za-z0-9._~+/=-]+$/.test(token)) throw new RuntimeError("EMPLOYEE_TOKEN_INVALID", 0);
    return token;
}

export function employeeWorkspaceClient(signal: AbortSignal, failureCode: string) {
    return async (options: WorkspaceOptions, operation: Operation): Promise<void> => {
        const url = new URL(controlOrigin(options.server));
        url.pathname = operation.path.replace(/\{(\w+)\}/g, (_, key: string) => {
            const value = key === "workspaceId" ? options.workspace : operation.params?.[key];
            if (!value || value === "." || value === "..") throw new RuntimeError("CONTROL_PATH_INVALID", 0);
            return encodeURIComponent(value);
        });
        if (operation.query) url.search = operation.query.toString();

        const token = await readToken();
        const body = operation.body;
        const response = await fetch(url, {
            method: operation.method,
            redirect: "error",
            signal,
            headers: {
                authorization: `Bearer ${token}`,
                ...(body === undefined ? {} : { "content-type": "application/json" }),
            },
            ...(body === undefined ? {} : { body: typeof body === "string" ? body : JSON.stringify(body) }),
        });
        let receipt: unknown;
        try {
            receipt = await response.json();
        } catch {
            signal.throwIfAborted();
            throw new RuntimeError(failureCode, response.status);
        }
        if (!response.ok) {
            const code = receipt && typeof receipt === "object" && "code" in receipt ? receipt.code : undefined;
            throw new RuntimeError(
                typeof code === "string" && /^[A-Z][A-Z0-9_]{0,80}$/.test(code) ? code : failureCode,
                response.status,
            );
        }
        process.stdout.write(`${JSON.stringify(receipt)}\n`);
    };
}
