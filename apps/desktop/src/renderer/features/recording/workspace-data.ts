import type { DatasetV1, DatasetV2, ResourceDocumentV1 } from "@veriq/contracts";
import type { RecordingVersionOption } from "@veriq/web/desktop";

export type PublishedVersion = Omit<RecordingVersionOption, "content"> & {
    resourceId: string;
    content: ResourceDocumentV1;
};

export function datasetColumns(document: DatasetV1 | DatasetV2 | undefined): string[] {
    if (!document) return [];
    return Object.keys(document.schemaVersion === "1.0" ? document.columns : document.fields);
}

export function staticRowKeys(document: DatasetV1 | DatasetV2 | undefined): string[] {
    if (!document) return [];
    if (document.schemaVersion === "1.0") return document.rows.map(({ key }) => key);
    return document.source.kind === "STATIC" ? document.source.rows.map(({ key }) => key) : [];
}
