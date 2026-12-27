import { LibraryPreview } from "../../../components/attachments/PreviewButton";
import { SelectedFileList } from "../../../components/attachments/SelectedFileList";
import { createContext, useContext, useEffect, useRef, useState } from "react";
import { useQueries, useQueryClient } from "@tanstack/react-query";
import { attachmentBatchCount, attachmentFileBytes } from "@veriq/contracts";
import { Field, FileInput } from "../../../components";
import { tx } from "../../../i18n/locale";
import { request } from "../../../transport/api";
import { type StepFile, stepFilePrefix, uploadStepFile } from "../../../transport/step-files";
import { AttachmentPicker } from "../../workspaces/attachments/AttachmentLibrary";
import { useVersionSource } from "../version-selection";

export const StepFilePending = createContext<(busy: boolean) => void>(() => {});
export function StepFileField({
    id,
    label,
    values,
    change,
}: {
    id: string;
    label: string;
    values: string[];
    change: (paths: string[]) => void;
}) {
    const { workspaceId, signal, canPreviewFiles } = useVersionSource();
    const notify = useContext(StepFilePending);
    const cache = useQueryClient();
    const pending = useRef<AbortController>();
    const [busy, setBusy] = useState(false);
    const [failed, setFailed] = useState(false);
    useEffect(
        () => () => {
            pending.current?.abort();
            notify(false);
        },
        [notify],
    );
    const paths = values.filter(Boolean);
    const keys = [...new Set(paths.filter((path) => path.startsWith(stepFilePrefix)))];
    const key = (path: string) => ["workspace", workspaceId, "step-file", path];
    const versions = useQueries({
        queries: keys.map((path) => ({
            queryKey: key(path),
            staleTime: Infinity,
            queryFn: ({ signal: read }: { signal: AbortSignal }) => {
                if (!/^step-files\/[0-9a-f-]{36}$/.test(path)) throw Error("INVALID_STEP_FILE");
                return request<StepFile>(`/workspaces/${workspaceId}/${path}`, "GET", undefined, read);
            },
        })),
    });
    async function upload(files: File[]) {
        if (!files.length || pending.current) return;
        if (
            files.length + paths.length > attachmentBatchCount ||
            files.some((f) => !f.size || f.size > attachmentFileBytes || [...f.name].length > 200)
        ) {
            setFailed(true);
            return;
        }
        const controller = new AbortController();
        pending.current = controller;
        const active = AbortSignal.any([controller.signal, signal]);
        setBusy(true);
        notify(true);
        setFailed(false);
        try {
            const next = [...paths];
            for (const file of files) {
                const version = await uploadStepFile(workspaceId, file, active);
                active.throwIfAborted();
                const path = stepFilePrefix + version.versionId;
                cache.setQueryData(key(path), version);
                next.push(path);
            }
            change(next);
        } catch {
            if (!active.aborted) setFailed(true);
        } finally {
            pending.current = undefined;
            if (!active.aborted) {
                setBusy(false);
                notify(false);
            }
        }
    }
    return (
        <Field htmlFor={id} label={label} required hint={tx("Step file limits")} invalid={failed}>
            <div className="vq-step-value-rows" data-step-file-busy={busy || undefined}>
                <FileInput
                    id={id}
                    multiple
                    disabled={busy || paths.length >= attachmentBatchCount}
                    onChange={(event) => {
                        const files = Array.from(event.currentTarget.files ?? []);
                        event.currentTarget.value = "";
                        void upload(files);
                    }}
                />
                <AttachmentPicker
                    workspaceId={workspaceId}
                    signal={signal}
                    disabled={busy || paths.length >= attachmentBatchCount}
                    choose={(version) => {
                        if (pending.current || signal.aborted || paths.length >= attachmentBatchCount) return;
                        setFailed(false);
                        change([...paths, stepFilePrefix + version.id]);
                    }}
                />
                {busy && <span role="status">{tx("Uploading step files")}</span>}
                {failed && <span role="alert">{tx("Step file upload failed")}</span>}
                <SelectedFileList
                    files={paths.map((path) => {
                        const query = versions[keys.indexOf(path)];
                        if (!query) return { name: path };
                        if (!query.data) return { name: query.isError ? tx("Step file unavailable") : tx("Loading…") };
                        const { name, versionId } = query.data;
                        return {
                            name,
                            preview: canPreviewFiles && (
                                <LibraryPreview
                                    workspace={workspaceId}
                                    version={versionId}
                                    name={name}
                                    signal={signal}
                                />
                            ),
                        };
                    })}
                    disabled={busy}
                    onRemove={(index) => change(paths.filter((_, position) => position !== index))}
                />
            </div>
        </Field>
    );
}
