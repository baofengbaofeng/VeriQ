import { CollectionControls } from "../../collection-page";
/**
 * 顶栏提供成员空间菜单和居中的新建对话框。创建操作绑定当前登录身份，账户卸载后忽略旧结果，空间切换不打断请求。
 */
import { useEffect, useLayoutEffect, useRef, useState, type FormEvent } from "react";
import * as DropdownMenu from "@radix-ui/react-dropdown-menu";
import { Link } from "react-router-dom";
import icons from "../../admin-icons.svg?no-inline";
import { api, type Workspace } from "../../api";
import { Button, Field, Input } from "../../components";
import { tx } from "../../locale";
import { useAction } from "../../ui";
import { FormDialog } from "../../components/FormDialog";
import { useWorkspaceDirectory } from "./WorkspaceDirectory";
import "./workspace-management.css";

/**
 * 归档工作区继续出现在当前选择和成员目录中，两处共用一个本地化名称，方便用户辨认只读空间。
 */
function workspaceLabel(item: Workspace) {
    return item.archived ? `${item.name} ${tx("(Archived)")}` : item.name;
}

/**
 * 分页只更新菜单。键盘用户提交后从第一条新记录继续浏览，移动到别处或关闭菜单则不再转移焦点。
 */
function WorkspaceMenu() {
    const { workspace, items, choose, loading, error, retry, view } = useWorkspaceDirectory();
    const label = workspace ? workspaceLabel(workspace) : tx("Select Workspace");
    const trigger = useRef<HTMLButtonElement>(null);
    return (
        <DropdownMenu.Root modal={false}>
            <DropdownMenu.Trigger
                ref={trigger}
                className="vq-workspace-picker"
                data-workspace-id={workspace?.id ?? ""}
                aria-label={`${tx("Workspace")}: ${label}`}
                title={label}
            >
                <span>{label}</span>
                <svg aria-hidden="true" width="16" height="16">
                    <use href={`${icons}#account-chevron`} />
                </svg>
            </DropdownMenu.Trigger>
            <DropdownMenu.Portal>
                <DropdownMenu.Content
                    onCloseAutoFocus={(event) => {
                        // 旧菜单卸载回焦可能晚于同一入口的新菜单提交，此时不能把新选项焦点拉回触发器并关闭新菜单。
                        if (trigger.current?.getAttribute("aria-expanded") === "true") event.preventDefault();
                    }}
                    onKeyDown={(event) => {
                        if (event.target instanceof HTMLInputElement && event.key.length === 1) event.stopPropagation();
                    }}
                    className="vq-workspace-menu"
                    align="start"
                    sideOffset={4}
                    collisionPadding={8}
                >
                    <DropdownMenu.RadioGroup value={workspace?.id ?? ""} onValueChange={choose}>
                        {items.map((item) => {
                            const optionName = workspaceLabel(item);
                            return (
                                <DropdownMenu.RadioItem
                                    key={item.id}
                                    value={item.id}
                                    data-workspace-id={item.id}
                                    className="vq-menu-item"
                                    textValue={optionName}
                                    title={optionName}
                                >
                                    <span className="vq-workspace-option-name">{optionName}</span>
                                    <DropdownMenu.ItemIndicator className="vq-workspace-check">
                                        <svg aria-hidden="true" width="14" height="14">
                                            <use href={`${icons}#check`} />
                                        </svg>
                                    </DropdownMenu.ItemIndicator>
                                </DropdownMenu.RadioItem>
                            );
                        })}
                    </DropdownMenu.RadioGroup>
                    {!items.length && !error && (
                        <span className="vq-menu-item" role="status">
                            {tx(loading ? "Loading Workspaces…" : "No Workspaces yet.")}
                        </span>
                    )}
                    {error && (
                        <DropdownMenu.Item
                            className="vq-menu-item"
                            onSelect={(event) => {
                                event.preventDefault();
                                retry();
                            }}
                        >
                            {tx("Retry Workspaces")}
                        </DropdownMenu.Item>
                    )}
                    {view && <CollectionControls label={tx("Select Workspace")} view={view} />}
                </DropdownMenu.Content>
            </DropdownMenu.Portal>
        </DropdownMenu.Root>
    );
}

/**
 * 选择与创建都提交给同一个目录，创建失败仍保留当前表单；成功响应提供新实体，不依赖其出现在第一页。
 */
export function WorkspaceControls({ visible }: { visible: boolean }) {
    const { created } = useWorkspaceDirectory();
    const action = useAction();
    const [lifetime] = useState(() => new AbortController());
    const signal = lifetime.signal;
    useEffect(() => () => lifetime.abort(), [lifetime]);
    const trigger = useRef<HTMLButtonElement>(null);
    const commit = useRef(created);
    useLayoutEffect(() => {
        commit.current = created;
    }, [created]);
    const [open, setOpen] = useState(false);
    const busy = action.busy;
    async function submit(event: FormEvent<HTMLFormElement>) {
        event.preventDefault();
        if (busy || signal.aborted) return;
        const values = new FormData(event.currentTarget);
        const submitter = (event.nativeEvent as SubmitEvent).submitter;
        await action.submit(
            async (complete) => {
                const result = await api.createWorkspace(
                    { key: String(values.get("key")), name: String(values.get("name")) },
                    signal,
                );
                if (signal.aborted) return;
                complete("Workspace created", () => {
                    setOpen(false);
                    commit.current(result);
                });
            },
            { waitingFrom: submitter, signal, dismissible: false },
        );
    }
    return (
        <>
            {visible && <WorkspaceMenu />}
            <button
                ref={trigger}
                className="vq-workspace-icon"
                aria-label={tx("Add workspace")}
                title={tx("Add workspace")}
                type="button"
                aria-haspopup="dialog"
                onClick={() => setOpen(true)}
            >
                <svg aria-hidden="true" width="20" height="20" viewBox="0 0 20 20">
                    <path d="M10 4v12M4 10h12" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
                </svg>
            </button>
            <Link
                className="vq-workspace-icon"
                to="/workspaces"
                aria-label={tx("Workspace settings")}
                title={tx("Workspace settings")}
            >
                <svg aria-hidden="true" width="20" height="20">
                    <use href={`${icons}#settings`} />
                </svg>
            </Link>
            <FormDialog
                open={open}
                onOpenChange={setOpen}
                title={tx("Add workspace")}
                description={tx("One project is one Workspace. Membership controls access to its resources.")}
                busy={busy}
                onAfterClose={() => trigger.current?.focus({ preventScroll: true })}
            >
                <form className="vq-workspace-form vq-workspace-compact-form" onSubmit={(event) => void submit(event)}>
                    <Field htmlFor="workspace-key" label={tx("Key")} hint={tx("Workspace key guidance")} required>
                        <Input
                            id="workspace-key"
                            name="key"
                            required
                            pattern={String.raw`[A-Za-z_][A-Za-z0-9_.\-]*`}
                            maxLength={160}
                        />
                    </Field>
                    <Field htmlFor="workspace-name" label={tx("Name")} hint={tx("Workspace name guidance")} required>
                        <Input id="workspace-name" name="name" required maxLength={160} />
                    </Field>
                    <div className="vq-workspace-form-actions">
                        <Button size="regular" tone="secondary" disabled={busy} onClick={() => setOpen(false)}>
                            {tx("Cancel")}
                        </Button>
                        <Button type="submit" size="regular" disabled={busy}>
                            {tx("Create Workspace")}
                        </Button>
                    </div>
                </form>
            </FormDialog>
        </>
    );
}
