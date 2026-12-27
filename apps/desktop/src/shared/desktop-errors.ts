import { credentialGuidance } from "./credential-status";

const guidance: Record<string, readonly [string, string]> = {
    INVALID_ISSUER: [
        "签发者信息无效，请核对密钥格式和 SHA-256 指纹。",
        "Invalid issuer. Check the key format and SHA-256 fingerprint.",
    ],
    ISSUER_NOT_TRUSTED: [
        "请核对签发者、密钥指纹、修订号和当前设备。已吊销的密钥不能重新启用。",
        "Check the issuer, fingerprint, revision and device. Revoked keys cannot be trusted again.",
    ],
    DRAFT_CONFLICT: ["草稿已在其他窗口更改，请复制为新草稿。", "Draft changed elsewhere. Save a copy as a new draft."],
    DRAFT_SAVE_FAILED: [
        "无法写入本机草稿。请检查存储空间并复制为新草稿。",
        "Local draft could not be saved. Check available storage and save a copy.",
    ],
    RECORDING_EXPORT_FAILED: [
        "没有待保存的草稿更改。脚本导出未确认，请检查本机文件。",
        "No draft changes are pending. Script export is unconfirmed. Check local files.",
    ],
    INVALID_RECORDING_DRAFT: [
        "这份本机草稿的数据不完整。原记录已保留，可以打开其他草稿。",
        "This local draft contains incomplete data. Its original record is retained. You can open another draft.",
    ],
    INSTALLED_RUNTIME_REQUIRED: [
        "此功能需要已安装的本机 Runtime。",
        "This feature requires an installed local Runtime.",
    ],
    CONTROL_ORIGIN_INVALID: [
        "请输入 HTTPS 服务端地址或本机回环地址，不含路径、账号或参数。",
        "Use an HTTPS or loopback origin without a path, credentials or query.",
    ],
    PROXY_INVALID: [
        "请输入不含账号和密码的 HTTP(S) 代理地址及端口。",
        "Use an HTTP(S) proxy with a port and no credentials.",
    ],
    SOURCE_WORKBENCH_LOCAL_ONLY: [
        "源码工作台只能直连开发启动器指定的本机平台。",
        "The source workbench connects only to the local platform selected by its launcher.",
    ],
    OAUTH_NOT_CONFIGURED: [
        "平台尚未配置桌面 OAuth 登录，请联系管理员。",
        "Desktop OAuth is not configured. Contact your administrator.",
    ],
    OAUTH_SIGN_IN_REQUIRED: [
        "员工授权已结束，请使用浏览器重新登录。",
        "Employee authorization has ended. Sign in with your browser.",
    ],
    LOGIN_BUSY: [
        "已有登录请求。请在浏览器中完成授权，或先取消当前请求。",
        "Sign-in is already in progress. Finish authorization in your browser or cancel the current request.",
    ],
    LOGIN_TIMEOUT: ["浏览器授权已超时。请重新登录。", "Browser authorization expired. Start sign-in again."],
    LOGIN_CANCELLED: ["已取消浏览器登录。", "Browser sign-in was cancelled."],
    OAUTH_CANCELLED: ["已取消浏览器登录。", "Browser sign-in was cancelled."],
    OAUTH_AUTHORIZATION_FAILED: [
        "浏览器授权未完成，请重试或联系管理员。",
        "Browser authorization did not complete. Retry or contact your administrator.",
    ],
    OAUTH_REVOCATION_UNCONFIRMED: [
        "本机登录已清理，上游撤销尚未确认。",
        "Local sign-in was cleared; upstream revocation is unconfirmed.",
    ],
    USER_CANCELLED: ["已取消，尚未发送需要确认的操作。", "Cancelled before the protected request was sent."],
    ENROLLMENT_DENIED: [
        "绑定请求无效或已过期。请核对设备、工作区和管理权限，再申请新代码。",
        "The enrollment request is invalid or expired. " +
            "Check the device, workspace and management permissions, then request a new code.",
    ],
    DEVICE_STORAGE_UNAVAILABLE: [
        "无法访问设备的私有存储。请检查系统密钥库或联系管理员核对本机凭据配置。",
        "Private device storage is unavailable. " +
            "Check the system key store or ask an administrator to review local credential settings.",
    ],
    DEVICE_REVOCATION_UNCONFIRMED: [
        "设备撤销尚未确认。请管理员先在工作区核对设备状态。",
        "Device revocation is unconfirmed. Ask an administrator to check the device in this workspace first.",
    ],
    AGENT_SCOPE_DENIED: [
        "请核对登录账号、当前工作区和设备管理权限。再次操作前请先刷新状态。",
        "Check the signed-in account, current workspace and device management permissions. " +
            "Refresh status before resubmitting.",
    ],
    AGENT_START_FAILED: [
        "后台启动未确认。请先刷新设备状态，再检查运行环境和设备凭据。",
        "Agent startup is unconfirmed. Refresh device status and check the runtime and device credentials.",
    ],
    AGENT_INVALID: [
        "后台回执无效，无法确认操作结果。请先刷新状态，避免重复提交。",
        "Invalid Agent response. Check the current state before submitting again.",
    ],
    AGENT_REJECTED: [
        "后台处理请求失败。部分更改可能已生效，请先刷新并核对状态。",
        "Agent processing failed. Some changes may have taken effect. Refresh and check the current state.",
    ],
    AGENT_OFFLINE: [
        "无法连接本机后台，请检查运行状态后重试。",
        "Could not reach the local Agent. Check its status before trying again.",
    ],
    RECORDING_SELECTED_ROWS_CHANGED: [
        "请选择 1 至 100 个不同的有效数据行，或使用不超过 100 行的静态数据集。",
        "Choose 1–100 distinct valid rows or a static dataset with at most 100 rows.",
    ],
    AGENT_RESULT_UNKNOWN: [
        "无法确认操作结果。请先刷新并核对任务状态，避免重复提交。",
        "The operation result is unconfirmed. Refresh and check the task state before submitting again.",
    ],
    AGENT_STOP_UNCONFIRMED: [
        "无法确认任务已安全停止。请核对隔离槽位和待上传记录，暂缓升级或解绑。",
        "Safe shutdown is unconfirmed. Check quarantined slots and pending uploads before upgrading or unbinding.",
    ],
    HOST_BUSY: [
        "桌面端正在处理设备操作，请稍后刷新状态。",
        "A device operation is in progress. Refresh the status shortly.",
    ],
    AGENT_BUSY: [
        "后台正在准备、执行或处理其它变更，请等待完成后重试。",
        "Agent is preparing, running or changing state. Wait for completion before retrying.",
    ],
    AGENT_STOPPED: [
        "后台已停止。重新打开工作台或明确发起需要后台的操作。",
        "Agent is stopped. Reopen the workspace or explicitly request an Agent operation.",
    ],
    AGENT_UNAVAILABLE: [
        "无法连接本机后台，请检查诊断或重新打开工作台。",
        "Local Agent is unavailable. Inspect diagnostics or reopen the workspace.",
    ],
    AGENT_REQUEST_TIMEOUT: [
        "后台请求超时，结果未确认；请刷新状态，不要假定操作已回滚。",
        "Agent request timed out and its result is unconfirmed. Refresh status; rollback is not guaranteed.",
    ],
    RUNTIME_STORAGE_LOW: [
        "磁盘空间不足，领取已暂停。请检查可用空间或联系管理员。",
        "Insufficient disk space; claiming is paused. Check free space or contact an administrator.",
    ],
    RUNTIME_STORAGE_UNAVAILABLE: [
        "无法确认磁盘可用空间，领取已暂停。请联系管理员核对存储卷。",
        "Disk capacity could not be verified; claiming is paused. Ask an administrator to check the storage volumes.",
    ],
    RUNTIME_SCRATCH_CLEANUP_PENDING: [
        "暂存未自动清理，需管理员核对。请先停止后台，再确认目录归属并保留所需证据。",
        "Scratch was retained; ask an administrator to stop the Agent, verify ownership and keep required evidence.",
    ],
    LOCAL_RETENTION_INPUT_INVALID: [
        "请填写有效保留天数和批量上限。天数为1至3650，批量为1至100。",
        "Enter retention days from 1 to 3650 and a batch limit from 1 to 100.",
    ],
    LOCAL_RETENTION_POLICY_INVALID: [
        "保留期策略不在支持范围，请核对天数和批量。",
        "The retention policy is outside the supported range. Check days and batch size.",
    ],
    LOCAL_RETENTION_ACTIVE: [
        "仍有本机执行占用，清理被拒绝；请先停止或恢复该执行。",
        "Local execution ownership remains. Cleanup was refused; stop or recover the run first.",
    ],
    LOCAL_RETENTION_UNKNOWN_PROCESS: [
        "存在无法证明已停止的本机进程，请先完成恢复。",
        "A local process has no confirmed stop proof. Recover it before cleanup.",
    ],
    LOCAL_RETENTION_CLOCK_ROLLBACK: [
        "系统时间早于已保存的维护时间，请核对系统时钟后重试。",
        "System time is earlier than the saved maintenance clock. Correct the clock before retrying.",
    ],
    LOCAL_RETENTION_CATALOG_INVALID: [
        "本机缓存索引不完整或损坏，请保留档案并检查诊断。",
        "The local cache catalog is incomplete or damaged. Preserve the profile and inspect diagnostics.",
    ],
    LOCAL_RUN_RETIRED: [
        "这条本机历史已按保留策略退休，不能继续读取其报告正文。",
        "This local run was retired by retention policy; its report body is unavailable.",
    ],
    LOCAL_WORKSPACE_UNAVAILABLE: ["请先选择一个可访问的本机工作区。", "Choose an accessible local workspace first."],
    BUNDLE_WORKSPACE_MISMATCH: [
        "资源包不属于当前本机工作区，请重新选择。",
        "This package is not in the current local workspace. Select it again.",
    ],
    LOCAL_CACHE_MAINTENANCE_BUSY: [
        "本机资源正在读取或清理，请等待完成再试。",
        "Local resources are being read or cleaned. Wait for completion before retrying.",
    ],
    LOCAL_RETENTION_WORKSPACE_MISMATCH: [
        "本机工作区已变化，请核对当前选择后重新发起清理。",
        "The local workspace changed. Check the current selection before starting cleanup again.",
    ],
    DESKTOP_UPDATE_BUSY: [
        "仍有活动执行、准备、在线领取或另一个更新，请先结束这些操作。",
        "Execution, preparation, online polling or another update is active. Finish it first.",
    ],
    VAULT_RUNTIME_RECOVERY_REQUIRED: [
        "存在未知或未确认停止的执行，请先完成恢复；本次维护未获空闲授权。",
        "Execution stop is unknown or unconfirmed. Recover it first; idle maintenance was not authorized.",
    ],
    UPDATE_VERIFICATION_FAILED: [
        "桌面包校验失败。请核对平台和文件名，并确保 .tar.gz 包与对应的 .sha256 和 .sig 文件在同一目录。",
        "Check the platform and file name. Keep the .tar.gz desktop archive and its .sha256 and .sig files together.",
    ],
    UPDATE_SAME_VERSION: [
        "所选桌面包与当前版本相同。请选择其他版本的签名包。",
        "This archive matches the current version. Choose a signed archive for a different version.",
    ],
    DESKTOP_LOGIN_ITEM_UNCONFIRMED: [
        "系统未确认登录启动设置，请在操作系统设置中检查。",
        "The operating system did not confirm the login item change. Check system settings.",
    ],
    DESKTOP_PACKAGED_UPDATE_REQUIRED: [
        "请联系管理员为桌面端配置可信的更新公钥，重启后再试。",
        "Ask your administrator to configure the trusted update public key, then restart the desktop and try again.",
    ],
};

/**
 * A desktop exception may carry a stable error code directly or include an Error prefix. Extraction accepts only the
 * agreed fixed trailing format.
 */
export function desktopErrorCode(failure: unknown): string {
    const message = failure instanceof Error ? failure.message : typeof failure === "string" ? failure : "";
    const direct = /^[A-Z][A-Z0-9_]{2,100}(?![\s\S])/.test(message) ? message : undefined;
    const wrapped = /(?:^|: )Error: ([A-Z][A-Z0-9_]{2,100})(?![\s\S])/.exec(message)?.[1];
    return direct ?? wrapped ?? "DESKTOP_OPERATION_FAILED";
}

/**
 * Desktop error messages look up Chinese and English guidance by stable error code, retain the machine code for
 * diagnostics, and avoid showing directories, stacks, or raw system text.
 */
export function desktopErrorMessage(failure: unknown, language: "zh" | "en"): string {
    const code = desktopErrorCode(failure);
    if (Object.hasOwn(credentialGuidance, code))
        return `${credentialGuidance[code as keyof typeof credentialGuidance][language === "zh" ? 0 : 1]} (${code})`;
    const known = guidance[code];
    const fallback =
        language === "zh"
            ? "操作未确认完成。请刷新状态或查看诊断；关闭界面不代表已经撤销或回滚。"
            : "Completion is unconfirmed. Refresh status or inspect diagnostics; closing the UI does not prove cance" +
              "llation or rollback.";
    return `${known?.[language === "zh" ? 0 : 1] ?? fallback} (${code})`;
}

const stateLabels = new Map<string, readonly [string, string]>([
    ["RUNNING", ["执行中", "Running"]],
    ["PREPARING", ["准备中", "Preparing"]],
    ["QUARANTINED", ["隔离，需恢复", "Quarantined, recovery required"]],
    ["FINISHED", ["执行结束", "Finished"]],
    ["CANCELLED", ["已取消", "Cancelled"]],
    ["RETIRED", ["已退休", "Retired"]],
    ["PENDING", ["等待处理", "Pending"]],
    ["COMPLETE", ["已完成", "Complete"]],
    ["FAILED", ["失败", "Failed"]],
    ["PASSED", ["通过", "Passed"]],
    ["UNSTABLE", ["重试后通过", "Unstable"]],
]);

/**
 * Translates known state codes while preserving new protocol values for diagnostics.
 * Raw exceptions follow the separate error mapper that strips host details.
 */
export function desktopStateLabel(state: string, language: "zh" | "en"): string {
    return stateLabels.get(state)?.[language === "zh" ? 0 : 1] ?? state;
}
