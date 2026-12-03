/**
 * 桌面控件只将有限产品枚举映射为当前语言，提交值仍保持原契约；未知值原样保留，避免猜测设备已在线或获信任。
 */
export function desktopEnumLabel(value: string, language: "zh" | "en"): string {
    const labels: Record<string, readonly [string, string]> = {
        PENDING: ["等待处理", "Pending"],
        ONLINE: ["在线", "Online"],
        OFFLINE: ["离线", "Offline"],
        REVOKED: ["已吊销", "Revoked"],
        MANAGED: ["受管理", "Managed"],
        USER_REGISTERED: ["用户登记", "User registered"],
        OWNER: ["所有者", "Owner"],
        ADMIN: ["管理员", "Administrator"],
        EDITOR: ["编辑者", "Editor"],
        EXECUTOR: ["执行者", "Executor"],
        VIEWER: ["查看者", "Viewer"],
        READ: ["只读用例", "Read case"],
        WRITE: ["写入用例", "Write case"],
        QUEUE: ["排队", "Queue"],
        SKIP: ["跳过", "Skip"],
        REJECT: ["拒绝", "Reject"],
    };
    return labels[value]?.[language === "zh" ? 0 : 1] ?? value;
}
