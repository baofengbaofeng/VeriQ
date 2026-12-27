import type { ReactNode } from "react";

export function RuntimeRadioField({
    id,
    label,
    hint,
    children,
}: {
    id: string;
    label: string;
    hint: string;
    children: ReactNode;
}) {
    return (
        <div
            className="vq-runtime-radio-field"
            role="radiogroup"
            tabIndex={-1}
            aria-labelledby={id}
            aria-describedby={`${id}-hint`}
            aria-required="true"
        >
            <span id={id} className="vq-field-label">
                <span className="vq-field-required" aria-hidden="true">
                    *
                </span>
                {label}
            </span>
            <div className="vq-runtime-radio-options">{children}</div>
            <div id={`${id}-hint`} className="vq-field-hint">
                {hint}
            </div>
        </div>
    );
}
