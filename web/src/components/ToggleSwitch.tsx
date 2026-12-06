import { forwardRef, type ComponentPropsWithoutRef } from "react";
import "./toggle-switch.css";

/**
 * Displays the checked state supplied by the caller, which owns any persistence and feedback.
 */
export const ToggleSwitch = forwardRef<
    HTMLButtonElement,
    ComponentPropsWithoutRef<"button"> & { label: string; checked: boolean }
>(({ label, checked, ...props }, ref) => (
    <button
        {...props}
        ref={ref}
        type="button"
        className="vq-toggle-switch"
        role="switch"
        aria-label={label}
        aria-checked={checked}
    />
));
ToggleSwitch.displayName = "ToggleSwitch";
