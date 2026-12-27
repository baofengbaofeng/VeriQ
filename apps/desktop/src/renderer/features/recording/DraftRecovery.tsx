import { useId, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Button, PagedSearchCombobox, SourceEditor } from "@veriq/web/desktop";
import type { RecordingDraft } from "./draft-model";
import { desktopErrorMessage } from "../../../shared/desktop-errors";

type Scope = { workspaceId: string; owner: string; language: "zh" | "en" };

/**
 * Lists titles in the host's local draft directory for one owner. The revision invalidates
 * cached pages after a save. The selected draft supplies the label outside the current page.
 * Only the displayed ID is shortened. Selection and retrieval use the full business ID.
 */
export function RecordingDraftPicker({
    controlId,
    workspaceId,
    owner,
    language,
    draft,
    revision,
    busy,
    onChange,
}: Scope & {
    controlId: string;
    draft: RecordingDraft | undefined;
    revision: unknown;
    busy: boolean;
    onChange: (id: string) => void;
}) {
    return (
        <div className="vq-field recording-draft-picker" data-testid="recording-draft-select">
            <label htmlFor={controlId + "-draft"}>{language === "zh" ? "本机草稿" : "Local draft"}</label>
            <PagedSearchCombobox<{ id: string; label: string }>
                id={controlId + "-draft"}
                placeholder={language === "zh" ? "选择草稿" : "Choose draft"}
                toggleLabel={language === "zh" ? "本机草稿" : "Local draft"}
                queryKey={["workspace", workspaceId, "recording-drafts", owner, revision]}
                read={async (query) =>
                    (await window.veriq.recordingDraft({ workspaceId, owner, action: "page", query })) as {
                        items: { id: string; label: string }[];
                        totalPages: number;
                    }
                }
                rowId={(row) => row.id}
                columnHeaders={["ID", language === "zh" ? "用例名称" : "Case title"]}
                rowColumns={(row) => [row.id.slice(-12), row.label || (language === "zh" ? "未命名" : "Untitled")]}
                rowTooltip={(row) => [row.id, row.label].filter(Boolean).join(" · ")}
                fallbackLabel={draft ? draft.title || draft.id.slice(-12) : ""}
                {...(draft
                    ? {
                          fallbackColumns: [
                              draft.id.slice(-12),
                              draft.title || (language === "zh" ? "未命名" : "Untitled"),
                          ],
                      }
                    : {})}
                emptyLabel={language === "zh" ? "没有匹配的本机草稿" : "No matching local drafts"}
                loadingLabel={language === "zh" ? "正在加载…" : "Loading…"}
                portal
                value={draft ? draft.id : ""}
                disabled={busy}
                onChange={onChange}
            />
        </div>
    );
}

/**
 * Allows a member who retained view access to inspect one local draft. Keep the editor
 * unmounted during recovery because its migration and temporary choice tables require
 * write access. The host checks membership again on every read and explicit retry.
 */
export function DraftRecovery({ workspaceId, owner, language, archived }: Scope & { archived: boolean }) {
    const controlId = useId();
    const [id, setId] = useState("");
    // A selected draft contains the full recording. Release it when the observer leaves
    // and show access failures before any previously successful result for the same ID.
    const { data, error, isFetching, refetch } = useQuery({
        queryKey: ["workspace", workspaceId, "recording-recovery", owner, id],
        enabled: !!id,
        gcTime: 0,
        retry: false,
        queryFn: async () =>
            (await window.veriq.recordingDraft({ workspaceId, owner, action: "get", id })) as RecordingDraft,
    });
    const zh = language === "zh";
    return (
        <section className="panel recording-settings" data-testid="recording-recovery">
            <p role="status">
                {archived
                    ? zh
                        ? "工作区已归档，只能查看本机草稿"
                        : "This workspace is archived. Local drafts are read-only"
                    : zh
                      ? "当前没有编辑权限，只能查看本机草稿"
                      : "You have view access only. Local drafts are read-only"}
            </p>
            <RecordingDraftPicker
                controlId={controlId}
                workspaceId={workspaceId}
                owner={owner}
                language={language}
                draft={data}
                revision="read-only"
                busy={isFetching}
                onChange={setId}
            />
            {error ? (
                <div role="alert">
                    {desktopErrorMessage(error, language)}
                    <Button type="button" disabled={isFetching} onClick={() => void refetch()}>
                        {zh ? "重试读取草稿" : "Retry loading draft"}
                    </Button>
                </div>
            ) : (
                data && (
                    <SourceEditor
                        readOnly
                        automaticTabNavigation
                        label={zh ? "只读本机草稿" : "Read-only local draft"}
                        value={JSON.stringify(data, null, 2)}
                    />
                )
            )}
        </section>
    );
}
