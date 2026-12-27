import { useState, useId, useRef } from "react";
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
    Undo2,
    Unlink,
    Upload,
    type LucideIcon,
} from "lucide-react";
import { DialogActions } from "@veriq/ui";
import { TableFilters } from "../../components/TableFilters";
import { StatusTag } from "../../components/StatusTag";
import { TableActionCell, TableActionHeader, RowActions, RowActionSlot } from "../../components/TableActions";
import { useCollectionPage } from "../../components/collection-page";
import { pageQueryString, type Page } from "../../lib/page-query";
import { Button, Field, IconButton, Input } from "../../components";
import { ActionDialog } from "../../components/ActionDialog";
import { ErrorState } from "../../components/ErrorState";
import { FormDialog } from "../../components/FormDialog";
import { DataTable, Table, TableViewport, TableBody, TableStateCell } from "../../components/table-view";
import { useAction, Notice } from "../../components/ui";
import { useAppLocale } from "../../i18n/locale";
import { request } from "../../transport/api";
import { SettingsTabList, SettingsPanel } from "../../components/SettingsTabs";
import { useWorkspaceDirectory } from "../workspaces/WorkspaceDirectory";
import { SkillPreview, type Preview } from "./SkillPreview";
import "./skills.css";

export const maxSelectedSkills = 8;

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
    onClick: React.MouseEventHandler<HTMLButtonElement>;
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
    const [missingFile, setMissingFile] = useState(false);
    const uploadTrigger = useRef<HTMLButtonElement>(null);
    const [refreshFailedAt, setRefreshFailedAt] = useState(0);
    const [kinds, setKinds] = useState<string[]>([]),
        [upload, setUpload] = useState<Skill | null | undefined>(),
        [preview, show] = useState<{ skill: Skill; preview: Preview; trigger: HTMLButtonElement }>(),
        [removal, remove] = useState<Skill>();
    const picker = !personal && !manage;
    const base = personal ? "/account/skills" : path(workspace);
    const label = personal ? t("我的技能", "My skills") : t("工作区技能", "Workspace skills");
    const columnCount = manage ? 7 : 6;
    const selectionLabel = t("选中状态", "Selection");
    const isSelected = (item: Skill) => selected?.includes(item.versionId) ?? false;
    const selectionText = (active: boolean) => (active ? t("已选中", "Selected") : t("未选中", "Not selected"));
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
        unpaged: !personal,
        initial: { page: 1, pageSize: 10, search: initial },
        sorting: picker
            ? undefined
            : {
                  table: personal ? "personalSkills" : "workspaceSkills",
                  fields: {
                      createdAt: t("创建时间", "Created"),
                      revision: t("版本", "Version"),
                      kind: t("类型", "Type"),
                  },
              },
        gcTime: 0,
        queryFn: ({ signal, pageParam, unpaged }) =>
            request<Page<Skill>>(
                base +
                    pageQueryString({
                        ...pageParam,
                        ...(unpaged && { all: true, page: undefined, size: undefined }),
                        kinds: kinds.join(","),
                        manage: manage || undefined,
                        workspace: personal && workspace ? workspace : undefined,
                    }),
                "GET",
                undefined,
                signal,
            ),
    });
    // A failed refresh retains cached data. Hide stale actions and leave room for the table retry.
    const rows = listing.isSuccess ? listing.data.items : [];
    // The import receipt is final. A later list read can recover without uploading the archive again.
    async function refreshImports() {
        try {
            await listing.refetch();
        } catch (error) {
            setRefreshFailedAt(Date.now());
            throw error;
        }
    }
    // A revoked or deleted version can still be an Agent default. Only the
    // complete, unfiltered list can distinguish it from a hidden search result.
    const unavailable =
        manage && listing.isSuccess && !listing.params.q && !kinds.length
            ? selected?.filter((id) => !rows.some((row) => row.versionId === id))
            : undefined;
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
            {a.error && listing.dataUpdatedAt <= refreshFailedAt && !listing.error && (
                <div className="vq-skills-line">
                    <Notice
                        error={t(
                            "技能已导入，但列表刷新失败。请重试刷新，无需再次上传",
                            "Skills imported, but the list could not refresh. Retry without uploading again.",
                        )}
                    />
                    <Button
                        type="button"
                        tone="secondary"
                        disabled={a.busy || listing.isFetching}
                        onClick={() => {
                            uploadTrigger.current?.focus();
                            void a.run(refreshImports);
                        }}
                    >
                        {t("重试刷新", "Retry refresh")}
                    </Button>
                </div>
            )}
            {selected &&
                unavailable?.map((id) => (
                    <div key={id} className="vq-skills-line">
                        {t("默认版本已不可用", "Default version unavailable")} <code>{id}</code>
                        <Button
                            type="button"
                            tone="secondary"
                            aria-label={t("移除默认版本 ", "Remove default ") + id}
                            onClick={() => onSelect?.(selected.filter((key) => key !== id))}
                        >
                            {t("移除", "Remove")}
                        </Button>
                    </div>
                ))}
            {rows.some((item) =>
                personal ? typeof item.isLatest !== "boolean" : manage && typeof item.hasGrant !== "boolean",
            ) && <p role="alert">{t("请刷新以获取管理权限信息", "Refresh to load management permissions")}</p>}
            <DataTable
                label={label}
                view={{ ...listing.view, rows }}
                busy={listing.isFetching}
                exportAllowed={listing.isSuccess && (personal || exportAllowed)}
                exportColumns={
                    picker
                        ? undefined
                        : [
                              { label: t("名称", "Name"), value: (item) => item.name },
                              { label: t("编码", "Code"), value: (item) => item.code },
                              { label: t("版本", "Version"), value: (item) => "V" + item.revision },
                              { label: t("类型", "Type"), value: kindLabel },
                              { label: t("使用次数", "Uses"), value: (item) => item.uses },
                              ...(manage
                                  ? [{ label: selectionLabel, value: (item: Skill) => selectionText(isSelected(item)) }]
                                  : []),
                          ]
                }
                searchLabel={t("搜索名称或编码", "Search by name or code")}
                searchMaxLength={200}
                beforeDownload={
                    picker ? undefined : (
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
                    )
                }
                actions={
                    manage ? (
                        <Button
                            type="button"
                            tone="secondary"
                            disabled={!selected?.length}
                            onClick={() => onSelect?.([])}
                        >
                            {t("清空默认版本", "Clear default skills")}
                        </Button>
                    ) : (
                        personal && (
                            <Button
                                ref={uploadTrigger}
                                type="button"
                                onClick={() => {
                                    setSelectedFile(undefined);
                                    setMissingFile(false);
                                    setUpload(null);
                                }}
                            >
                                <Upload size={16} aria-hidden="true" />
                                {t("上传技能", "Upload skill")}
                            </Button>
                        )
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
                                {manage && <th className="vq-table-compact vq-table-center">{selectionLabel}</th>}
                                <TableActionHeader />
                            </tr>
                        </thead>
                        <TableBody columns={columnCount} loading={listing.isPending}>
                            {rows.map((item) => {
                                const active = isSelected(item);
                                const enabled = personal ? item.enabled : item.permitted;
                                const canRevokeReview = item.reviewRequested && !item.shared;
                                return (
                                    <tr key={item.versionId}>
                                        <td>{item.name}</td>
                                        <td>
                                            <code>{item.code}</code>
                                        </td>
                                        <td>V{item.revision}</td>
                                        <td>{kindLabel(item)}</td>
                                        <td>{item.uses}</td>
                                        {manage && (
                                            <td className="vq-table-center">
                                                <StatusTag tone={active ? "success" : "neutral"}>
                                                    {selectionText(active)}
                                                </StatusTag>
                                            </td>
                                        )}
                                        <TableActionCell>
                                            <RowActions>
                                                <SkillAction
                                                    label={t("查看", "View")}
                                                    icon={Eye}
                                                    disabled={!workspace || a.busy}
                                                    onClick={(event) => {
                                                        const trigger = event.currentTarget;
                                                        void a.submit(
                                                            async () => {
                                                                const url = path(workspace) + "/" + item.versionId;
                                                                const preview = await request<Preview>(url);
                                                                show({ skill: item, preview, trigger });
                                                            },
                                                            { waitingFrom: trigger, dismissible: false },
                                                        );
                                                    }}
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
                                                                        setMissingFile(false);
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
                                                                        canRevokeReview
                                                                            ? t("撤回审核授权", "Revoke review access")
                                                                            : t("申请审批", "Request approval")
                                                                    }
                                                                    icon={canRevokeReview ? Undo2 : Send}
                                                                    disabled={a.busy || !workspace || !item.enabled}
                                                                    onClick={() =>
                                                                        mutate(
                                                                            item,
                                                                            canRevokeReview ? "UNSHARE" : "REQUEST",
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
                                                        danger={active}
                                                        disabled={
                                                            !active &&
                                                            (!item.permitted ||
                                                                !item.enabled ||
                                                                selected.length >= maxSelectedSkills ||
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
                            {!rows.length && (
                                <tr>
                                    <TableStateCell colSpan={columnCount}>
                                        {listing.error && (
                                            <ErrorState error={listing.error} retry={() => void listing.refetch()} />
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
                            if (!file) {
                                setMissingFile(true);
                                event.currentTarget.querySelector<HTMLElement>(".vq-skill-drop")?.focus();
                                return;
                            }
                            void a.submit(async (done) => {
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
                                            `Imported ${result.imported} private document skills. ` +
                                                "Scripts and repository configuration were excluded.",
                                        ),
                                    );
                                }
                                await refreshImports();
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
                                "Describe when to use this skill, its inputs and expected results in up to " +
                                    "1,000 characters.",
                            )}
                        >
                            <textarea name="description" rows={3} defaultValue={upload?.description} maxLength={1000} />
                        </Field>
                        <SkillFile
                            missing={missingFile}
                            onChange={(file) => {
                                setMissingFile(false);
                                setSelectedFile(file);
                            }}
                        />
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
            {removal && (
                <ActionDialog
                    open
                    onOpenChange={(open) => {
                        if (!open) remove(undefined);
                    }}
                    title={t("删除该技能的全部版本？", "Delete all versions of this skill?")}
                    description={t(
                        `删除“${removal.name}”后工作区将无法继续使用。`,
                        `Workspaces will no longer be able to use “${removal.name}” after deletion.`,
                    )}
                    action={
                        <Button
                            tone="danger"
                            type="button"
                            disabled={a.busy}
                            onClick={() => mutate(removal, "DELETE", true)}
                        >
                            {t("确认删除", "Delete")}
                        </Button>
                    }
                />
            )}
            <FormDialog
                description={<span className="vq-visually-hidden">{t("技能文件预览", "Skill file preview")}</span>}
                open={!!preview}
                returnFocus={preview?.trigger}
                title={preview?.skill.name ?? t("技能", "Skill")}
                size={preview && preview.preview.manifest.files.length > 1 ? "extra-wide" : "wide"}
                className="vq-dialog-fixed-size vq-skill-preview-dialog"
                onOpenChange={() => show(undefined)}
            >
                {preview && (
                    <SkillPreview
                        key={preview.skill.versionId}
                        data={preview.preview}
                        close={() => show(undefined)}
                        url={path(workspace) + "/" + preview.skill.versionId}
                        description={preview.skill.description}
                        onOutput={onOutput}
                        t={t}
                    />
                )}
            </FormDialog>
        </div>
    );
}

function SkillFile({ missing, onChange }: { missing: boolean; onChange: (file?: File) => void }) {
    const t = useWords();
    const errorId = useId();
    const { getRootProps, getInputProps, isDragActive, acceptedFiles, fileRejections } = useDropzone({
        onDrop: (files) => onChange(files[0]),
        multiple: false,
        minSize: 1,
        maxSize: 10485760,
        validator: (file) =>
            /[.](zip|md)$/i.test(file.name) ? null : { code: "file-invalid-type", message: file.name },
        accept: { "text/markdown": [".md"], "application/zip": [".zip"] },
    });
    const invalid = missing || fileRejections.length > 0;
    return (
        <div
            {...getRootProps({
                className: "vq-skill-drop",
                role: "button",
                "aria-label": t("选择文件", "Browse file"),
                "aria-invalid": invalid || undefined,
                "aria-describedby": invalid ? errorId : undefined,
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
                    "支持 Markdown 或含 SKILL.md 的 ZIP，最大 10 MiB。单技能脚本须审批。新" +
                        "建时可上传含多个 skills/目录名/SKILL.md 的 ZIP，名称和编码用作前缀，仅导入 Markdown 文档。",
                    "Upload Markdown or a ZIP with SKILL.md, up to 10 MiB. Scripts require approval. " +
                        "For new skills, a ZIP with multiple skills/folder/SKILL.md entries imports Markdown only, " +
                        "using the name and code as prefixes.",
                )}
            </span>
            <u>{t("浏览文件", "Browse file")}</u>
            {invalid && (
                <span id={errorId} role="alert">
                    {t(
                        "请选择一个非空的 Markdown 或 ZIP 文件，最大 10 MiB",
                        "Choose one nonempty Markdown or ZIP file up to 10 MiB",
                    )}
                </span>
            )}
        </div>
    );
}
