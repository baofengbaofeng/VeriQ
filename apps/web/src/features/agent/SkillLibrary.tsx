import { useState, useId } from "react";
import { useQuery } from "@tanstack/react-query";
import { Button, Field, Input } from "../../components";
import { FormDialog } from "../../components/FormDialog";
import { Table, TableViewport, TableBody, TableStateCell } from "../../components/table-view";
import { useAction, Notice } from "../../components/ui";
import { useAppLocale } from "../../i18n/locale";
import { request } from "../../transport/api";
import { SettingsTabList, SettingsPanel } from "../../components/SettingsTabs";
import { useWorkspaceDirectory } from "../workspaces/WorkspaceDirectory";
import "./skills.css";

type Skill = {
    skillId: string;
    versionId: string;
    name: string;
    description: string;
    code: string;
    revision: number;
    scripted: boolean;
    enabled: boolean;
    mine: boolean;
    approved: boolean;
    permitted: boolean;
    shared: boolean;
    uses: number;
    isLatest?: boolean;
    hasGrant?: boolean;
};
type Preview = { files: Record<string, string>; manifest: { files: { path: string; script: boolean }[] } };
type Page = { items: Skill[]; page: number; totalPages: number; total: number };
export function useWords() {
    const zh = useAppLocale().language === "zh";
    return (cn: string, en: string) => (zh ? cn : en);
}
const path = (w: string) => "/workspaces/" + w + "/skills";
function encoded(file: File) {
    return new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result).split(",")[1] ?? "");
        reader.onerror = () => reject(reader.error);
        reader.readAsDataURL(file);
    });
}
export function PersonalSkills({ children }: { children: React.ReactNode }) {
    const [tab, setTab] = useState<"account" | "skills">("account");
    const id = useId();
    const t = useWords();
    const { workspace } = useWorkspaceDirectory();
    return (
        <>
            <SettingsTabList
                prefix={id}
                label={t("账号设置", "Account settings")}
                selected={tab}
                activate={setTab}
                tabs={[
                    { id: "account", label: t("个人信息", "Profile") },
                    { id: "skills", label: t("我的 Skill", "My skills") },
                ]}
            />
            <SettingsPanel prefix={id} tab="account" selected={tab}>
                {children}
            </SettingsPanel>
            <SettingsPanel prefix={id} tab="skills" selected={tab}>
                {tab === "skills" && (
                    <SkillLibrary
                        key={workspace?.id}
                        workspace={workspace?.id ?? ""}
                        personal
                        workspaceName={workspace?.name}
                    />
                )}
            </SettingsPanel>
        </>
    );
}
export function SkillLibrary({
    workspace,
    workspaceName,
    personal,
    manage,
    selected,
    onSelect,
    initial = "",
    onOutput,
}: {
    workspace: string;
    workspaceName?: string;
    personal?: boolean;
    manage?: boolean;
    selected?: string[];
    onSelect?: (ids: string[]) => void;
    initial?: string;
    onOutput?: (text: string) => void;
}) {
    const t = useWords(),
        a = useAction();
    const [query, setQuery] = useState(initial),
        [page, setPage] = useState(1),
        [upload, setUpload] = useState<Skill | null | undefined>(),
        [preview, show] = useState<{ skill: Skill; preview: Preview }>(),
        [removal, remove] = useState<Skill>(),
        [output, setOutput] = useState("");
    const base = personal ? "/account/skills" : path(workspace);
    const listing = useQuery({
        queryKey: ["skills", workspace, base, manage, page, query],
        gcTime: 0,
        queryFn: ({ signal }) =>
            request<Page>(
                base +
                    "?" +
                    new URLSearchParams({
                        page: String(page),
                        size: "10",
                        q: query,
                        ...(manage ? { manage: "true" } : {}),
                        ...(personal && workspace ? { workspace } : {}),
                    }),
                "GET",
                undefined,
                signal,
            ),
    });
    function mutate(item: Skill, action: string, account = false) {
        void a.submit(async () => {
            await request(
                account ? base + "/" + item.skillId : path(workspace) + "/" + item.versionId + "/access",
                account ? "PUT" : "POST",
                account ? { action, revision: item.revision } : { action },
            );
            remove(undefined);
            await listing.refetch();
        });
    }
    return (
        <div className="vq-skills">
            {personal && (
                <p>
                    {t("共享目标工作区", "Share with workspace")} ·{" "}
                    {workspaceName || t("请先选择工作区", "Select a workspace")}
                </p>
            )}
            <div className="vq-skills-line">
                <Input
                    aria-label={t("搜索 Skill", "Search skills")}
                    placeholder={t("搜索名称或编码", "Search by name or code")}
                    value={query}
                    onChange={(e) => {
                        setQuery(e.target.value);
                        setPage(1);
                    }}
                />
                {personal && (
                    <Button type="button" onClick={() => setUpload(null)}>
                        {t("上传 Skill", "Upload skill")}
                    </Button>
                )}
            </div>
            <Notice error={a.error} />
            {listing.data?.items.some((item) =>
                personal ? typeof item.isLatest !== "boolean" : manage && typeof item.hasGrant !== "boolean",
            ) && <p role="alert">{t("请刷新以获取管理权限信息", "Refresh to load management permissions")}</p>}
            <TableViewport>
                <Table>
                    <thead>
                        <tr>
                            {[
                                t("名称", "Name"),
                                t("编码", "Code"),
                                t("版本", "Version"),
                                t("类型", "Type"),
                                t("使用次数", "Uses"),
                                t("操作", "Actions"),
                            ].map((h) => (
                                <th key={h}>{h}</th>
                            ))}
                        </tr>
                    </thead>
                    <TableBody columns={6}>
                        {listing.data?.items.map((item) => {
                            const active = selected?.includes(item.versionId);
                            return (
                                <tr key={item.versionId}>
                                    <td>{item.name}</td>
                                    <td>
                                        <code>{item.code}</code>
                                    </td>
                                    <td>V{item.revision}</td>
                                    <td>
                                        {item.scripted ? t("脚本", "Script") : t("文档", "Document")}
                                        {!item.enabled || !item.permitted
                                            ? t(" · 停用", " · Disabled")
                                            : item.approved
                                              ? t(" · 已批准", " · Approved")
                                              : item.shared
                                                ? t(" · 共享", " · Shared")
                                                : ""}
                                    </td>
                                    <td>{item.uses}</td>
                                    <td>
                                        <div className="vq-skills-line">
                                            <Button
                                                tone="secondary"
                                                type="button"
                                                disabled={!workspace || a.busy}
                                                onClick={() =>
                                                    void a.submit(async () => {
                                                        setOutput("");
                                                        show({
                                                            skill: item,
                                                            preview: await request<Preview>(
                                                                path(workspace) + "/" + item.versionId,
                                                            ),
                                                        });
                                                    })
                                                }
                                            >
                                                {t("查看", "View")}
                                            </Button>
                                            {personal && (
                                                <>
                                                    {item.isLatest === true && (
                                                        <Button
                                                            type="button"
                                                            tone="secondary"
                                                            onClick={() => setUpload(item)}
                                                        >
                                                            {t("新版本", "New version")}
                                                        </Button>
                                                    )}
                                                    {["SHARE", "UNSHARE", ...(item.scripted ? ["REQUEST"] : [])].map(
                                                        (s, i) => (
                                                            <Button
                                                                type="button"
                                                                key={s}
                                                                tone="secondary"
                                                                disabled={a.busy || !workspace || !item.enabled}
                                                                onClick={() => mutate(item, s)}
                                                            >
                                                                {
                                                                    [
                                                                        t("共享", "Share"),
                                                                        t("取消共享", "Unshare"),
                                                                        t("申请审批", "Request approval"),
                                                                    ][i]
                                                                }
                                                            </Button>
                                                        ),
                                                    )}
                                                    {item.isLatest === true && (
                                                        <>
                                                            <Button
                                                                type="button"
                                                                tone="secondary"
                                                                disabled={a.busy}
                                                                onClick={() =>
                                                                    mutate(
                                                                        item,
                                                                        item.enabled ? "DISABLE" : "ENABLE",
                                                                        true,
                                                                    )
                                                                }
                                                            >
                                                                {item.enabled
                                                                    ? t("停用", "Disable")
                                                                    : t("启用", "Enable")}
                                                            </Button>
                                                            <Button
                                                                type="button"
                                                                tone="secondary"
                                                                onClick={() => remove(item)}
                                                            >
                                                                {t("删除", "Delete")}
                                                            </Button>
                                                        </>
                                                    )}
                                                </>
                                            )}
                                            {manage && item.hasGrant === true && item.enabled && (
                                                <>
                                                    {item.scripted && !item.approved && (
                                                        <Button
                                                            type="button"
                                                            disabled={a.busy}
                                                            onClick={() => mutate(item, "APPROVE")}
                                                        >
                                                            {t("批准版本", "Approve version")}
                                                        </Button>
                                                    )}
                                                    <Button
                                                        type="button"
                                                        tone="secondary"
                                                        disabled={a.busy}
                                                        onClick={() =>
                                                            mutate(item, item.permitted ? "DISABLE" : "ENABLE")
                                                        }
                                                    >
                                                        {item.permitted ? t("停用", "Disable") : t("启用", "Enable")}
                                                    </Button>
                                                </>
                                            )}
                                            {onSelect && selected && (
                                                <Button
                                                    type="button"
                                                    disabled={
                                                        !active &&
                                                        (!item.permitted ||
                                                            !item.enabled ||
                                                            selected.length >= 8 ||
                                                            !!(item.scripted && !item.approved) ||
                                                            !!(manage && !item.shared))
                                                    }
                                                    onClick={() =>
                                                        onSelect(
                                                            active
                                                                ? selected.filter((v) => v !== item.versionId)
                                                                : [...selected, item.versionId],
                                                        )
                                                    }
                                                >
                                                    {active ? t("移除", "Remove") : t("选择", "Select")}
                                                </Button>
                                            )}
                                        </div>
                                    </td>
                                </tr>
                            );
                        })}
                        {!listing.data?.items.length && (
                            <tr>
                                <TableStateCell colSpan={6}>
                                    {listing.isError
                                        ? t("无法读取 Skill", "Could not load skills")
                                        : listing.isPending
                                          ? t("加载中", "Loading")
                                          : t("暂无 Skill", "No skills")}
                                </TableStateCell>
                            </tr>
                        )}
                    </TableBody>
                </Table>
            </TableViewport>
            <div className="vq-skills-line">
                <Button type="button" tone="secondary" onClick={() => setPage(page - 1)} disabled={page === 1}>
                    {t("上一页", "Previous")}
                </Button>
                {page} / {Math.max(1, listing.data?.totalPages ?? 1)}
                <Button
                    type="button"
                    tone="secondary"
                    onClick={() => setPage(page + 1)}
                    disabled={page >= (listing.data?.totalPages ?? 1)}
                >
                    {t("下一页", "Next")}
                </Button>
            </div>
            <FormDialog
                description={t("选择 Markdown 或 ZIP 文件", "Choose a Markdown or ZIP file")}
                open={upload !== undefined}
                onOpenChange={(v) => {
                    if (!v) setUpload(undefined);
                }}
                size="large"
                title={t("上传 Skill", "Upload skill")}
            >
                {upload !== undefined && (
                    <form
                        className="vq-skills"
                        onSubmit={(event) => {
                            event.preventDefault();
                            const data = new FormData(event.currentTarget);
                            const file = data.get("file") as File;
                            void a.submit(async () => {
                                if (!file.size || file.size > 10485760 || !/[.](zip|md)$/i.test(file.name))
                                    throw new Error(
                                        t(
                                            "请上传不超过 10 MiB 的 ZIP 或 Markdown 文件",
                                            "Select a ZIP or Markdown file up to 10 MiB",
                                        ),
                                    );
                                await request(base, "POST", {
                                    name: data.get("name"),
                                    code: data.get("code"),
                                    description: data.get("description"),
                                    revision: upload?.revision ?? 0,
                                    format: /\.zip$/i.test(file.name) ? "ZIP" : "MD",
                                    content: await encoded(file),
                                });
                                setUpload(undefined);
                                await listing.refetch();
                            });
                        }}
                    >
                        <Field label={t("名称", "Name")} required>
                            <Input name="name" maxLength={160} required defaultValue={upload?.name} />
                        </Field>
                        <Field label={t("编码", "Code")} required>
                            <Input
                                name="code"
                                readOnly={!!upload}
                                defaultValue={upload?.code}
                                onInput={(e) => {
                                    e.currentTarget.value = e.currentTarget.value.toUpperCase();
                                }}
                                required
                                pattern="[A-Z][A-Z0-9_]{0,63}"
                            />
                        </Field>
                        <Field label={t("说明", "Description")}>
                            <textarea name="description" rows={3} defaultValue={upload?.description} maxLength={1000} />
                        </Field>
                        <Field
                            label={t("文件", "File")}
                            required
                            hint={t(
                                "Markdown 或包含 SKILL.md 的 ZIP，最大 10 MiB。脚本需经过工作区审批。",
                                "Markdown or ZIP containing SKILL.md, up to 10 MiB. Scripts require workspace approval.",
                            )}
                        >
                            <input type="file" name="file" accept=".md,.zip" required />
                        </Field>
                        <Button type="submit" disabled={a.busy}>
                            {t("上传", "Upload")}
                        </Button>
                    </form>
                )}
            </FormDialog>
            <FormDialog
                description={t("删除后工作区将无法继续使用。", "Workspaces will lose access.")}
                open={!!removal}
                title={t("删除 Skill 的全部版本？", "Delete all versions of this skill?")}
                onOpenChange={() => remove(undefined)}
            >
                {removal && (
                    <>
                        <p>{removal.name}</p>
                        <Button type="button" disabled={a.busy} onClick={() => mutate(removal, "DELETE", true)}>
                            {t("确认删除", "Delete")}
                        </Button>
                    </>
                )}
            </FormDialog>
            <FormDialog
                description={t("使用前请检查文件内容和权限。", "Review files and permissions before use.")}
                open={!!preview}
                title={preview?.skill.name ?? "Skill"}
                size="large"
                onOpenChange={() => show(undefined)}
            >
                {preview && (
                    <>
                        <p>{preview.skill.description}</p>
                        {preview.preview.manifest.files.map((f) => (
                            <details key={f.path}>
                                <summary>{f.path}</summary>
                                <pre>{preview.preview.files[f.path]}</pre>
                                {f.script && onOutput && (
                                    <form
                                        onSubmit={(e) => {
                                            e.preventDefault();
                                            const input = new FormData(e.currentTarget).get("input");
                                            void a.submit(async () => {
                                                const res = await request<{ output: string }>(
                                                    path(workspace) + "/" + preview.skill.versionId + "/execute",
                                                    "POST",
                                                    { script: f.path, input },
                                                );
                                                setOutput(res.output);
                                            });
                                        }}
                                    >
                                        <textarea
                                            name="input"
                                            rows={3}
                                            maxLength={16384}
                                            aria-label={t("脚本输入", "Script input")}
                                        />
                                        <Button disabled={a.busy} type="submit">
                                            {t("隔离运行", "Run in sandbox")}
                                        </Button>
                                    </form>
                                )}
                            </details>
                        ))}
                        {output && (
                            <>
                                <pre>{output}</pre>
                                <Button type="button" onClick={() => onOutput?.(output)}>
                                    {t("插入对话草稿", "Insert into draft")}
                                </Button>
                            </>
                        )}
                    </>
                )}
            </FormDialog>
        </div>
    );
}
