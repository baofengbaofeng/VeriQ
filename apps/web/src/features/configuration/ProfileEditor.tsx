import { useEffect, useId, useRef, useState } from "react";
import { Button, Field, Input, Select, SelectItem, Textarea } from "../../components";
import { ApiError, request } from "../../transport/api";
import { type Entry, type Localize, fields, hydrate, keep, serialize } from "./profile-fields";
import { fieldLabel, hint } from "./profile-labels";

const base = "/admin/config";
type Context = { group: string; revision: string; t: Localize };
async function inspect(group: string, revision: string, reference?: string, signal?: AbortSignal) {
    if (reference === "disabled") return [];
    const data = await request<{ profile: unknown }>(
        base,
        "POST",
        {
            action: "inspect",
            group,
            expectedRevision: revision,
            reference: reference === "deployment" ? undefined : reference,
        },
        signal,
    );
    return Object.keys(data.profile as object).length ? hydrate(group, data.profile) : [];
}
function errorMessage(error: unknown, t: Localize) {
    if (error instanceof ApiError) {
        if (error.status === 409) return t("版本已变化，请刷新后重试", "The revision changed. Refresh and retry");
        if (error.status === 403) return t("当前账号没有此权限", "Permission denied");
        if (error.code === "CONFIG_NO_ENDPOINT")
            return t("当前配置没有可测试的地址", "These settings have no testable address");
        if (error.code === "CONFIG_DEPLOYMENT_MISSING") return t("未设置部署配置", "No deployment settings");
    }
    return t(
        "请检查必填项、格式和授权。目标地址变更后需重新填写凭据。",
        "Check required fields, formats and grants. Re-enter credentials after changing a destination.",
    );
}
type EditorProps = Context & { onValidated: (profile?: unknown) => void; disabled: boolean };
export function ProfileEditor({ group, revision, t, onValidated, disabled }: EditorProps) {
    const id = useId();
    const [items, setItems] = useState<Entry[]>([]);
    const index = 0;
    const [busy, setBusy] = useState(true);
    const [status, setStatus] = useState("");
    const [error, setError] = useState("");
    const [original, setOriginal] = useState<Entry[]>([]);
    const validation = useRef<AbortController | null>(null);
    useEffect(() => {
        const controller = new AbortController();
        void inspect(group, revision, undefined, controller.signal)
            .then((entries) => {
                if (controller.signal.aborted) return;
                setOriginal(entries);
                setItems(entries.length ? entries : hydrate(group, {}));
            })
            .catch((e) => {
                if (controller.signal.aborted) return;
                setError(errorMessage(e, t));
            })
            .finally(() => {
                if (!controller.signal.aborted) setBusy(false);
            });
        return () => {
            controller.abort();
            validation.current?.abort();
        };
    }, [group, revision, t]);
    const entry = items[index];
    const locked = busy || disabled;
    function update(next: Entry[]) {
        setStatus("");
        setError("");
        onValidated();
        setItems(next);
    }
    function patch(path: string, value: string) {
        const values = { ...entry.values, [path]: value };
        if (path === "transport.auth.password" && value) delete values["transport.auth.passwordEnv"];
        update(items.map((item, i) => (i === index ? { ...entry, values } : item)));
    }
    async function check(probe: boolean) {
        setError("");
        setStatus("");
        setBusy(true);
        try {
            if (probe) {
                const { connected } = await request<{ connected: boolean }>(base, "POST", {
                    action: "probe",
                    group,
                    expectedRevision: revision,
                    entry: index,
                });
                if (connected) setStatus(t("当前生效地址的 TCP 端口可达", "Active TCP port is reachable"));
                else setError(t("当前生效地址的 TCP 端口不可达", "Active TCP port is unreachable"));
            } else {
                const profile = serialize(group, items);
                const controller = new AbortController();
                validation.current = controller;
                await request(
                    base,
                    "POST",
                    {
                        action: "validate",
                        group,
                        expectedRevision: revision,
                        profile,
                        reason: "Validate",
                        requestId: crypto.randomUUID(),
                    },
                    controller.signal,
                );
                if (controller.signal.aborted) return;
                onValidated(profile);
                setStatus(t("配置校验通过，可以创建草稿", "Configuration validated. Ready to create a draft"));
            }
        } catch (e) {
            setError(errorMessage(e, t));
        } finally {
            setBusy(false);
        }
    }
    return (
        <>
            {entry && (
                <>
                    <div className="vq-profile-fields">
                        {fields(group, entry.values).map(({ path, spec, required }) => {
                            const value = entry.values[path] ?? "";
                            const control = id + "-" + path;
                            const fixed = path === "transport.auth.passwordEnv";
                            const multi = spec.type === "array" || spec.additionalProperties || path.endsWith("caPem");
                            const note = fixed
                                ? t("由部署环境提供", "Managed by the deployment")
                                : spec.writeOnly && value === keep
                                  ? t("已设置，输入新值可替换", "Set. Enter a new value to replace it")
                                  : hint(path, spec, t);
                            const shared = { id: control, disabled: locked, required };
                            return (
                                <div key={path} className={multi ? "vq-profile-wide" : undefined}>
                                    <Field
                                        label={fieldLabel(path, t)}
                                        htmlFor={control}
                                        required={required}
                                        hint={note}
                                    >
                                        {spec.enum ? (
                                            <Select
                                                {...shared}
                                                disabled={fixed || locked}
                                                escapeClosesSelectOnly
                                                value={value}
                                                placeholder={t("请选择", "Choose")}
                                                onValueChange={(v) => patch(path, v === "__none" ? "" : v)}
                                            >
                                                {!required && (
                                                    <SelectItem value="__none">
                                                        {t("使用默认值", "Use default")}
                                                    </SelectItem>
                                                )}
                                                {spec.enum.map((option) => (
                                                    <SelectItem key={option} value={option}>
                                                        {option}
                                                    </SelectItem>
                                                ))}
                                            </Select>
                                        ) : multi ? (
                                            <Textarea
                                                {...shared}
                                                readOnly={fixed}
                                                rows={3}
                                                maxLength={spec.maxLength}
                                                value={value}
                                                onChange={(e) => patch(path, e.target.value)}
                                            />
                                        ) : (
                                            <Input
                                                {...shared}
                                                readOnly={fixed}
                                                type={
                                                    spec.writeOnly
                                                        ? "password"
                                                        : spec.type === "integer"
                                                          ? "number"
                                                          : "text"
                                                }
                                                autoComplete={spec.writeOnly ? "new-password" : "off"}
                                                min={spec.minimum}
                                                max={spec.maximum}
                                                maxLength={spec.maxLength}
                                                value={value}
                                                onFocus={(e) => {
                                                    if (spec.writeOnly && value === keep) e.target.select();
                                                }}
                                                onChange={(e) => patch(path, e.target.value)}
                                            />
                                        )}
                                    </Field>
                                </div>
                            );
                        })}
                    </div>
                    <div className="vq-profile-actions">
                        <Button type="button" tone="secondary" disabled={locked} onClick={() => void check(false)}>
                            {t("校验配置", "Validate configuration")}
                        </Button>
                        {original[index] === entry && (
                            <Button type="button" tone="secondary" disabled={locked} onClick={() => void check(true)}>
                                {t("测试当前连接（TCP）", "Test active connection (TCP)")}
                            </Button>
                        )}
                    </div>
                </>
            )}
            {(busy || status) && <div role="status">{busy ? t("处理中…", "Working…") : status}</div>}
            {error && <div role="alert">{error}</div>}
        </>
    );
}

function displayRows(items: Entry[], t: Localize) {
    const rows = new Map<string, string>();
    for (const [i, { key, values }] of items.entries()) {
        for (const [path, value] of Object.entries(values)) {
            const name = key || (items.length > 1 ? String(i + 1) : "");
            rows.set([name, fieldLabel(path, t)].filter(Boolean).join(" · "), value);
        }
    }
    return rows;
}
export function ProfileReview({
    group,
    revision,
    t,
    left,
    right,
    history = false,
}: Context & { left?: string; right: string; history?: boolean }) {
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState("");
    const [rows, setRows] = useState<Array<[string, string, string]>>();
    async function compare() {
        setError("");
        setBusy(true);
        try {
            const read = async (ref: string | undefined) => {
                return ref ? inspect(group, revision, ref) : [];
            };
            const [a, b] = await Promise.all([read(left), read(right)]);
            const before = displayRows(a, t),
                after = displayRows(b, t);
            setRows(
                [...new Set([...before.keys(), ...after.keys()])].map((k) => [
                    k,
                    before.get(k) ?? "—",
                    after.get(k) ?? "—",
                ]),
            );
        } catch (e) {
            setError(errorMessage(e, t));
        } finally {
            setBusy(false);
        }
    }
    return (
        <>
            <div className="vq-profile-actions">
                <Button
                    type="button"
                    tone="secondary"
                    disabled={busy}
                    onClick={() => (rows ? setRows(undefined) : void compare())}
                >
                    {rows ? t("收起配置详情", "Hide profile details") : t("查看配置差异", "Review profile changes")}
                </Button>
            </div>
            {error && <div role="alert">{error}</div>}
            {rows && (
                <div className="vq-profile-review">
                    <strong>{t("字段", "Field")}</strong>
                    <strong>{history ? t("基准版本", "Base revision") : t("当前值", "Current value")}</strong>
                    <strong>{history ? t("对比版本", "Compared revision") : t("目标值", "Proposed value")}</strong>
                    {rows.map(([name, before, after]) => (
                        <div className="vq-profile-row" key={name} data-changed={before !== after || undefined}>
                            <span>{name}</span>
                            <span>{before}</span>
                            <span>{after}</span>
                        </div>
                    ))}
                    <span className="vq-profile-wide">
                        {t(
                            "敏感值已隐藏，掩码相同也可能发生了变更。",
                            "Masked values may differ even when the masks match.",
                        )}
                    </span>
                </div>
            )}
        </>
    );
}
