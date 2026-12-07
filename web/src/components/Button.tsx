/**
 * The site-wide button primitive centrally manages tone and presentation through class-variance-authority.
 * It defaults to type=button to prevent accidental submits inside forms; styles uniformly use the vq-btn prefix to
 * distinguish them from the shared package's button classes.
 */

import { forwardRef, type ButtonHTMLAttributes } from "react";
import { cva, type VariantProps } from "class-variance-authority";
import { Tooltip } from "./Tooltip";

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
export type ButtonProps = ButtonHTMLAttributes<HTMLButtonElement> & VariantProps<typeof button> & { tooltip?: string };

/**
 * The button has the primary tone by default and does not submit its owning form. The native type, disabled state, and
 * ref pass through to the actual button, preserving keyboard focus behavior.
 */
export const Button = forwardRef<HTMLButtonElement, ButtonProps>(
    ({ tone, size, className, type = "button", tooltip, title, ...props }, ref) => {
        const element = <button ref={ref} type={type} className={button({ tone, size, className })} {...props} />;
        const hint = tooltip ?? title;
        return hint ? <Tooltip content={hint}>{element}</Tooltip> : element;
    },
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
