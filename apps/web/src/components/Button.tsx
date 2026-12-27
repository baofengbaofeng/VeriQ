/**
 * The site-wide button primitive centrally manages tone and presentation through class-variance-authority.
 * It defaults to type=button to prevent accidental submits inside forms; styles uniformly use the vq-btn prefix to
 * distinguish them from the shared package's button classes.
 */

import { forwardRef, type ButtonHTMLAttributes, type ReactNode } from "react";
import { cva, type VariantProps } from "class-variance-authority";
import { ButtonBase } from "@veriq/ui";
import "./spinner.css";

/**
 * Keep the icon and its box mounted while the operation runs. Paths use a 16 by 16 viewBox.
 */
export function ButtonPath({ pending, d }: { pending: boolean; d?: string }) {
    return (
        <path
            className={pending ? "vq-button-arc" : undefined}
            d={pending ? "M14 8a6 6 0 1 1-6-6" : d}
            stroke="currentColor"
            strokeWidth="1.5"
            strokeLinecap="round"
            strokeLinejoin="round"
        />
    );
}

/**
 * Use the button's gap for spacing so the plus stays independent of the label font.
 */
export function AddIcon() {
    return (
        <svg aria-hidden="true" width="16" height="16" viewBox="0 0 16 16" fill="none">
            <ButtonPath pending={false} d="M8 3v10M3 8h10" />
        </svg>
    );
}

/**
 * Text-only actions retain the localized label for sizing and the accessible name.
 */
export function ButtonLabel({ pending, children }: { pending: boolean; children: ReactNode }) {
    if (!pending) return <>{children}</>;
    return (
        <span className="vq-pending-label">
            <span>{children}</span>
            <svg aria-hidden="true" width="16" height="16" viewBox="0 0 16 16" fill="none">
                <ButtonPath pending />
            </svg>
        </span>
    );
}

/**
 * Tone describes an operation's priority or risk. The size class controls icon-only hit areas and the alignment of
 * icons and labels. Buttons with visible text use the shared control dimensions.
 */
const button = cva("vq-btn", {
    variants: {
        tone: {
            primary: "vq-btn-primary",
            secondary: "vq-btn-secondary",
            danger: "vq-btn-danger",
            ghost: "vq-btn-ghost",
        },
        size: {
            regular: "vq-btn-regular",
        },
    },
    defaultVariants: { tone: "primary" },
});

/**
 * The button component preserves native attributes and also accepts a tone and a presentation size.
 */
export type ButtonProps = ButtonHTMLAttributes<HTMLButtonElement> &
    VariantProps<typeof button> & { tooltip?: string; pendingLabel?: string | undefined };

/**
 * The button has the primary tone by default and does not submit its owning form. The native type, disabled state, and
 * ref pass through to the actual button, preserving keyboard focus behavior.
 */
export const Button = forwardRef<HTMLButtonElement, ButtonProps>(
    ({ tone, size, className, pendingLabel, children, ...props }, ref) => (
        <ButtonBase
            ref={ref}
            className={button({ tone, size, className })}
            {...props}
            {...(pendingLabel !== undefined && { disabled: true, "aria-busy": true, "aria-description": pendingLabel })}
        >
            {pendingLabel !== undefined ? <ButtonLabel pending>{children}</ButtonLabel> : children}
        </ButtonBase>
    ),
);
Button.displayName = "Button";

/**
 * A row or toolbar action with an icon needs a name independent of its visual content.
 */
export const IconButton = forwardRef<HTMLButtonElement, ButtonProps & { "aria-label": string }>(
    ({ className, tone = "secondary", ...props }, ref) => (
        <Button
            {...props}
            ref={ref}
            tone={tone}
            className={className ? `vq-icon-button ${className}` : "vq-icon-button"}
        />
    ),
);
IconButton.displayName = "IconButton";
