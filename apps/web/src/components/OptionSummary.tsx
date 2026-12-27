import { Fragment, type ReactNode } from "react";
import { UuidText } from "@veriq/ui";
import { useAppLocale } from "../i18n/locale";
import "./option-grid.css";

type Summary = {
    primary?: string;
    code?: string;
    version?: string;
    details?: readonly string[];
    badge?: ReactNode;
};

export type SelectionSummary = (columns: readonly string[]) => Summary;

export const versionSummary: SelectionSummary = ([version, ...details]) => ({ version, details });

function defaultSummary(columns: readonly string[]): Summary {
    const [primary = "", ...details] = columns.filter((value) => value.trim());
    return { primary, details };
}

const separator = <span className="vq-option-separator">{" · "}</span>;

/**
 * The closed value uses the option's data, independently of the menu's column widths.
 */
export function OptionSummary({
    columns,
    format = defaultSummary,
    hiddenFromReader,
}: {
    columns: readonly string[];
    format?: SelectionSummary;
    hiddenFromReader?: boolean;
}) {
    const { language } = useAppLocale();
    const { primary, code: rawCode, version, details = [], badge } = format(columns);
    const code = rawCode?.trim();
    const name = primary?.trim() || code;
    return (
        <span className="vq-option-summary" aria-hidden={hiddenFromReader}>
            {name && (
                <span className="vq-option-name">
                    <UuidText withTooltip={false}>{name}</UuidText>
                </span>
            )}
            {code && code !== name && (
                <span className="vq-option-code">
                    {language === "zh" ? "（" : " ("}
                    <span>
                        <UuidText withTooltip={false}>{code}</UuidText>
                    </span>
                    {language === "zh" ? "）" : ")"}
                </span>
            )}
            {name && version && separator}
            {version && <span className="vq-option-version">{version.replace(/^v(?=\d)/, "V")}</span>}
            {details
                .filter((value) => value.trim())
                .map((detail, index) => (
                    // biome-ignore lint/suspicious/noArrayIndexKey: Each detail has a fixed position in the summary.
                    <Fragment key={index}>
                        {(name || version || index > 0) && separator}
                        <span className="vq-option-detail">
                            <UuidText withTooltip={false}>{detail}</UuidText>
                        </span>
                    </Fragment>
                ))}
            {badge && <span className="vq-option-badge">{badge}</span>}
        </span>
    );
}
