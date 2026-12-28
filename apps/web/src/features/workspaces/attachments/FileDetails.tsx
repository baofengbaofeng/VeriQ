import { PreviewButton } from "../../../components/attachments/PreviewButton";
import type { PlatformComponents } from "@veriq/contracts";
import { UuidText } from "@veriq/ui";

import { type RefObject, useContext, useRef } from "react";
import { Link } from "react-router-dom";
import { Check, Download } from "lucide-react";
import { Button, IconButton, Tooltip } from "../../../components";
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

/**
 * Keep the sheet mounted through close so its focus scope can return to the invoking row.
 */
export function FileDrawer({
    details,
    close,
    ...scope
}: Scope & {
    details?: { file: S["LibraryFile"]; history: boolean };
    download: boolean;
    close: () => void;
}) {
    return (
        <Sheet
            open={!!details}
            title={tx(details?.history ? "File history" : "File references")}
            description={details?.file.name}
            onOpenChange={(open) => !open && close()}
            resizable
        >
            {details && <FileDetails {...scope} {...details} close={close} />}
        </Sheet>
    );
}

export function FileDetails({
    workspaceId,
    signal,
    file,
    history,
    download,
    choose,
    back,
    close,
}: Scope & {
    file: S["LibraryFile"];
    history: boolean;
    download: boolean;
    choose?: (row: Version) => void;
    back?: RefObject<HTMLButtonElement>;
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
    const viewport = useRef<HTMLElement>(null);
    const columns = history ? 4 + Number(actions) : 3;
    return (
        <div className="vq-library-details">
            <DataTable
                label={title}
                view={{ ...list.view, rows }}
                busy={list.isFetching}
                actions={
                    choose && (
                        <Button ref={back} tone="secondary" onClick={close}>
                            {tx("Back to attachments")}
                        </Button>
                    )
                }
            >
                <TableViewport ref={viewport} as="section" aria-label={title} tabIndex={-1}>
                    <Table aria-label={title} appearance="standard">
                        <thead>
                            <tr>
                                <th className="vq-table-center vq-table-compact">{tx("File version")}</th>
                                <th>{tx(history ? "Library filename" : "Reference target")}</th>
                                {history ? (
                                    <>
                                        <th>{tx("Uploaded by")}</th>
                                        <th className="vq-table-compact">{tx("Upload date")}</th>
                                    </>
                                ) : (
                                    <th className="vq-table-compact">{tx("Reference type")}</th>
                                )}
                                {actions && <TableActionHeader />}
                            </tr>
                        </thead>
                        <TableBody columns={columns} loading={list.isFetching && !rows.length}>
                            {list.isError && (
                                <tr>
                                    <TableStateCell colSpan={columns}>
                                        <div role="alert" className="vq-query-error">
                                            <span>{tx("Library load failed")}</span>
                                            <Button
                                                tone="secondary"
                                                onClick={() => {
                                                    // Only the embedded picker has a Back button.
                                                    (back?.current ?? viewport.current)?.focus({ preventScroll: true });
                                                    void list.refetch();
                                                }}
                                            >
                                                {tx("Retry")}
                                            </Button>
                                        </div>
                                    </TableStateCell>
                                </tr>
                            )}
                            {!rows.length && !list.isError && (
                                <tr>
                                    <TableStateCell colSpan={columns} />
                                </tr>
                            )}
                            {rows.map((row) =>
                                "targetId" in row ? (
                                    <tr key={[row.id, row.targetId, row.revision].join("/")}>
                                        <td className="vq-table-center vq-table-compact">V{row.version}</td>
                                        <td>
                                            {row.kind === "RUN" ? (
                                                <Tooltip content={row.targetId} disableHoverableContent>
                                                    <Link
                                                        to={`/reports?workspaceId=${workspaceId}&runId=${row.targetId}`}
                                                        target={choose && "_blank"}
                                                        rel="noopener"
                                                    >
                                                        <UuidText withTooltip={false}>{row.targetId}</UuidText>
                                                    </Link>
                                                </Tooltip>
                                            ) : (
                                                <Link
                                                    to={resourceDetailHref(row.kind, workspaceId, row.targetId)}
                                                    target={choose && "_blank"}
                                                    rel="noopener"
                                                >
                                                    {row.name +
                                                        " · " +
                                                        (row.revision ? "v" + row.revision : tx("Draft"))}
                                                </Link>
                                            )}
                                        </td>
                                        <td className="vq-table-compact">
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
                                        <td className="vq-table-center vq-table-compact">V{row.version}</td>
                                        <td>
                                            <Tooltip focusable content={row.name}>
                                                <span className="vq-library-filename">{row.name}</span>
                                            </Tooltip>
                                        </td>
                                        <td>{row.uploader}</td>
                                        <td className="vq-table-compact">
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
}
