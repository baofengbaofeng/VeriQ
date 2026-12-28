import { requirePresent } from "@veriq/contracts/required";
import type { RequestOperation, DownloadOperation, StreamOperation } from "../../shared/operations.generated";
import catalog from "../../shared/operations.generated.json";

const decimalPageLists = [
    "listResources",
    "listVersions",
    "listDependents",
    "listRequirementDocuments",
    "listRequirementCaseLinks",
    "listResourceVersionOptions",
] as const;

/**
 * Relative paths of the shared Cloud adapter are converted inside the renderer into established operation names and
 * structured parameters, and IPC messages carry no paths or headers; this matching only provides compatibility for old
 * views, and the host independently re-checks all authorization and input.
 */
type Channels = { cloud: RequestOperation; download: DownloadOperation; stream: StreamOperation };
export function operation<C extends keyof Channels = "cloud">(
    path: string,
    method: string,
    data?: unknown,
    headers?: Record<string, string>,
    channel?: C,
): Channels[C] {
    const url = new URL("/api/v1" + path, "https://veriq.invalid");
    for (const [name, rule] of Object.entries(catalog)) {
        if (rule.method !== method || (rule.channel === "local" ? "cloud" : rule.channel) !== (channel ?? "cloud"))
            continue;
        const names: string[] = [];
        const pattern = ("adapterPath" in rule ? rule.adapterPath : rule.path).replace(
            /\{([^}]+)\}/g,
            (_all, name: string) => {
                names.push(name);
                return "([^/]+)";
            },
        );
        const match = new RegExp("^" + pattern + "$").exec(url.pathname);
        if (!match) continue;
        const params = Object.fromEntries(
            names.map((name, index) => [name, decodeURIComponent(requirePresent(match[index + 1]))]),
        );
        const list = decimalPageLists.find((operation) => operation === name);
        const query = Object.fromEntries(
            [...new Set(url.searchParams.keys())].map((key) => {
                const values = url.searchParams.getAll(key);
                const value = requirePresent(values[0]);
                const schema = (rule.queries as Record<string, { type?: string; explode?: boolean }>)[key];
                if (schema?.type === "array" && schema.explode) return [key, values];
                if (schema?.type === "array" && values.length === 1) return [key, value.split(",")];
                if (values.length !== 1 || (schema?.type === "boolean" && value !== "true" && value !== "false"))
                    throw new Error("IPC_PAYLOAD_INVALID");
                if (list && (key === "page" || key === "size")) {
                    // Match the server's decoded positive i64 syntax before Number can normalize
                    // whitespace, fractions, exponents or hexadecimal input into a valid page.
                    const { minimum, maximum } = catalog[list].queries[key];
                    const number = Number(value);
                    if (!/^\+?[0-9]+$/.test(value) || number < minimum || number > maximum)
                        throw new Error("IPC_PAYLOAD_INVALID");
                    return [key, number];
                }
                return [
                    key,
                    schema?.type === "integer" ? Number(value) : schema?.type === "boolean" ? value === "true" : value,
                ];
            }),
        );
        const turn = headers?.["X-VeriQ-Agent-Form"];
        if (turn !== undefined && !("agentForm" in rule && rule.agentForm)) throw new Error("HOST_HEADER_DENIED");
        if (headers && Object.keys(headers).some((key) => key !== "Idempotency-Key" && key !== "X-VeriQ-Agent-Form"))
            throw new Error("HOST_HEADER_DENIED");
        return {
            operation: name,
            ...(names.length ? { params } : {}),
            ...(url.search ? { query } : {}),
            ...(data === undefined ? {} : { data }),
            ...(turn === undefined ? {} : { agentFormTurnId: turn }),
            ...(headers?.["Idempotency-Key"] ? { idempotencyKey: headers["Idempotency-Key"] } : {}),
        } as Channels[C];
    }
    throw new Error("HOST_OPERATION_UNAVAILABLE");
}
