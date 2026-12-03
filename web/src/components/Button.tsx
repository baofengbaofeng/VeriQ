/**
 * The site-wide button primitive centrally manages tone and size through class-variance-authority, letting standalone
 * forms and dense tables choose their own operation specs.
 * It defaults to type=button to prevent accidental submits inside forms; styles uniformly use the vq-btn prefix to
 * distinguish them from the shared package's button classes.
 */

import { forwardRef, type ButtonHTMLAttributes } from "react";
import { cva, type VariantProps } from "class-variance-authority";

/**
 * Tone describes an operation's priority or risk, and size describes the actual click area. A size class is added only
 * when a size is explicitly passed, preserving the layout of existing entries.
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
            compact: "vq-btn-compact",
            regular: "vq-btn-regular",
        },
    },
    defaultVariants: { tone: "primary" },
});

/**
 * The button component preserves native button attributes and additionally accepts a tone and a size. The compact tier
 * is for row actions, and the regular tier is for forms or toolbars.
 */
export type ButtonProps = ButtonHTMLAttributes<HTMLButtonElement> & VariantProps<typeof button>;

/**
 * The button has the primary tone by default and does not submit its owning form. The native type, disabled state, and
 * ref pass through to the actual button, preserving keyboard focus behavior.
 */
export const Button = forwardRef<HTMLButtonElement, ButtonProps>(
    ({ tone, size, className, type = "button", ...props }, ref) => (
        <button ref={ref} type={type} className={button({ tone, size, className })} {...props} />
    ),
);
Button.displayName = "Button";
