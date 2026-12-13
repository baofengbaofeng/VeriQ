import { useId, useState, type ReactNode } from "react";
import { Button, FormDialog, tx, useAppLocale } from "@veriq/web/desktop";
import type { DesktopState } from "../../../shared/bridge";
import { DesktopHelp } from "../help/DesktopHelp";
import { RetentionPanel } from "./RetentionPanel";

type SettingsProps = {
    state: DesktopState;
    busy: boolean;
    action: (work: () => Promise<unknown>) => Promise<void>;
    close: () => void;
    clear: () => Promise<void>;
    workspace: ReactNode;
};

const bridge = window.veriq;

/**
 * The host owns applied values. Drafts live only for this dialog and survive failed submissions.
 */
export function DesktopSettings({ state, busy, action, close, clear, workspace }: SettingsProps) {
    const { language } = useAppLocale();
    const label = (zh: string, en: string) => (language === "zh" ? zh : en);
    const originId = useId();
    const [origin, setOrigin] = useState(state.origin);
    const [proxy, setProxy] = useState(state.proxy ?? "");
    const [issuer, setIssuer] = useState("");
    const [fingerprint, setFingerprint] = useState("");
    const [diagnostics, setDiagnostics] = useState<unknown>();
    const [section, setSection] = useState("connection");
    const { agent, sourceWorkbench } = state;
    const sections: [string, string][] = [
        ["connection", label("连接", "Connection")],
        ["diagnostics", label("诊断", "Diagnostics")],
    ];
    if (!sourceWorkbench) sections.push(["trust", label("签发者信任", "Issuer trust")]);
    if (workspace) sections.push(["workspace", label("工作区", "Workspace")]);
    const changed = origin.trim() !== state.origin || proxy.trim() !== (state.proxy ?? "");
    const options = state.sourceOrigins ?? [state.origin];
    const run = (operation: "doctor" | "recover" | "migrateCredentials" | "recoverCredentialInitialization") =>
        void action(async () => setDiagnostics(await bridge.local({ operation })));
    return (
        <FormDialog
            open
            title={tx("Desktop settings")}
            description={label("管理服务端连接和本机诊断。", "Manage the server connection and local diagnostics.")}
            onOpenChange={(open) => {
                if (!open) close();
            }}
            busy={busy}
            size={section === "workspace" ? "extra-wide" : "large"}
            className="desktop-settings"
        >
            <div className="desktop-settings-sections">
                {sections.map(([key, title]) => (
                    <Button
                        key={key}
                        tone="ghost"
                        aria-pressed={section === key}
                        disabled={busy}
                        onClick={() => setSection(key)}
                    >
                        {title}
                    </Button>
                ))}
                <DesktopHelp article="settings-diagnostics" iconOnly />
            </div>
            <form
                hidden={section !== "connection"}
                className="desktop-settings-content"
                onSubmit={(event) => {
                    event.preventDefault();
                    if (!changed || busy || !origin.trim()) return;
                    void action(async () => {
                        await bridge.configure(origin.trim(), proxy.trim());
                        await clear();
                        close();
                    });
                }}
            >
                <label htmlFor={originId}>
                    <span className="field-required" aria-hidden="true">
                        *
                    </span>
                    {label("服务端地址", "Server origin")}
                    {sourceWorkbench ? (
                        <select
                            id={originId}
                            required
                            value={origin}
                            onChange={(event) => setOrigin(event.target.value)}
                        >
                            {options.map((value) => (
                                <option key={value} value={value}>
                                    {value}
                                </option>
                            ))}
                        </select>
                    ) : (
                        <input
                            id={originId}
                            required
                            type="url"
                            value={origin}
                            placeholder="https://veriq.example.com"
                            onChange={(event) => setOrigin(event.target.value)}
                        />
                    )}
                </label>
                {sourceWorkbench ? (
                    <p>
                        {label(
                            "源码版仅直连启动器指定的本机服务，重启后恢复默认地址。",
                            "The source build connects directly to local servers selected by the " +
                                "launcher. Restarting restores its default.",
                        )}
                    </p>
                ) : (
                    <>
                        <label>
                            {label("HTTP(S) 代理（可选）", "HTTP(S) proxy (optional)")}
                            <input
                                type="url"
                                value={proxy}
                                placeholder="http://proxy.example:8080"
                                onChange={(event) => setProxy(event.target.value)}
                            />
                        </label>
                        <p>
                            {label(
                                "留空使用系统代理。HTTPS 使用系统信任库验证证书。",
                                "Leave blank to use the system proxy. HTTPS verifies certificates using the " +
                                    "system trust store.",
                            )}
                        </p>
                    </>
                )}
                {state.user && changed && (
                    <p role="status">
                        {label(
                            "保存后将退出当前账号，请先保存草稿，再重新登录。",
                            "Saving signs you out. Save your drafts before switching servers.",
                        )}
                    </p>
                )}
                <div className="desktop-settings-actions">
                    <Button disabled={busy} tone="secondary" onClick={close}>
                        {label("取消", "Cancel")}
                    </Button>
                    <Button type="submit" disabled={busy || !changed || !origin.trim()}>
                        {label("保存", "Save")}
                    </Button>
                </div>
            </form>
            {section === "diagnostics" && (
                <div className="desktop-settings-content">
                    <strong>VeriQ {state.version}</strong>
                    {state.diagnostics && (
                        <dl>
                            {Object.entries(state.diagnostics).map(([key, value]) => (
                                <div key={key}>
                                    <dt>{key}</dt>
                                    <dd>{String(value)}</dd>
                                </div>
                            ))}
                        </dl>
                    )}
                    <Button tone="secondary" onClick={() => void action(() => bridge.directory())}>
                        {label("打开资源目录", "Open resource directory")}
                    </Button>
                    {!sourceWorkbench && (
                        <>
                            <p>
                                Node {agent?.node ?? "—"} · {label("离线浏览器", "Offline browser")}{" "}
                                {agent?.browser.version ?? "—"} {agent?.browser.source}
                            </p>
                            <p>
                                {label(
                                    "默认联网执行容量为全局 4、每个工作区 2。",
                                    "Default online capacity is 4 overall and 2 per workspace.",
                                )}
                            </p>
                            <div className="desktop-settings-actions">
                                <Button onClick={() => run("doctor")}>{label("运行自检", "Run diagnostics")}</Button>
                                <Button tone="secondary" onClick={() => run("recover")}>
                                    {label("恢复中断执行", "Recover interrupted run")}
                                </Button>
                            </div>
                            {diagnostics !== undefined && (
                                <pre data-testid="diagnostics">{JSON.stringify(diagnostics, null, 2)}</pre>
                            )}
                            <details>
                                <summary>{label("凭据与升级", "Credentials and updates")}</summary>
                                <p>
                                    {label(
                                        "先停止在线领取与执行。迁移会核验系统保险库和加密数据，再移除旧明文。" +
                                            "仅在初始化中断且没有凭据时恢复空保险库。",
                                        "Stop online polling and execution first. Migration verifies encrypted data " +
                                            "before removing legacy plaintext. Recover an empty vault only after " +
                                            "interrupted initialization without credentials.",
                                    )}
                                </p>
                                <Button tone="secondary" onClick={() => run("migrateCredentials")}>
                                    {label("迁移本机凭据", "Migrate local credentials")}
                                </Button>
                                <Button tone="secondary" onClick={() => run("recoverCredentialInitialization")}>
                                    {label("恢复空保险库初始化", "Recover empty vault initialization")}
                                </Button>
                                <p>
                                    {label(
                                        "升级前先恢复隔离或未知进程。卸载默认保留配置、凭据与历史。",
                                        "Recover quarantined or unknown processes before updating. Uninstall " +
                                            "retains settings, credentials and history.",
                                    )}
                                </p>
                                <Button tone="secondary" onClick={() => void action(() => bridge.installUpdate())}>
                                    {label("准备已验证升级或回滚", "Prepare verified update")}
                                </Button>
                            </details>
                            <RetentionPanel
                                workspaceId={agent?.workspaceId}
                                unavailable={!!(busy || agent?.active || agent?.preparing || agent?.online)}
                                onCompleted={clear}
                            />
                        </>
                    )}
                </div>
            )}
            {!sourceWorkbench && section === "trust" && (
                <div className="desktop-settings-content">
                    <p>
                        {label(
                            "HTTPS 绑定从已认证的平台刷新。本机 HTTP 开发环境需独立核对管理员提供的公钥指纹。",
                            "HTTPS refreshes trust from the authenticated platform. For local HTTP, " +
                                "independently verify the fingerprint provided by your administrator.",
                        )}
                    </p>
                    <label>
                        <span className="field-required" aria-hidden="true">
                            *
                        </span>
                        {label("公钥 JSON", "Public issuer JSON")}
                        <textarea required value={issuer} onChange={(event) => setIssuer(event.target.value)} />
                    </label>
                    <label>
                        <span className="field-required" aria-hidden="true">
                            *
                        </span>
                        {label("已核对的 SHA256 指纹", "Verified fingerprint")}
                        <input required value={fingerprint} onChange={(event) => setFingerprint(event.target.value)} />
                    </label>
                    <Button
                        disabled={busy || !issuer.trim() || !fingerprint.trim()}
                        onClick={() =>
                            void action(() =>
                                bridge.local({ operation: "trust", issuer: JSON.parse(issuer), fingerprint }),
                            )
                        }
                    >
                        {label("建立信任", "Trust issuer")}
                    </Button>
                </div>
            )}
            {section === "workspace" && workspace}
        </FormDialog>
    );
}
