import { readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { format, resolveConfig } from "prettier";

const formatting = await resolveConfig(fileURLToPath(import.meta.url));

/**
 * 三份宿主契约按仓库统一格式直接生成，确保再次运行生成器后可以逐字校验已有版本并只展示真实的协议变更。
 */
async function writeGenerated(name, content) {
    const target = new URL(`../src/shared/${name}`, import.meta.url);
    await writeFile(target, await format(content, { ...formatting, filepath: fileURLToPath(target) }));
}

/**
 * 桌面可调用的云端业务操作明确列举于此，生成器只读取现有 OpenAPI 以避免复制路由和正文类型；新增服务端接口不会自动成为
 * 渲染进程的新权限。
 */
const allowed = new Set(
    `login session logout getSetup getAccount listWorkspaces getWorkspace archiveWorkspace
listMembers updateMember removeMember listInvitations inviteMember revokeInvitation
listExecutionPlans listServiceAccounts createServiceAccount disableServiceAccount
listServiceTokens issueServiceToken revokeServiceToken
listNotifications getNotification markNotificationRead markAllNotificationsRead acceptNotificationInvitation
listDatasetCopySources copyDataset previewHttpDataset
createTableQuery queryTableRows replaceTableQuery closeTableQuery previewTableImport
listCompiledSourceFiles resolveExecutionPlan getRunReportHeader
listResourceVersionOptions getResourceVersionOption getAgentTurn listRunReportCases
listResources createResource getResource updateResource getDraft updateDraft validateResource publishResource
listVersions getVersion listDependents previewResourceValidation getPublishedCompiledSource getJob getValidationReceipt
listRuns createRun getRun cancelRun getRunReport streamRunReport getAttemptHistory getAttemptArtifacts
listExecutionPlans createExecutionPlan getExecutionPlan triggerExecutionPlan
getReportDisplay downloadAttemptArtifact getWorkspaceAudit
listBundles getBundle
listProviders createProvider getProvider updateProvider deleteProvider testProvider previewAiContext generateDraft
listGenerations getGeneration reviewGeneration cancelGeneration
getAgentSettings updateAgentSettings listAgentSessions createAgentSession getAgentSession archiveAgentSession
renameAgentSession listAgentTurns submitAgentTurn streamAgentTurn confirmAgentTurn
listAgentTasks createAgentTask stopAgentTask getAgentWorkspaceForm
listRuntimes getRuntime updateRuntimeGrants updateRuntimeTrust revokeRuntime updateRuntimeCredentialDelivery
inspectEnrollment approveEnrollment listCredentials createCredential rotateCredential revokeCredential
listAuthAdapters createAuthAdapter revokeAuthAdapter`.split(/\s+/),
);
const document = JSON.parse(
    await readFile(new URL("../../../packages/contracts/openapi/platform.yaml", import.meta.url)),
);
const catalog = {};
const types = [];
for (const [path, item] of Object.entries(document.paths)) {
    for (const [method, operation] of Object.entries(item)) {
        const name = operation.operationId;
        if (!allowed.has(name)) continue;
        const parameters = (operation.parameters ?? []).map((parameter) =>
            parameter.$ref ? document.components.parameters[parameter.$ref.split("/").at(-1)] : parameter,
        );
        const request = operation.requestBody?.content?.["application/json"]?.schema?.$ref?.split("/").at(-1);
        const ids = parameters.filter((parameter) => parameter.in === "path").map((parameter) => parameter.name);
        const queries = Object.fromEntries(
            parameters
                .filter((parameter) => parameter.in === "query")
                .map((parameter) => [parameter.name, parameter.schema]),
        );
        const idempotency = parameters.some(
            (parameter) => parameter.in === "header" && parameter.name === "Idempotency-Key",
        );
        const agentForm = (operation.parameters ?? []).some(
            (parameter) => parameter.$ref === "#/components/parameters/AgentFormOrigin",
        );
        catalog[name] = {
            path,
            method: method.toUpperCase(),
            ids,
            queries,
            request: request ?? null,
            idempotency,
            ...(agentForm ? { agentForm: true } : {}),
            kind:
                name === "streamRunReport" || name === "streamAgentTurn"
                    ? "stream"
                    : name === "downloadAttemptArtifact"
                      ? "binary"
                      : name === "getPublishedCompiledSource"
                        ? "source"
                        : "json",
        };
        types.push(
            [
                "    | {",
                `        operation: ${JSON.stringify(name)};`,
                ...(ids.length
                    ? ["        params: {", ...ids.map((id) => `            ${id}: string;`), "        };"]
                    : []),
                ...(Object.keys(queries).length ? ["        query?: Record<string, string | number | boolean>;"] : []),
                ...(request ? [`        data: S[${JSON.stringify(request)}];`] : []),
                ...(agentForm ? ["        agentFormTurnId?: string;"] : []),
                ...(idempotency ? ["        idempotencyKey: string;"] : []),
                "    }",
            ].join("\n"),
        );
        allowed.delete(name);
    }
}
if (allowed.size) throw new Error("Desktop operations missing from OpenAPI: " + [...allowed]);
await writeGenerated("operations.generated.json", JSON.stringify(catalog, null, 4) + "\n");
await writeGenerated(
    "operations.generated.ts",
    [
        "/**",
        " * 由 generate-operations.mjs 根据明确的桌面白名单和 OpenAPI 自动生成，业务请求类型只允许固定操作",
        " * 与契约正文；请修改生成器并重新生成，禁止直接扩张宿主权限。",
        " */",
        'import type { PlatformComponents } from "@veriq/contracts";',
        'type S = PlatformComponents["schemas"];',
        `export type CloudOperation =\n${types.join("\n")};\n`,
    ].join("\n"),
);

/**
 * OpenAPI 的登录等正文并不属于平台 DSL 定义集合，因此在生成阶段保留两套定义的命名空间并重写引用；宿主随后使用同一成熟
 * Ajv 实例检查完整正文，避免手写协议解析器。
 */
const platform = JSON.parse(
    await readFile(new URL("../../../packages/contracts/schemas/platform-v1.schema.json", import.meta.url)),
);
const definitions = { ...platform.$defs };
for (const [name, schema] of Object.entries(document.components.schemas)) {
    const normalized = JSON.stringify(schema)
        .replaceAll("#/components/schemas/", "#/$defs/api_")
        .replaceAll("../schemas/platform-v1.schema.json#/$defs/", "#/$defs/");
    definitions["api_" + name] = JSON.parse(normalized);
}
await writeGenerated(
    "validation.generated.json",
    JSON.stringify(
        {
            $schema: "https://json-schema.org/draft/2020-12/schema",
            $id: "https://veriq.invalid/desktop-inputs",
            $defs: definitions,
        },
        null,
        4,
    ) + "\n",
);
