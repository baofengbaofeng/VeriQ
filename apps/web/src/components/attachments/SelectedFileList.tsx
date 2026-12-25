import { Trash2 } from "lucide-react";
import type { ReactNode } from "react";
import { tx } from "../../i18n/locale";
import { IconButton } from "../Button";
import { Tooltip } from "../Tooltip";
import icons from "../../styles/admin-icons.svg?no-inline";
import "./selected-file-list.css";

function fileIcon(name: string) {
    if (/\.(md|markdown|json|xml|yaml|yml|html|js|ts|py)$/i.test(name)) return "code";
    if (/\.(xls|xlsx|ods|csv|tsv)$/i.test(name)) return "table";
    if (/\.xmind$/i.test(name)) return "nav-workflow";
    if (/\.(zip|tar|gz|tgz)$/i.test(name)) return "archive";
    return "nav-document";
}

export function AttachmentFileRow({
    name,
    preview,
    children,
}: {
    name: string;
    preview?: ReactNode;
    children: ReactNode;
}) {
    return (
        <li>
            <svg aria-hidden="true" width="18" height="18" className="vq-selected-file-icon">
                <use href={`${icons}#${fileIcon(name)}`} />
            </svg>
            <Tooltip focusable content={name} disableHoverableContent>
                <span className="vq-selected-filename">{name}</span>
            </Tooltip>
            {preview}
            {children}
        </li>
    );
}

export function SelectedFileList({
    files,
    disabled,
    onRemove,
}: {
    files: readonly { id?: number; name: string; preview?: ReactNode; removeLabel?: string }[];
    disabled: boolean;
    onRemove: (index: number) => void;
}) {
    if (!files.length) return null;
    return (
        <ul className="vq-selected-files" aria-label={tx("Selected files")}>
            {files.map(({ id, name, preview, removeLabel }, index) => {
                const remove = removeLabel ?? tx("Remove value at {{position}}", { position: index + 1 });
                return (
                    // biome-ignore lint/suspicious/noArrayIndexKey: The same name or file version may be selected more than once.
                    <AttachmentFileRow key={id ?? name + "-" + index} name={name} preview={preview}>
                        <IconButton
                            type="button"
                            tone="danger"
                            aria-label={remove}
                            tooltip={remove}
                            disabled={disabled}
                            onClick={() => onRemove(index)}
                        >
                            <Trash2 aria-hidden="true" size={16} />
                        </IconButton>
                    </AttachmentFileRow>
                );
            })}
        </ul>
    );
}
