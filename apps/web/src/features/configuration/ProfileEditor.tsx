import { useEffect, useId, useRef, useState } from "react";
import { Button, Field, Input, Select, SelectItem, Textarea } from "../../components";
import { ErrorState } from "../../components/ErrorState";
import { Spinner } from "../../components/Spinner";
import { DataTable, Table, TableBody, TableStateCell, TableViewport } from "../../components/table-view";
import { ApiError, request } from "../../transport/api";
import { type Entry, type Localize, fields, hydrate, keep } from "./profile-fields";
import { fieldLabel, hint } from "./profile-labels";

const base = "/admin/config";
type Context = { group: string; revision: string; t: Localize };
async function inspect(group: string, revision: string, reference?: string, signal?: AbortSignal) {
    if (reference === "disabled" || reference === "unconfigured") return [];
    const data = await request<{ profile: unknown }>(
        base,
        "POST",
        {
            action: "inspect",
            group,
            expectedRevision: revision,
            reference,
        },
        signal,
    );
    return Object.keys(data.profile as object).length ? hydrate(group, data.profile) : [];
}
function errorMessage(error: unknown, t: Localize, reading = false) {
    if (error instanceof ApiError) {
        if (error.status === 409) return t("版本已变化，请刷新后重试", "The revision changed. Refresh and retry");
        if (error.status === 403) return t("当前账号没有此权限", "Permission denied");
        if (error.code === "CONFIG_NO_ENDPOINT")
            return t("当前配置没有可测试的地址", "These settings have no testable address");
    }
    if (reading) return t("无法读取配置，请重试", "Could not load the configuration. Please retry");
    return t(
        "请检查必填项、格式和授权。目标地址变更后需重新填写凭据。",
        "Check required fields, formats and grants. Re-enter credentials after changing a destination.",
    );
}
type EditorProps = Context & {
    items: Entry[];
    onChange: (items: Entry[]) => void;
    disabled: boolean;
};
export function ProfileEditor({ group, revision, t, items, onChange, disabled }: EditorProps) {
    const id = useId();
    const index = 0;
    const [busy, setBusy] = useState(true);
    const [status, setStatus] = useState("");
    const [error, setError] = useState("");
    const [readFailure, setReadFailure] = useState<{ cause: unknown }>();
    const [attempt, setAttempt] = useState(0);
    const [original, setOriginal] = useState<Entry[]>([]);
    const probe = useRef<AbortController | null>(null);
    useEffect(() => {
        const controller = new AbortController();
        if (attempt > 0) {
            setReadFailure(undefined);
            setBusy(true);
        }
        void inspect(group, revision, undefined, controller.signal)
            .then((entries) => {
                if (controller.signal.aborted) return;
                setOriginal(entries);
                onChange(entries.length ? entries : hydrate(group, {}));
            })
            .catch((e) => {
                if (controller.signal.aborted) return;
                setReadFailure({ cause: e });
            })
            .finally(() => {
                if (!controller.signal.aborted) setBusy(false);
            });
        return () => {
            controller.abort();
            probe.current?.abort();
        };
    }, [group, revision, attempt, onChange]);
    const entry = items[index];
    const locked = busy || disabled;
    function update(next: Entry[]) {
        setStatus("");
        setError("");
        onChange(next);
    }
    function patch(path: string, value: string) {
        const values = { ...entry.values, [path]: value };
        update(items.map((item, i) => (i === index ? { ...entry, values } : item)));
    }
    async function checkConnection() {
        setError("");
        setStatus("");
        setBusy(true);
        const controller = new AbortController();
        probe.current = controller;
        try {
            const { connected } = await request<{ connected: boolean }>(
                base,
                "POST",
                { action: "probe", group, expectedRevision: revision, entry: index },
                controller.signal,
            );
            if (controller.signal.aborted) return;
            if (connected) setStatus(t("当前生效地址的 TCP 端口可达", "Active TCP port is reachable"));
            else setError(t("当前生效地址的 TCP 端口不可达", "Active TCP port is unreachable"));
        } catch (e) {
            if (!controller.signal.aborted) setError(errorMessage(e, t));
        } finally {
            if (!controller.signal.aborted) setBusy(false);
        }
    }
    return (
        <>
            {entry && (
                <>
                    <div className="vq-profile-fields">
                        {fields(group, entry.values).map(({ path, spec, required }) => {
                            const value = entry.values[path] ?? "";
                            const control = `${id}-${path}`;
                            const multi = spec.type === "array" || spec.additionalProperties || path.endsWith("caPem");
                            const note =
                                spec.writeOnly && value === keep
                                    ? t(
                                          "已设置，保留原值或输入新密钥替换",
                                          "Already set. Leave unchanged or enter a replacement",
                                      )
                                    : hint(path, t);
                            const shared = { id: control, name: path, disabled: locked, required };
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
                                                spellCheck={false}
                                                rows={3}
                                                autoComplete="off"
                                                maxLength={spec.maxLength}
                                                value={value}
                                                onChange={(e) => patch(path, e.target.value)}
                                            />
                                        ) : (
                                            <Input
                                                {...shared}
                                                spellCheck={false}
                                                type={
                                                    spec.writeOnly
                                                        ? "password"
                                                        : spec.type === "integer"
                                                          ? "number"
                                                          : path === "from"
                                                            ? "email"
                                                            : path === "issuer" || path.endsWith("Url")
                                                              ? "url"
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
                    {original[index] === entry && (
                        <div className="vq-profile-actions">
                            <Button
                                type="button"
                                tone="secondary"
                                disabled={locked}
                                onClick={() => void checkConnection()}
                            >
                                {t("测试当前连接（TCP）", "Test active connection (TCP)")}
                            </Button>
                        </div>
                    )}
                </>
            )}
            {busy && (
                <Spinner
                    size="compact"
                    label={entry ? t("处理中", "Working") : t("正在加载配置", "Loading configuration")}
                />
            )}
            {readFailure && (
                <div className="vq-profile-actions">
                    <span role="alert">{errorMessage(readFailure.cause, t, true)}</span>
                    {(!(readFailure.cause instanceof ApiError) || readFailure.cause.status >= 500) && (
                        <Button
                            tone="secondary"
                            disabled={locked}
                            onClick={(event) => {
                                const name = event.currentTarget.form?.elements.namedItem("label");
                                if (name instanceof HTMLInputElement) name.focus();
                                setAttempt((n) => n + 1);
                            }}
                        >
                            {t("重试", "Retry")}
                        </Button>
                    )}
                </div>
            )}
            {status && <div role="status">{status}</div>}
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
    const [failure, setFailure] = useState<{ cause: unknown }>();
    const [rows, setRows] = useState<Array<[string, string | undefined, string | undefined]>>();
    const viewport = useRef<HTMLElement>(null);
    const title = t("配置差异", "Profile changes");
    useEffect(() => {
        if (failure) return;
        const controller = new AbortController();
        setRows(undefined);
        const read = async (ref?: string) => (ref ? inspect(group, revision, ref, controller.signal) : []);
        const first = read(left);
        // Different revisions may refer to the same immutable profile.
        void Promise.all([first, left === right ? first : read(right)])
            .then(([a, b]) => {
                if (controller.signal.aborted) return;
                const before = displayRows(a, t);
                const after = displayRows(b, t);
                setRows([...new Set([...before.keys(), ...after.keys()])].map((k) => [k, before.get(k), after.get(k)]));
            })
            .catch((e) => {
                if (!controller.signal.aborted) setFailure({ cause: e });
            });
        return () => controller.abort();
    }, [group, revision, left, right, failure, t]);
    return (
        <>
            <DataTable label={title}>
                <TableViewport ref={viewport} as="section" tabIndex={-1} aria-label={title} pinEdges={false}>
                    <Table className="vq-revision-comparison" numberRows={false} aria-label={title}>
                        <colgroup>
                            <col />
                            <col />
                            <col />
                        </colgroup>
                        <thead>
                            <tr>
                                <th scope="col">{t("字段", "Field")}</th>
                                <th scope="col">
                                    {history ? t("基准版本", "Base revision") : t("当前值", "Current value")}
                                </th>
                                <th scope="col">
                                    {history ? t("对比版本", "Compared revision") : t("目标值", "Proposed value")}
                                </th>
                            </tr>
                        </thead>
                        <TableBody
                            layout="fields"
                            columns={3}
                            loading={!rows && !failure}
                            loadingLabel={t("正在加载配置", "Loading configuration")}
                        >
                            {rows?.map(([name, before, after]) => (
                                <tr key={name} data-changed={before !== after || undefined}>
                                    <th
                                        scope="row"
                                        aria-description={before !== after ? t("有差异", "Different") : undefined}
                                    >
                                        {name}
                                    </th>
                                    <td>{before}</td>
                                    <td>{after}</td>
                                </tr>
                            ))}
                            {!rows?.length && (
                                <tr>
                                    <TableStateCell colSpan={3}>
                                        {failure && (
                                            <ErrorState
                                                error={new Error(errorMessage(failure.cause, t, true))}
                                                retry={() => {
                                                    viewport.current?.focus({ preventScroll: true });
                                                    setFailure(undefined);
                                                }}
                                            />
                                        )}
                                    </TableStateCell>
                                </tr>
                            )}
                        </TableBody>
                    </Table>
                </TableViewport>
            </DataTable>
            {rows && rows.length > 0 && (
                <span className="vq-field-hint">
                    {t(
                        "敏感值已隐藏，掩码相同也可能发生了变更。",
                        "Masked values may differ even when the masks match.",
                    )}
                </span>
            )}
        </>
    );
}
