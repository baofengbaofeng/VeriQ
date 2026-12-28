import { LibraryPreview } from "../../components/attachments/PreviewButton";
import { ErrorState } from "../../components/ErrorState";
import { useQuery } from "@tanstack/react-query";
import { UuidText } from "@veriq/ui";
import { Table, TableBody, TableStateCell, TableViewport } from "../../components/table-view";
import { tx } from "../../i18n/locale";
import { request } from "../../transport/api";
import { stepFilePrefix, type StepManifest } from "../../transport/step-files";

export function RunStepFiles({ workspace, run, canPreview }: { workspace: string; run: string; canPreview: boolean }) {
    const files = useQuery({
        queryKey: ["workspace", workspace, "run-step-files", run],
        queryFn: ({ signal }) =>
            request<{ files: StepManifest }>(
                `/workspaces/${workspace}/runs/${run}/step-files`,
                "GET",
                undefined,
                signal,
            ),
    });
    const rows = files.isSuccess ? Object.entries(files.data.files ?? {}) : [];
    if (files.isSuccess && !rows.length) return null;
    const title = tx("Execution input files");
    return (
        <section>
            <h3>{title}</h3>
            <TableViewport>
                <Table aria-label={title}>
                    <thead>
                        <tr>
                            <th>{tx("Step input filename")}</th>
                            <th>{tx("Execution file version")}</th>
                            <th>{tx("Execution file default")}</th>
                            <th>SHA-256</th>
                        </tr>
                    </thead>
                    <TableBody columns={4} loading={files.isPending}>
                        {files.isError && (
                            <tr>
                                <TableStateCell colSpan={4}>
                                    <ErrorState
                                        error={new Error(tx("File history unavailable"))}
                                        retry={() => {
                                            document.activeElement?.closest<HTMLElement>('[role="tabpanel"]')?.focus();
                                            void files.refetch();
                                        }}
                                    />
                                </TableStateCell>
                            </tr>
                        )}
                        {rows.map(([path, file]) => (
                            <tr key={path}>
                                <td>
                                    {file.name}
                                    {canPreview && (
                                        <LibraryPreview
                                            workspace={workspace}
                                            name={file.name}
                                            version={file.versionId}
                                        />
                                    )}
                                </td>
                                <td>
                                    <UuidText>{file.versionId}</UuidText>
                                </td>
                                <td>
                                    {path === stepFilePrefix + file.versionId ? (
                                        tx("Execution file default")
                                    ) : (
                                        <>
                                            <UuidText>{path.slice(stepFilePrefix.length)}</UuidText> ·{" "}
                                            {tx("Execution file changed")}
                                        </>
                                    )}
                                </td>
                                <td>
                                    <code>{file.sha256}</code>
                                </td>
                            </tr>
                        ))}
                    </TableBody>
                </Table>
            </TableViewport>
        </section>
    );
}
