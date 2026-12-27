import * as React from "react";
import { cva } from "class-variance-authority";
import { Tooltip } from "./Tooltip";

type Props = React.ButtonHTMLAttributes<HTMLButtonElement> & { tooltip?: string | undefined };

/**
 * Keep the native form, focus and tooltip behavior identical for each presentation.
 */
export const ButtonBase = React.forwardRef<HTMLButtonElement, Props>(
    ({ type = "button", tooltip, title, ...props }, ref) => {
        const element = <button ref={ref} type={type} {...props} />;
        const hint = tooltip ?? title;
        return hint ? <Tooltip content={hint}>{element}</Tooltip> : element;
    },
);
ButtonBase.displayName = "ButtonBase";

const button = cva("vq-button", {
    variants: {
        tone: {
            primary: "vq-primary",
            secondary: "vq-secondary",
            danger: "vq-danger",
        },
    },
    defaultVariants: { tone: "primary" },
});
export const Button = React.forwardRef<HTMLButtonElement, Props & { tone?: "primary" | "secondary" | "danger" }>(
    ({ tone, className, ...props }, ref) => <ButtonBase {...props} ref={ref} className={button({ tone, className })} />,
);
Button.displayName = "Button";
