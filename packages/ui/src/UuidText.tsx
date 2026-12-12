import { Fragment } from "react";
import { Tooltip } from "./Tooltip";

const uuidPattern = /(?<![\da-f])[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}(?![\da-f])/gi;

/** Only the display string is abbreviated. Callers keep the original IDs for selection and transport. */
function uuidTail(uuid: string) {
    return uuid.slice(-12);
}

export function compactUuidText(text: string): string {
    return text.replace(uuidPattern, uuidTail);
}

/** Existing option and link tooltips can own the full label via withTooltip={false}. */
export function UuidText({
    children,
    withTooltip = true,
    abbreviate = true,
}: {
    children: string;
    withTooltip?: boolean;
    abbreviate?: boolean;
}) {
    const matches = [...children.matchAll(uuidPattern)];
    if (!matches.length) return <>{children}</>;
    let start = 0;
    return (
        <>
            {matches.map(({ 0: uuid, index }) => {
                const prefix = children.slice(start, index);
                start = index + uuid.length;
                const display = abbreviate ? uuidTail(uuid) : uuid;
                return (
                    <Fragment key={index}>
                        {prefix}
                        {abbreviate && withTooltip ? (
                            <Tooltip content={uuid}>
                                {/* biome-ignore lint/a11y/noNoninteractiveTabindex: focus reveals the complete identifier. */}
                                <span tabIndex={0} data-vq-identifier>
                                    {display}
                                </span>
                            </Tooltip>
                        ) : (
                            <span data-vq-identifier>{display}</span>
                        )}
                    </Fragment>
                );
            })}
            {children.slice(start)}
        </>
    );
}
