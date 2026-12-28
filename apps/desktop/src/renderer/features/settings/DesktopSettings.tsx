import { Concurrency } from "../agent/Concurrency";
import { useId, useRef, useState, type ReactNode } from "react";
import {
    DesktopSettingsSections,
    DesktopOriginField,
    DesktopDiagnostics,
    Button,
    FormDialog,
    tx,
    useAppLocale,
} from "@veriq/web/desktop";
import type { DesktopState, LocalOperation } from "../../../shared/bridge";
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
    const [origin, setOrigin] = useState(state.origin);
    const [proxy, setProxy] = useState(state.proxy ?? "");
    const proxyHint = useId();
    const [issuer, setIssuer] = useState("");
    const [fingerprint, setFingerprint] = useState("");
    const [invalid, setInvalid] = useState<"issuer" | "fingerprint">();
    const issuerField = useRef<HTMLTextAreaElement>(null);
    const fingerprintField = useRef<HTMLInputElement>(null);
    const [diagnostics, setDiagnostics] = useState<unknown>();
    const [section, setSection] = useState("connection");
    const { agent, sourceWorkbench } = state;
    const sections: [string, string][] = [
        ["connection", label("连接", "Connection")],
        ["diagnostics", label("诊断", "Diagnostics")],
    ];
    if (!sourceWorkbench) sections.push(["trust", label("签发者信任", "Issuer trust")]);
    if (workspace) sections.push(["workspace", label("工作区", "Workspace")]);
    sections.push(["concurrency", label("并发与资源", "Concurrency & resources")]);
    // A host refresh can remove the current section while this dialog still owns a connection draft.
    if (!sections.some(([key]) => key === section)) setSection("connection");
    const scope =
        state.user && state.workspace && agent?.device?.workspaceId === state.workspace.id
            ? { user: state.user.user.id, workspace: state.workspace.id, device: agent.device.id }
            : undefined;
    const changed = origin.trim() !== state.origin || proxy.trim() !== (state.proxy ?? "");
    const options = state.sourceOrigins ?? [state.origin];
    const run = (operation: "doctor" | "recover" | "migrateCredentials" | "recoverCredentialInitialization") =>
        void action(async () => {
            setDiagnostics(undefined);
            setDiagnostics(await bridge.local({ operation }));
        });

    // Catch paste mistakes before showing progress. The host verifies the keys, binding and revision.
    function trustIssuer() {
        let parsed: Extract<LocalOperation, { operation: "trust" }>["issuer"] | undefined;
        try {
            parsed = JSON.parse(issuer);
        } catch {
            parsed = undefined;
        }
        if (
            typeof parsed?.issuerId !== "string" ||
            !parsed.issuerId.trim() ||
            !Number.isSafeInteger(parsed.revision) ||
            parsed.revision < 1 ||
            !Array.isArray(parsed.keys) ||
            !parsed.keys.length
        ) {
            setInvalid("issuer");
            issuerField.current?.focus();
            return;
        }
        if (!/^[a-f0-9]{64}$/.test(fingerprint)) {
            setInvalid("fingerprint");
            fingerprintField.current?.focus();
            return;
        }
        void action(() => bridge.local({ operation: "trust", issuer: parsed, fingerprint }));
    }
    return (
        <FormDialog
            open
            title={tx("Desktop settings")}
            description={label("管理服务端连接和本机诊断。", "Manage the server connection and local diagnostics.")}
            onOpenChange={(open) => {
                if (!open) close();
            }}
            busy={busy}
            size={workspace ? "extra-wide" : "wide"}
            className="desktop-settings"
        >
            <DesktopSettingsSections sections={sections} section={section} busy={busy} onChange={setSection}>
                <DesktopHelp article="settings-diagnostics" iconOnly />
            </DesktopSettingsSections>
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
                <DesktopOriginField
                    value={origin}
                    onChange={setOrigin}
                    options={sourceWorkbench ? options : undefined}
                />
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
                                aria-describedby={proxyHint}
                                value={proxy}
                                placeholder="http://proxy.example:8080"
                                onChange={(event) => setProxy(event.target.value)}
                            />
                        </label>
                        <small id={proxyHint}>
                            {label(
                                "留空使用系统代理。HTTPS 使用系统信任库验证证书。",
                                "Leave blank to use the system proxy. HTTPS verifies certificates using the " +
                                    "system trust store.",
                            )}
                        </small>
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
                <section
                    className="desktop-settings-content"
                    aria-label={label("诊断", "Diagnostics")}
                    onFocus={(event) => event.target.scrollIntoView({ block: "nearest", inline: "nearest" })}
                >
                    <div className="desktop-diagnostics-heading">
                        <strong>VeriQ {state.version}</strong>
                        <Button tone="secondary" onClick={() => void action(() => bridge.directory())}>
                            {label("打开资源目录", "Open resource directory")}
                        </Button>
                    </div>
                    {state.diagnostics && <DesktopDiagnostics entries={state.diagnostics} />}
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
                                        "暂停接单并排空任务，处理未知或隔离的进程。" +
                                            "选择桌面包（.tar.gz），并将对应的 .sha256 和 .sig 文件放在同一目录。" +
                                            "卸载默认保留配置、凭据与历史。",
                                        "Pause intake, drain tasks and resolve unknown or quarantined processes. " +
                                            "Select the .tar.gz desktop archive with its .sha256 " +
                                            "and .sig files beside it. " +
                                            "Uninstall keeps settings, credentials and history by default.",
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
                </section>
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
                        <textarea
                            ref={issuerField}
                            required
                            aria-invalid={invalid === "issuer" || undefined}
                            aria-describedby="issuer-help"
                            value={issuer}
                            onChange={(event) => {
                                setIssuer(event.target.value);
                                if (invalid === "issuer") setInvalid(undefined);
                            }}
                        />
                    </label>
                    <small id="issuer-help">
                        {invalid === "issuer" && (
                            <span role="alert">
                                {label("请输入有效的公钥 JSON 对象。", "Enter a valid public issuer JSON object. ")}
                            </span>
                        )}
                        {label(
                            "粘贴管理员提供的完整公钥 JSON，不要填写私钥。",
                            "Paste the complete public issuer JSON supplied by your administrator. " +
                                "Never enter a private key.",
                        )}
                    </small>
                    <label>
                        <span className="field-required" aria-hidden="true">
                            *
                        </span>
                        {label("已核对的 SHA256 指纹", "Verified fingerprint")}
                        <input
                            ref={fingerprintField}
                            required
                            aria-invalid={invalid === "fingerprint" || undefined}
                            aria-describedby="fingerprint-help"
                            value={fingerprint}
                            onChange={(event) => {
                                setFingerprint(event.target.value);
                                if (invalid === "fingerprint") setInvalid(undefined);
                            }}
                        />
                    </label>
                    <small id="fingerprint-help">
                        {invalid === "fingerprint" && (
                            <span role="alert">
                                {label("指纹需要 64 位小写十六进制字符。", "Use 64 lowercase hexadecimal characters. ")}
                            </span>
                        )}
                        {label(
                            "填写通过独立渠道核对过的 SHA256 指纹。",
                            "Enter the SHA256 fingerprint verified through a separate channel.",
                        )}
                    </small>
                    <div className="desktop-settings-actions">
                        <Button disabled={busy || !issuer.trim() || !fingerprint.trim()} onClick={trustIssuer}>
                            {label("建立信任", "Trust issuer")}
                        </Button>
                    </div>
                </div>
            )}
            {section === "workspace" && workspace}
            {section === "concurrency" && <Concurrency scope={scope} settings />}
        </FormDialog>
    );
}
