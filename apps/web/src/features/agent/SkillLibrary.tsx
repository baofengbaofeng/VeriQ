import { useState, useId } from "react";
import { useDropzone } from "react-dropzone";
import {
    CircleMinus,
    CirclePlus,
    Eye,
    FileCheck2,
    FileUp,
    PauseCircle,
    PlayCircle,
    Send,
    Share2,
    Trash2,
    Unlink,
    Upload,
    type LucideIcon,
} from "lucide-react";
import { DialogActions } from "@veriq/ui";
import { TableFilters } from "../../components/TableFilters";
import { TableActionCell, TableActionHeader, RowActions, RowActionSlot } from "../../components/TableActions";
import { useCollectionPage } from "../../components/collection-page";
import { pageQueryString, type Page } from "../../lib/page-query";
import { Button, Field, IconButton, Input } from "../../components";
import { FormDialog } from "../../components/FormDialog";
import { DataTable, Table, TableViewport, TableBody, TableStateCell } from "../../components/table-view";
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
    reviewRequested?: boolean;
};
type Preview = { files: Record<string, string>; manifest: { files: { path: string; script: boolean }[] } };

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
                variant="icons"
                tabs={[
                    { id: "account", label: t("个人信息", "Profile"), icon: "account" },
                    { id: "skills", label: t("我的技能", "My skills"), icon: "nav-document" },
                ]}
            />
            <SettingsPanel prefix={id} tab="account" selected={tab}>
                {children}
            </SettingsPanel>
            <SettingsPanel prefix={id} tab="skills" selected={tab}>
                {tab === "skills" && <SkillLibrary key={workspace?.id} workspace={workspace?.id ?? ""} personal />}
            </SettingsPanel>
        </>
    );
}
function SkillAction({
    label,
    icon: Icon,
    disabled,
    danger,
    onClick,
}: {
    label: string;
    icon: LucideIcon;
    disabled?: boolean;
    danger?: boolean;
    onClick: () => void;
}) {
    return (
        <IconButton
            aria-label={label}
            tooltip={label}
            tone={danger ? "danger" : "secondary"}
            disabled={disabled}
            onClick={onClick}
        >
            <Icon size={16} aria-hidden="true" />
        </IconButton>
    );
}

export function SkillLibrary({
    workspace,
    personal,
    exportAllowed = false,
    manage,
    selected,
    onSelect,
    initial = "",
    onOutput,
}: {
    workspace: string;
    personal?: boolean;
    exportAllowed?: boolean;
    manage?: boolean;
    selected?: string[];
    onSelect?: (ids: string[]) => void;
    initial?: string;
    onOutput?: (text: string) => void;
}) {
    const t = useWords(),
        a = useAction();
    const [selectedFile, setSelectedFile] = useState<File>();
    const [kinds, setKinds] = useState<string[]>([]),
        [upload, setUpload] = useState<Skill | null | undefined>(),
        [preview, show] = useState<{ skill: Skill; preview: Preview }>(),
        [removal, remove] = useState<Skill>(),
        [output, setOutput] = useState("");
    const base = personal ? "/account/skills" : path(workspace);
    const label = personal ? t("我的技能", "My skills") : t("工作区技能", "Workspace skills");
    const kindLabel = (item: Skill) =>
        (item.scripted ? t("脚本", "Script") : t("文档", "Document")) +
        (!item.enabled || !item.permitted
            ? t(" · 停用", " · Disabled")
            : item.approved
              ? t(" · 已批准", " · Approved")
              : item.shared
                ? t(" · 共享", " · Shared")
                : "");
    const listing = useCollectionPage({
        queryKey: ["skills", workspace, base, manage, kinds],
        initial: { page: 1, pageSize: 10, search: initial },
        sorting: {
            table: personal ? "personalSkills" : "workspaceSkills",
            fields: { createdAt: t("创建时间", "Created"), revision: t("版本", "Version"), kind: t("类型", "Type") },
        },
        gcTime: 0,
        queryFn: ({ signal, pageParam }) =>
            request<Page<Skill>>(
                base +
                    pageQueryString({
                        ...pageParam,
                        kinds: kinds.join(","),
                        manage: manage || undefined,
                        workspace: personal && workspace ? workspace : undefined,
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
            <Notice error={a.error} />
            {listing.data?.items.some((item) =>
                personal ? typeof item.isLatest !== "boolean" : manage && typeof item.hasGrant !== "boolean",
            ) && <p role="alert">{t("请刷新以获取管理权限信息", "Refresh to load management permissions")}</p>}
            <DataTable
                label={label}
                view={{ ...listing.view, rows: listing.data?.items ?? [] }}
                busy={listing.isFetching}
                exportAllowed={listing.isSuccess && (personal || exportAllowed)}
                exportColumns={[
                    { label: t("名称", "Name"), value: (item) => item.name },
                    { label: t("编码", "Code"), value: (item) => item.code },
                    { label: t("版本", "Version"), value: (item) => "V" + item.revision },
                    { label: t("类型", "Type"), value: kindLabel },
                    { label: t("使用次数", "Uses"), value: (item) => item.uses },
                ]}
                searchLabel={t("搜索名称或编码", "Search by name or code")}
                searchMaxLength={200}
                beforeDownload={
                    <TableFilters
                        filters={[
                            {
                                multiple: true,
                                label: t("类型", "Type"),
                                value: kinds,
                                choices: [
                                    ["document", t("文档", "Document")],
                                    ["script", t("脚本", "Script")],
                                ],
                                onChange: setKinds,
                            },
                        ]}
                        onReset={() => {
                            setKinds([]);
                            listing.view.setSearch("");
                        }}
                    />
                }
                actions={
                    personal && (
                        <Button
                            type="button"
                            onClick={() => {
                                setSelectedFile(undefined);
                                setUpload(null);
                            }}
                        >
                            <Upload size={16} aria-hidden="true" />
                            {t("上传技能", "Upload skill")}
                        </Button>
                    )
                }
            >
                <TableViewport>
                    <Table appearance="standard" aria-label={label}>
                        <thead>
                            <tr>
                                <th>{t("名称", "Name")}</th>
                                <th>{t("编码", "Code")}</th>
                                <th className="vq-table-compact vq-table-center">{t("版本", "Version")}</th>
                                <th className="vq-table-compact vq-table-center">{t("类型", "Type")}</th>
                                <th className="vq-table-compact vq-table-center">{t("使用次数", "Uses")}</th>
                                <TableActionHeader />
                            </tr>
                        </thead>
                        <TableBody columns={6} loading={listing.isPending}>
                            {listing.data?.items.map((item) => {
                                const active = selected?.includes(item.versionId);
                                const enabled = personal ? item.enabled : item.permitted;
                                return (
                                    <tr key={item.versionId}>
                                        <td>{item.name}</td>
                                        <td>
                                            <code>{item.code}</code>
                                        </td>
                                        <td>V{item.revision}</td>
                                        <td>{kindLabel(item)}</td>
                                        <td>{item.uses}</td>
                                        <TableActionCell>
                                            <RowActions>
                                                <SkillAction
                                                    label={t("查看", "View")}
                                                    icon={Eye}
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
                                                />
                                                {personal && (
                                                    <>
                                                        <RowActionSlot>
                                                            {item.isLatest && (
                                                                <SkillAction
                                                                    label={t("新版本", "New version")}
                                                                    icon={FileUp}
                                                                    onClick={() => {
                                                                        setSelectedFile(undefined);
                                                                        setUpload(item);
                                                                    }}
                                                                />
                                                            )}
                                                        </RowActionSlot>
                                                        <SkillAction
                                                            label={
                                                                item.shared
                                                                    ? t("取消共享", "Unshare")
                                                                    : t("共享", "Share")
                                                            }
                                                            icon={item.shared ? Unlink : Share2}
                                                            disabled={a.busy || !workspace || !item.enabled}
                                                            onClick={() =>
                                                                mutate(item, item.shared ? "UNSHARE" : "SHARE")
                                                            }
                                                        />
                                                        <RowActionSlot>
                                                            {item.scripted && (
                                                                <SkillAction
                                                                    label={
                                                                        item.reviewRequested && !item.shared
                                                                            ? t("撤回审核授权", "Revoke review access")
                                                                            : t("申请审批", "Request approval")
                                                                    }
                                                                    icon={Send}
                                                                    disabled={a.busy || !workspace || !item.enabled}
                                                                    onClick={() =>
                                                                        mutate(
                                                                            item,
                                                                            item.reviewRequested && !item.shared
                                                                                ? "UNSHARE"
                                                                                : "REQUEST",
                                                                        )
                                                                    }
                                                                />
                                                            )}
                                                        </RowActionSlot>
                                                    </>
                                                )}
                                                {manage && (
                                                    <RowActionSlot>
                                                        {item.hasGrant &&
                                                            item.enabled &&
                                                            item.scripted &&
                                                            !item.approved && (
                                                                <SkillAction
                                                                    label={t("批准版本", "Approve version")}
                                                                    icon={FileCheck2}
                                                                    disabled={a.busy}
                                                                    onClick={() => mutate(item, "APPROVE")}
                                                                />
                                                            )}
                                                    </RowActionSlot>
                                                )}
                                                {(personal || manage) && (
                                                    <RowActionSlot>
                                                        {(personal ? item.isLatest : item.hasGrant && item.enabled) && (
                                                            <SkillAction
                                                                label={
                                                                    enabled ? t("停用", "Disable") : t("启用", "Enable")
                                                                }
                                                                icon={enabled ? PauseCircle : PlayCircle}
                                                                disabled={a.busy}
                                                                onClick={() =>
                                                                    mutate(
                                                                        item,
                                                                        enabled ? "DISABLE" : "ENABLE",
                                                                        personal,
                                                                    )
                                                                }
                                                            />
                                                        )}
                                                    </RowActionSlot>
                                                )}
                                                {personal && (
                                                    <RowActionSlot>
                                                        {item.isLatest && (
                                                            <SkillAction
                                                                label={t("删除", "Delete")}
                                                                danger
                                                                icon={Trash2}
                                                                onClick={() => remove(item)}
                                                            />
                                                        )}
                                                    </RowActionSlot>
                                                )}
                                                {onSelect && selected && (
                                                    <SkillAction
                                                        label={active ? t("移除", "Remove") : t("选择", "Select")}
                                                        icon={active ? CircleMinus : CirclePlus}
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
                                                    />
                                                )}
                                            </RowActions>
                                        </TableActionCell>
                                    </tr>
                                );
                            })}
                            {!listing.data?.items.length && (
                                <tr>
                                    <TableStateCell colSpan={6}>
                                        {listing.isError && (
                                            <span role="alert">{t("无法读取技能", "Could not load skills")}</span>
                                        )}
                                    </TableStateCell>
                                </tr>
                            )}
                        </TableBody>
                    </Table>
                </TableViewport>
            </DataTable>
            <FormDialog
                description={t("选择 Markdown 或 ZIP 文件", "Choose a Markdown or ZIP file")}
                open={upload !== undefined}
                onOpenChange={(v) => {
                    if (!v) setUpload(undefined);
                }}
                size="large"
                title={t("上传技能", "Upload skill")}
            >
                {upload !== undefined && (
                    <form
                        className="vq-skills"
                        onSubmit={(event) => {
                            event.preventDefault();
                            const data = new FormData(event.currentTarget);
                            const file = selectedFile;
                            void a.submit(async (done) => {
                                if (!file?.size || file.size > 10485760 || !/[.](zip|md)$/i.test(file.name))
                                    throw new Error(
                                        t(
                                            "请上传不超过 10 MiB 的 ZIP 或 Markdown 文件",
                                            "Select a ZIP or Markdown file up to 10 MiB",
                                        ),
                                    );
                                const result = await request<{ imported?: number }>(base, "POST", {
                                    name: data.get("name"),
                                    code: data.get("code"),
                                    description: data.get("description"),
                                    revision: upload?.revision ?? 0,
                                    format: /\.zip$/i.test(file.name) ? "ZIP" : "MD",
                                    content: await encoded(file),
                                });
                                setUpload(undefined);
                                if (result.imported) {
                                    done(
                                        t(
                                            `已导入 ${result.imported} 个私有文档技能。未导入脚本或仓库配置。`,
                                            `Imported ${result.imported} private document skills. Scripts and repository configuration were excluded.`,
                                        ),
                                    );
                                }
                                await listing.refetch();
                            });
                        }}
                    >
                        <div className="vq-skill-fields">
                            <Field
                                label={t("名称", "Name")}
                                required
                                hint={t(
                                    "用简短的名称概括用途，最多 160 个字符。",
                                    "Describe the purpose in up to 160 characters.",
                                )}
                            >
                                <Input name="name" maxLength={160} required defaultValue={upload?.name} />
                            </Field>
                            <Field
                                label={t("编码", "Code")}
                                required
                                hint={t(
                                    "以大写字母开头，仅限大写字母、数字和下划线，最多 64 个字符。",
                                    "Start with A–Z. Use A–Z, 0–9 and underscores, up to 64 characters.",
                                )}
                            >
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
                        </div>
                        <Field
                            label={t("说明", "Description")}
                            hint={t(
                                "说明适用场景、所需输入和预期结果，最多 1000 个字符。",
                                "Describe when to use this skill, its inputs and expected results in up to 1,000 characters.",
                            )}
                        >
                            <textarea name="description" rows={3} defaultValue={upload?.description} maxLength={1000} />
                        </Field>
                        <SkillFile onChange={setSelectedFile} />
                        <DialogActions>
                            <Button
                                type="button"
                                tone="secondary"
                                disabled={a.busy}
                                onClick={() => setUpload(undefined)}
                            >
                                {t("取消", "Cancel")}
                            </Button>
                            <Button type="submit" disabled={a.busy}>
                                {t("上传", "Upload")}
                            </Button>
                        </DialogActions>
                    </form>
                )}
            </FormDialog>
            <FormDialog
                description={t("删除后工作区将无法继续使用。", "Workspaces will lose access.")}
                confirmation
                open={!!removal}
                title={t("删除该技能的全部版本？", "Delete all versions of this skill?")}
                onOpenChange={() => remove(undefined)}
            >
                {removal && (
                    <>
                        <p>{removal.name}</p>
                        <Button
                            tone="danger"
                            type="button"
                            disabled={a.busy}
                            onClick={() => mutate(removal, "DELETE", true)}
                        >
                            {t("确认删除", "Delete")}
                        </Button>
                    </>
                )}
            </FormDialog>
            <FormDialog
                description={t("使用前请检查文件内容和权限。", "Review files and permissions before use.")}
                open={!!preview}
                title={preview?.skill.name ?? t("技能", "Skill")}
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

function SkillFile({ onChange }: { onChange: (file?: File) => void }) {
    const t = useWords();
    const { getRootProps, getInputProps, isDragActive, acceptedFiles, fileRejections } = useDropzone({
        onDrop: (files) => onChange(files[0]),
        multiple: false,
        maxSize: 10485760,
        accept: { "text/markdown": [".md"], "application/zip": [".zip"] },
    });
    return (
        <div
            {...getRootProps({
                className: "vq-skill-drop",
                role: "button",
                "aria-label": t("选择文件", "Browse file"),
            })}
            data-active={isDragActive || undefined}
        >
            <input {...getInputProps({ name: "file" })} />
            <span className="vq-skill-upload-icon">
                <Upload size={28} aria-hidden="true" />
            </span>
            <strong data-selected={acceptedFiles.length > 0 || undefined}>
                {acceptedFiles[0]?.name ?? t("将文件拖放到此处", "Drop file here")}
            </strong>
            <span>
                {t(
                    "支持 Markdown 或含 SKILL.md 的 ZIP，最大 10 MiB。单技能脚本须审批。新建时可上传含多个 skills/目录名/SKILL.md 的 ZIP，名称和编码用作前缀，仅导入 Markdown 文档。",
                    "Upload Markdown or a ZIP with SKILL.md, up to 10 MiB. Scripts require approval. For new skills, a ZIP with multiple skills/folder/SKILL.md entries imports Markdown only, using the name and code as prefixes.",
                )}
            </span>
            <u>{t("浏览文件", "Browse file")}</u>
            {fileRejections.length > 0 && (
                <span role="alert">{t("请选择一个符合要求的文件", "Choose one supported file")}</span>
            )}
        </div>
    );
}
