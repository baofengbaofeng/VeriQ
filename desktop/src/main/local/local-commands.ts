import { object } from "../../shared/ipc-payload";
import { parseLocalRetentionCommand } from "../../shared/retention-policy";

interface LocalCommandHost {
    sourceWorkbench: boolean;
    confirm(message: string): Promise<boolean>;
    ensureAgent(): Promise<void>;
    call(command: Record<string, unknown>): Promise<unknown>;
}

/**
 * 本机命令白名单是 renderer 到后台之间的第二道有限能力边界，不能把后台内部的停止、证据导出或查看器保活命令原样透传；主
 * 进程先处理必须原生确认的业务动作，再连接固定档案的 Agent。
 * 输入先限制为普通对象，不能以数组或异常原型模拟操作信封。
 * operation 必须是明确列举的业务名，不接受命令行程序名。
 * 后台还会逐项核验参数，因此这个白名单不替代 Node 的校验。
 * 清理缓存可能删除离线可用资源，必须先向用户展示影响。
 * 解绑撤销的是设备身份，不等同普通员工登出。
 * 原生确认取消时不会先向后台发送删除或解绑命令。
 * 运行参数中的环境覆盖再次用有限路由解析器校验。
 * 确认内容包含实际覆盖 URL，使用户知道业务请求和凭证将发向哪里。
 * 空覆盖对象沿用签名环境，不弹出没有实际变化的确认。
 * 已经确认的覆盖值仍由 Node 校验，并由 Runtime 标记 dirty。
 * 本方法不接受本机任意文件、目录或 executable 参数。
 * 后台未启动时调用受控 ensureAgent，不能由页面选择另一套 Node。
 * 最终只转交这个经过白名单和必要原生授权的命令对象。
 * 回执错误直接返回给页面，不自动重放可能已产生副作用的请求。
 * 正在准备执行的取消使用独立 startupId，真实 Run 取消仍使用 RunID。
 */
export async function runLocalCommand(input: unknown, host: LocalCommandHost) {
    if (host.sourceWorkbench) throw new Error("INSTALLED_RUNTIME_REQUIRED");
    const command = object(input);
    const allowed = [
        "status",
        "select",
        "doctor",
        "enroll",
        "pollEnrollment",
        "device",
        "unbind",
        "trust",
        "readResource",
        "bundlePage",
        "historyPage",
        "runPage",
        "auditPage",
        "reportHeader",
        "casesPage",
        "reportDisplay",
        "artifactPage",
        "reportEvents",
        "source",
        "credentials",
        "setCredential",
        "removeCredential",
        "cancel",
        "onlineStart",
        "onlineStop",
        "migrateCredentials",
        "recoverCredentialInitialization",
        "clearBundle",
        "pruneCache",
        "recover",
    ];
    if (typeof command.operation !== "string" || !allowed.includes(command.operation))
        throw new Error("IPC_OPERATION_DENIED");
    if (
        ["clearBundle", "unbind"].includes(command.operation) &&
        !(await host.confirm("此操作会移除本机资源或设备绑定。继续？ / Remove local data or device binding?"))
    )
        throw new Error("USER_CANCELLED");
    /**
     * 保留期清理在确认前展示本次实际工作区和全部有限预算，拒绝 renderer 路径或隐藏字段；用户取消不会发送后台清理，确认
     * 之后仍必须由 Agent 核对当前空间、独占空闲和持久停止历史，不能把对话框当成文件授权。
     */
    if (command.operation === "pruneCache") {
        const policy = parseLocalRetentionCommand(command);
        if (
            !(await host.confirm(
                `清理工作区 ${policy.workspaceId} 的过期本机材料？成功/失败原始证据 ` +
                    `${policy.rawSuccessDays}/${policy.rawFailureDays}` +
                    ` 天，元数据 ${policy.metadataDays} 天，未访问包 ${policy.bundleDays} 天，` +
                    `每批 ${policy.batchSize}` +
                    "。未回传、活动和未知占用保留。关闭界面不保证撤销。 / " +
                    "Retire expired local data? Successful/failed raw evidence " +
                    `${policy.rawSuccessDays}/${policy.rawFailureDays} days, metadata ${policy.metadataDays}` +
                    ` days, unused packages ${policy.bundleDays} days, batch ${policy.batchSize}` +
                    `. Pending uploads and unconfirmed ownership remain protected. Closing UI does not guarantee ca` +
                    `ncellation.`,
            ))
        )
            throw new Error("USER_CANCELLED");
    }
    await host.ensureAgent();
    return host.call(command);
}
