import { dialog, type BrowserWindow } from "electron";
import { copyFile, readFile, writeFile } from "node:fs/promises";
import { dirname, extname, join } from "node:path";
import { privateDirectory } from "@veriq/runtime/private-files";
import type { DesktopAgentClient } from "../../agent/client";
import { object } from "../../shared/ipc-payload";
import type { HostSession } from "../auth/session";
import { withArtifactExport } from "./artifact-export";
import { openNativeImage } from "./image-window";
import { openNativeTrace } from "./trace-window";

interface ArtifactHost {
    sourceWorkbench: boolean;
    profile: string;
    confirm(message: string): Promise<boolean>;
    client: DesktopAgentClient;
    currentHost(): HostSession;
    currentWindow(): BrowserWindow | undefined;
}

/**
 * 原始证据操作统一先取得当前用户的原生确认，再分别走本机已拥有报告或云端当前权限的读取路径；renderer 只能提交有限标识
 * 与动作，不能提交下载 URL、目标文件路径或可执行命令。
 * local 标志必须是真布尔值，不能用字符串真值选择授权路径。
 * action 只允许保存、Trace 查看和截图预览。
 * Run、Attempt 和制品标识先检查 UUID 形态，再交给实际存储做归属核验。
 * 确认框说明原始证据可能包含业务凭证，用户可以在读取前取消。
 * 取消确认不生成临时导出文件，也不打开外部应用。
 * 本机读取由 Agent 根据选定 Workspace 和 Run、Attempt、artifact 关系核验。
 * 主进程传给 Agent 的 authorized 只来自这里完成的确认，renderer 无该内部命令。
 * 本机 Trace 请求返回的是私有查看器能力，不把 Trace 字节交给业务 renderer。
 * 普通本机导出返回的路径必须直接属于当前档案的 exports 目录。
 * 主进程拒绝后台返回的其它目录，即使路径看起来是有效文件。
 * 云端读取要求当前 HostSession 已选择经过成员校验的 Workspace。
 * 云端描述与字节均由当前员工权限读取，设备下载令牌不能替代它。
 * HostSession 会校验制品大小与摘要，避免描述和下载内容不一致。
 * 每次云端导出使用随机 UUID 文件名，避免覆盖已有用户文件。
 * wx 创建标志拒绝同名已有文件，新文件权限限制为当前用户。
 * 扩展名由服务端制品种类选择，不能由 renderer 自行指定可执行后缀。
 * Trace 动作只接受 TRACE 制品，不把其它内容交给官方查看器。
 * 云端 Trace 只通过固定 exports UUID 交给后台，后台不接受任意源路径。
 * ready 回调之前官方查看器已经复制到自己的私有目录，本次 exports 源副本随后即可回收。
 * 窗口启动失败和错误制品类型同样进入清理，查看器自身仍由既定关闭流程停止。
 * 查看器结束后由对应后台任务回收其独立副本，原始云端证据不被删除。
 * 截图动作只接受 SCREENSHOT 制品，解码还由 nativeImage 独立验证。
 * 截图窗口使用已解码 PNG 数据，因此显示完成不再依赖临时文件继续存在。
 * 保存动作由原生文件选择器决定用户目标目录，页面不能指定覆盖目的地。
 * 取消保存对话框不会复制文件，但仍清理本次临时副本。
 * 保存失败同样进入 finally，不能把凭证明文导出永久遗留在缓存目录。
 * 临时清理只删除此操作生成的 source，不删除报告库中的原始证据。
 * 文件复制不把证据加入应用静态发布目录，也不改变证据访问权限。
 * 截图预览不再调用系统默认浏览器，避免不可观察的外部查看进程与副本寿命。
 * 当前原始证据大小上限由 Runtime 和 HostSession 保持，窗口不提供无界文件浏览。
 */
export async function openArtifact(
    input: unknown,
    { sourceWorkbench, profile, confirm, client, currentHost, currentWindow }: ArtifactHost,
) {
    if (sourceWorkbench) throw new Error("INSTALLED_RUNTIME_REQUIRED");
    const value = object(input, ["local", "runId", "attemptId", "artifactId", "action"]);
    if (
        typeof value.local !== "boolean" ||
        !["save", "trace", "preview"].includes(String(value.action)) ||
        ![value.runId, value.attemptId, value.artifactId].every(
            (id) => typeof id === "string" && /^[0-9a-f-]{36}$/i.test(id),
        )
    )
        throw new Error("IPC_PAYLOAD_INVALID");
    if (
        !(await confirm(
            "原始证据可能包含业务凭证。仅在你有权限时保存或查看。 / Raw evidence may contain credentials. Continue?",
        ))
    )
        return;
    let source: string;
    let kind = "";
    let trace: (() => Promise<void>) | undefined;
    if (value.local) {
        const result = object(
            await client.call({
                operation: "nativeArtifact",
                runId: value.runId,
                attemptId: value.attemptId,
                artifactId: value.artifactId,
                action: value.action,
                authorized: true,
            }),
        );
        if (value.action === "trace") {
            await openNativeTrace(client, result);
            return;
        }
        if (typeof result.path !== "string" || dirname(result.path) !== join(profile, "exports"))
            throw new Error("ARTIFACT_PATH_INVALID");
        source = result.path;
        kind = String(result.kind);
    } else {
        const host = currentHost();
        if (!host.workspace) throw new Error("WORKSPACE_SCOPE_MISMATCH");
        const result = await host.artifact(host.workspace.id, String(value.attemptId), String(value.artifactId));
        kind = result.artifact.kind;
        const exportId = crypto.randomUUID();
        await privateDirectory(join(profile, "exports"));
        source = join(
            profile,
            "exports",
            `${exportId}.${kind === "TRACE" ? "zip" : kind === "SCREENSHOT" ? "png" : "bin"}`,
        );
        await writeFile(source, result.bytes, { mode: 0o600, flag: "wx" });
        if (value.action === "trace")
            trace = async () => {
                if (kind !== "TRACE") throw new Error("TRACE_REQUIRED");
                await openNativeTrace(client, await client.call({ operation: "nativeTraceExport", exportId }));
            };
    }
    return withArtifactExport(source, async () => {
        if (trace) {
            await trace();
            return;
        }
        if (value.action === "preview") {
            if (kind !== "SCREENSHOT") throw new Error("SCREENSHOT_REQUIRED");
            await openNativeImage(await readFile(source));
            return;
        }
        const destination = await dialog.showSaveDialog(currentWindow()!, {
            defaultPath: `veriq-evidence-${value.artifactId}${extname(source)}`,
        });
        if (!destination.canceled && destination.filePath) await copyFile(source, destination.filePath);
    });
}
