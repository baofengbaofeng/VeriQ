import { PreviewButton } from "../../../components/attachments/PreviewButton";
import type { PlatformComponents } from "@veriq/contracts";
import { UuidText } from "@veriq/ui";

import { useContext } from "react";
import { Link } from "react-router-dom";
import { Check, Download } from "lucide-react";
import { Button, IconButton, Tooltip } from "../../../components";
import { FormDialog } from "../../../components/FormDialog";
import { Sheet } from "../../../components/Sheet";
import { RowActions, TableActionCell, TableActionHeader } from "../../../components/TableActions";
import { useCollectionPage } from "../../../components/collection-page";
import { DataTable, Table, TableBody, TableStateCell, TableViewport } from "../../../components/table-view";
import { useTableTimestamp } from "../../../i18n/display-time-zone";
import { tx } from "../../../i18n/locale";
import { pageQueryString } from "../../../lib/page-query";
import { request } from "../../../transport/api";
import { Auth } from "../../accounts/auth-context";

import { resourceDetailHref } from "../../resources/resource-routes";

type S = PlatformComponents["schemas"];
export type Version = S["LibraryVersion"];
type Entry = S["LibraryFile"] | Version;
type Scope = { workspaceId: string; signal: AbortSignal };

function downloadPath(workspaceId: string, file: Entry) {
    const root = "/workspaces/" + workspaceId;
    if ("parentId" in file) {
        if (file.source === "REQUIREMENT")
            return root + "/requirement-documents/" + file.parentId + "/original?attachmentId=" + file.id;
        if (file.source === "DEFECT") return root + "/test-defects/" + file.parentId + "/attachments/" + file.id;
        if (file.source === "ASSISTANT")
            return root + "/agent/sessions/" + file.parentId + "/turns/" + file.turnId + "/attachments/" + file.id;
    }
    return root + "/attachment-library/" + file.id + "/content";
}

export function FileActions({ workspaceId, signal, file }: Scope & { file: Entry }) {
    const path = downloadPath(workspaceId, file);
    return (
        <>
            <PreviewButton path={path} size={file.sizeBytes} signal={signal} name={file.name} />
            <Tooltip content={tx("Download")}>
                <a
                    className="vq-icon-button vq-icon-link"
                    href={"/api/v1" + path}
                    download={file.name}
                    aria-label={tx("Download")}
                >
                    <Download size={16} />
                </a>
            </Tooltip>
        </>
    );
}

export function FileDetails({
    workspaceId,
    signal,
    file,
    history,
    download,
    choose,
    close,
}: Scope & {
    file: S["LibraryFile"];
    history: boolean;
    download: boolean;
    choose?: (row: Version) => void;
    close: () => void;
}) {
    const { user } = useContext(Auth);
    const timestamp = useTableTimestamp();
    const title = tx(history ? "File history" : "File references");
    const path =
        "/workspaces/" + workspaceId + "/attachment-library/" + file.id + (history ? "/versions" : "/references");
    const list = useCollectionPage<S["LibraryVersionPage"] | S["LibraryReferencePage"]>({
        queryKey: ["workspace", workspaceId, "attachment-library", user?.id, path],
        gcTime: 0,
        queryFn: ({ pageParam, signal: read }) =>
            request(path + pageQueryString(pageParam), "GET", undefined, AbortSignal.any([read, signal])),
    });
    const rows: (Version | S["LibraryReference"])[] = list.isError ? [] : (list.data?.items ?? []);
    const actions = history && !!(download || choose);
    const columns = history ? 4 + Number(actions) : 3;
    const content = (
        <div className="vq-library-details">
            {list.isError && (
                <p role="alert">
                    {tx("Library load failed")}{" "}
                    <Button tone="secondary" onClick={() => void list.refetch()}>
                        {tx("Retry")}
                    </Button>
                </p>
            )}
            <DataTable label={title} view={{ ...list.view, rows }} busy={list.isFetching}>
                <TableViewport>
                    <Table aria-label={title} appearance="standard">
                        <thead>
                            <tr>
                                <th>{tx("File version")}</th>
                                <th>{tx(history ? "Library filename" : "Reference target")}</th>
                                {history ? (
                                    <>
                                        <th>{tx("Uploaded by")}</th>
                                        <th>{tx("Upload date")}</th>
                                    </>
                                ) : (
                                    <th>{tx("Reference type")}</th>
                                )}
                                {actions && <TableActionHeader />}
                            </tr>
                        </thead>
                        <TableBody columns={columns} loading={list.isPending}>
                            {!rows.length && !list.isError && (
                                <tr>
                                    <TableStateCell colSpan={columns}>{tx("No file references")}</TableStateCell>
                                </tr>
                            )}
                            {rows.map((row) =>
                                "targetId" in row ? (
                                    <tr key={[row.id, row.targetId, row.revision].join("/")}>
                                        <td>V{row.version}</td>
                                        <td>
                                            <Link
                                                to={
                                                    row.kind === "RUN"
                                                        ? "/reports?workspaceId=" +
                                                          workspaceId +
                                                          "&runId=" +
                                                          row.targetId
                                                        : resourceDetailHref(row.kind, workspaceId, row.targetId)
                                                }
                                            >
                                                {row.kind === "RUN" ? (
                                                    <UuidText>{row.targetId}</UuidText>
                                                ) : (
                                                    row.name + " · " + (row.revision ? "v" + row.revision : tx("Draft"))
                                                )}
                                            </Link>
                                        </td>
                                        <td>
                                            {tx(
                                                {
                                                    CASE: "Case reference",
                                                    FLOW: "Flow reference",
                                                    RUN: "Execution reference",
                                                }[row.kind],
                                            )}
                                        </td>
                                    </tr>
                                ) : (
                                    <tr key={row.id}>
                                        <td>V{row.version}</td>
                                        <td>
                                            <Tooltip focusable content={row.name}>
                                                <span className="vq-library-filename">{row.name}</span>
                                            </Tooltip>
                                        </td>
                                        <td>{row.uploader}</td>
                                        <td>
                                            <time dateTime={row.createdAt}>{timestamp(row.createdAt)}</time>
                                        </td>
                                        {actions && (
                                            <TableActionCell>
                                                <RowActions>
                                                    {choose && (
                                                        <IconButton
                                                            aria-label={tx("Use this version")}
                                                            tooltip={tx("Use this version")}
                                                            onClick={() => choose(row)}
                                                        >
                                                            <Check size={16} />
                                                        </IconButton>
                                                    )}
                                                    {download && (
                                                        <FileActions
                                                            workspaceId={workspaceId}
                                                            file={row}
                                                            signal={signal}
                                                        />
                                                    )}
                                                </RowActions>
                                            </TableActionCell>
                                        )}
                                    </tr>
                                ),
                            )}
                        </TableBody>
                    </Table>
                </TableViewport>
            </DataTable>
        </div>
    );
    const dialog = { open: true, title, description: file.name, onOpenChange: (open: boolean) => !open && close() };
    // The picker already lives in a modal above the step drawer.
    return choose ? (
        <FormDialog {...dialog} size="extra-wide">
            {content}
        </FormDialog>
    ) : (
        <Sheet {...dialog} resizable>
            {content}
        </Sheet>
    );
}
