/**
 * Form fields are arranged by label, control, and operation hint. Short descriptions are shown directly, and the full
 * description opens through a focusable question mark below the control.
 * Help is separated from the label so the browser uses the field name as the control name, while the help button still
 * has its own name.
 */

import { Fragment, cloneElement, isValidElement, useId, type AriaAttributes, type ReactNode } from "react";
import { HelpIcon } from "@veriq/ui";
import { tx, useAppLocale } from "../i18n/locale";
import { Tooltip } from "./Tooltip";

/**
 * Establish an explicit label association using htmlFor and the control ID; when omitted, the native label wraps the
 * control. A short hint associates with a child control that can directly receive the attribute.
 * When longHint is passed, the full description opens by keyboard or pointer, and required shows a marker to the
 * left of the label text. Invalid fields highlight the existing hint.
 */
export function Field({
    label,
    htmlFor,
    hint,
    invalid,
    longHint,
    required,
    hideLabel,
    children,
}: {
    label: ReactNode;
    htmlFor?: string;
    hint?: string;
    invalid?: boolean;
    longHint?: string;
    required?: boolean;
    hideLabel?: boolean;
    children: ReactNode;
}) {
    useAppLocale();
    const hintId = useId();
    const shortHint = longHint ? undefined : hint;
    let control = children;
    // Preserve validation or status descriptions the caller has already associated; the added short hint is announced
    // together with them as the control description and does not enter the accessible name.
    if (
        (shortHint || invalid) &&
        isValidElement<Pick<AriaAttributes, "aria-describedby" | "aria-invalid">>(children) &&
        children.type !== Fragment
    ) {
        const describedBy = children.props["aria-describedby"];
        control = cloneElement(children, {
            ...(shortHint ? { "aria-describedby": describedBy ? `${describedBy} ${hintId}` : hintId } : {}),
            ...(invalid ? { "aria-invalid": true } : {}),
        });
    }
    const caption = (
        <span className="vq-field-label">
            {required ? (
                <span className="vq-field-required" aria-hidden="true">
                    *
                </span>
            ) : null}
            <span>{label}</span>
        </span>
    );
    return (
        <div className="vq-field" data-invalid={invalid ? "true" : undefined}>
            <label
                htmlFor={htmlFor}
                className={!htmlFor ? "vq-field-implicit" : hideLabel ? "vq-visually-hidden" : undefined}
            >
                {caption}
                {htmlFor ? null : control}
            </label>
            {htmlFor ? control : null}
            {shortHint ? (
                <span id={hintId} className="vq-field-hint">
                    {shortHint}
                </span>
            ) : null}
            {longHint ? (
                <Tooltip side="bottom" content={<span className="vq-field-help-text">{longHint}</span>}>
                    <button type="button" className="vq-hint-icon">
                        <span className="vq-visually-hidden">
                            {tx("Help for")} {label}
                        </span>
                        <HelpIcon />
                    </button>
                </Tooltip>
            ) : null}
        </div>
    );
}
