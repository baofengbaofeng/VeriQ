import { requirePresent } from "@veriq/contracts/required";
import { object } from "../../shared/ipc-payload.js";
import { attachmentBatchCount, attachmentBodyBytes, type PlatformComponents } from "@veriq/contracts";
import { Ajv2020 } from "ajv/dist/2020.js";
import addFormats from "ajv-formats";
import definitions from "../../shared/validation.generated.json" with { type: "json" };
import catalog from "../../shared/operations.generated.json" with { type: "json" };

/**
 * The cloud request policy produces only relative routes under the fixed control Origin, and the output structure
 * carries no arbitrary headers or destination address; the payload must still pass shared contract validation before
 * subsequent transport can attach the host session.
 */
export interface ResolvedOperation {
    path: string;
    method: string;
    kind: "json" | "stream" | "binary" | "source";
    data?: unknown;
    idempotencyKey?: string;
    agentFormTurnId?: string;
}

type Rule = {
    path: string;
    method: string;
    ids: string[];
    queries: Record<string, Record<string, unknown>>;
    request: string | null;
    idempotency: boolean;
    agentForm?: boolean;
    kind: string;
};
const rules: Record<string, Rule> = catalog;

export function isSaveOperation(name: unknown) {
    return (
        name === "getCIJUnit" ||
        name === "downloadAgentAttachment" ||
        name === "downloadRequirementOriginal" ||
        name === "downloadDefectAttachment"
    );
}

const attachmentWrites = new Map<string, number>([
    ["submitAgentTurn", attachmentBatchCount],
    ["streamAgentTurn", attachmentBatchCount],
    ["createTestDefect", attachmentBatchCount],
    ["importRequirementDocument", attachmentBatchCount],
]);
const validator = new Ajv2020({ strict: true, allErrors: true });
addFormats.default(validator);
validator.addSchema(definitions);
/**
 * Host payload validation uses namespace definitions generated from OpenAPI, and only explicitly existing schemas are
 * invoked; the validation result rejects invalid input without modifying the payload or automatically removing a
 * caller's unknown fields.
 */
export const validateSchema = (name: string, value: unknown) =>
    requirePresent(validator.getSchema(`${definitions.$id}#/$defs/api_${name}`))(value) ? [] : ["INVALID_INPUT"];
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Query parameters restore booleans, integers, or reference schemas item by item from the generated operation
 * description, falling back to bounded control-character-free text for unknown types; serialization uses
 * URLSearchParams for escaping, so callers cannot smuggle another path through the query string.
 */
function queryValue(value: unknown, schema: Record<string, unknown>): string {
    if (schema.$ref && typeof schema.$ref === "string") {
        const name = requirePresent(schema.$ref.split("/").at(-1));
        const prefix = schema.$ref.startsWith("#/components/schemas/") ? "api_" : "";
        if (!validator.getSchema(`${definitions.$id}#/$defs/${prefix}${name}`)?.(value))
            throw new Error("IPC_PAYLOAD_INVALID");
    } else if (schema.enum) {
        if (!(schema.enum as unknown[]).includes(value)) throw new Error("IPC_PAYLOAD_INVALID");
    } else if (schema.type === "integer") {
        if (
            !Number.isSafeInteger(value) ||
            Number(value) < Number(schema.minimum ?? 0) ||
            Number(value) > Number(schema.maximum ?? 10000)
        )
            throw new Error("IPC_PAYLOAD_INVALID");
    } else if (schema.type === "boolean") {
        if (typeof value !== "boolean") throw new Error("IPC_PAYLOAD_INVALID");
    } else if (
        typeof value !== "string" ||
        [...value].length < Number(schema.minLength ?? 0) ||
        value.length > Number(schema.maxLength ?? 4096) ||
        (typeof schema.pattern === "string" && !new RegExp(schema.pattern, "u").test(value)) ||
        [...value].some((character) => character.charCodeAt(0) < 32)
    ) {
        throw new Error("IPC_PAYLOAD_INVALID");
    }
    return String(value);
}

/**
 * Operation resolution first checks the name and payload structure, then binds the current workspace and fills the
 * fixed template; even if a caller knows another workspace's UUID, the current window cannot send resource requests to
 * that workspace.
 */
export function resolveOperation(value: unknown, workspace: string | undefined): ResolvedOperation {
    const input = object(value, ["operation", "params", "query", "data", "idempotencyKey", "agentFormTurnId"]);
    if (typeof input.operation !== "string" || !Object.hasOwn(rules, input.operation))
        throw new Error("IPC_OPERATION_DENIED");
    const rule = requirePresent(rules[input.operation]);
    const params = input.params === undefined ? {} : object(input.params, rule.ids);
    let path = rule.path;
    for (const id of rule.ids) {
        const item = params[id];
        if (
            typeof item !== "string" ||
            !(id === "secretRef" ? /^[A-Za-z_][A-Za-z0-9_-]{0,159}$/.test(item) : uuid.test(item))
        )
            throw new Error("IPC_PAYLOAD_INVALID");
        // Directory membership can be read before selection. It never changes the host's selected workspace.
        if (id === "workspaceId" && item !== workspace && input.operation !== "getWorkspace")
            throw new Error("WORKSPACE_SCOPE_MISMATCH");
        path = path.replace(`{${id}}`, encodeURIComponent(item));
    }
    const query = input.query === undefined ? {} : object(input.query, Object.keys(rule.queries));
    const search = new URLSearchParams();
    for (const [key, item] of Object.entries(query)) {
        if (item === undefined) continue;
        const parameter = requirePresent(rule.queries[key]);
        if (parameter.type !== "array") {
            search.set(key, queryValue(item, parameter));
            continue;
        }
        // Earlier renderers submit the original query string for comma-separated lists.
        const values = Array.isArray(item)
            ? item
            : !parameter.explode && typeof item === "string"
              ? item.split(",")
              : [item];
        if (
            !values.length ||
            values.length < Number(parameter.minItems ?? 0) ||
            values.length > Number(parameter.maxItems ?? Infinity)
        )
            throw new Error("IPC_PAYLOAD_INVALID");
        const validated = Array.from(values, (entry) => queryValue(entry, parameter.items as Record<string, unknown>));
        if (parameter.explode) {
            for (const entry of validated) search.append(key, entry);
        } else search.set(key, validated.join(","));
    }
    if (search.size) path += "?" + search.toString();

    // Reject large attachment requests at the corresponding HTTP byte limit before schema validation.
    const attachmentCount = attachmentWrites.get(input.operation);
    if (attachmentCount !== undefined) {
        const { data, ...envelope } = input;
        if (
            Buffer.byteLength(JSON.stringify(envelope)) > 4096 ||
            Buffer.byteLength(JSON.stringify(data ?? null)) > attachmentBodyBytes(attachmentCount)
        )
            throw new Error("IPC_PAYLOAD_LIMIT");
    }

    // Payload types come from the shared contract read by the generator, and missing, oversized, or schema-disallowed
    // extra fields are rejected before the network call; passing validation only means the input shape is valid and
    // does not replace the server's current role and business state checks.
    // GET operations cannot carry a payload, preventing a read operation's meaning from being changed by opaque data.
    // The idempotency key is independent of headers and exposed through a dedicated field to limited export operations.
    if (rule.request ? validateSchema(rule.request, input.data).length : input.data !== undefined)
        throw new Error("IPC_PAYLOAD_INVALID");
    if (
        (input.operation === "approveEnrollment" || input.operation === "updateRuntimeGrants") &&
        object(input.data).workspaceId !== workspace
    )
        throw new Error("WORKSPACE_SCOPE_MISMATCH");
    const body = input.data as PlatformComponents["schemas"]["ResourceCreate" | "DraftWrite"];
    const datasetWrite =
        (input.operation === "updateDraft" ||
            (input.operation === "createResource" && "kind" in body && body.kind === "DATASET")) &&
        body.content.kind === "DATASET";
    if (datasetWrite) {
        // Only dataset write requests use the server's ten-megabyte content budget, with the compact payload checked
        // separately; they cannot borrow the request envelope's four-thousand-ninety-six-byte margin.
        const limit = 10 * 1024 * 1024;
        if (
            Buffer.byteLength(JSON.stringify(input)) > limit + 4096 ||
            Buffer.byteLength(JSON.stringify(body.content)) > limit
        )
            throw new Error("IPC_PAYLOAD_LIMIT");
    } else if (["createTableQuery", "replaceTableQuery", "previewTableImport"].includes(String(input.operation))) {
        if (Buffer.byteLength(JSON.stringify(input)) > 64 * 1024 * 1024 + 4096) throw new Error("IPC_PAYLOAD_LIMIT");
    } else if (attachmentCount === undefined && JSON.stringify(input).length > 1024 * 1024)
        throw new Error("IPC_PAYLOAD_LIMIT");
    const turn = input.agentFormTurnId;
    if (turn !== undefined && (!rule.agentForm || typeof turn !== "string" || turn.length !== 36 || !uuid.test(turn)))
        throw new Error("IPC_PAYLOAD_INVALID");
    if (rule.idempotency) {
        if (
            typeof input.idempotencyKey !== "string" ||
            !(
                input.idempotencyKey.length >= 1 &&
                input.idempotencyKey.length <= 160 &&
                [...input.idempotencyKey].every(
                    (character) => character.charCodeAt(0) >= 33 && character.charCodeAt(0) <= 126,
                )
            )
        )
            throw new Error("IPC_PAYLOAD_INVALID");
    } else if (input.idempotencyKey !== undefined) throw new Error("IPC_PAYLOAD_INVALID");
    if (!["json", "stream", "binary", "source"].includes(rule.kind)) throw new Error("IPC_OPERATION_DENIED");
    return {
        path,
        method: rule.method,
        kind: rule.kind as ResolvedOperation["kind"],
        ...(input.data === undefined ? {} : { data: input.data }),
        ...(typeof turn === "string" ? { agentFormTurnId: turn } : {}),
        ...(rule.idempotency ? { idempotencyKey: String(input.idempotencyKey) } : {}),
    };
}

/**
 * The return projection establishes the type only after actual validation against the corresponding OpenAPI schema; in
 * particular, an authentication DTO cannot masquerade as a complete SessionDTO after removing CSRF. Callers must
 * explicitly construct a safe public session shape.
 */
export function parseSchema<Name extends string & keyof PlatformComponents["schemas"]>(
    name: Name,
    value: unknown,
): PlatformComponents["schemas"][Name] {
    if (validateSchema(name, value).length) throw new Error("INVALID_HOST_RESPONSE");
    return value as PlatformComponents["schemas"][Name];
}
