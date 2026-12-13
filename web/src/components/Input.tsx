/**
 * The text input primitive unifies native input border, padding, and focus styles for reuse by forms and toolbars. It
 * preserves native semantics for browser validation, autofill, and assistive technology, and the component only
 * appends visual class names without rebuilding input behavior.
 */

import { forwardRef, type InputHTMLAttributes, type TextareaHTMLAttributes } from "react";

/**
 * Concatenate the component class name with the caller's extra class name, removing empty values to output a single
 * string, so undefined does not enter the class attribute.
 */
function joinClass(base: string, extra?: string): string {
    return extra ? `${base} ${extra}` : base;
}

/**
 * Single-line text input; passes through all native input attributes and forcibly adds the vq-input base class.
 */
export const Input = forwardRef<HTMLInputElement, InputHTMLAttributes<HTMLInputElement>>(
    ({ className, ...props }, ref) => <input ref={ref} className={joinClass("vq-input", className)} {...props} />,
);
Input.displayName = "Input";

/**
 * Multi-line text input; passes through all native textarea attributes and forcibly adds the vq-input vq-textarea base
 * classes.
 */
export const Textarea = forwardRef<HTMLTextAreaElement, TextareaHTMLAttributes<HTMLTextAreaElement>>(
    ({ className, ...props }, ref) => (
        <textarea ref={ref} className={joinClass("vq-input vq-textarea", className)} {...props} />
    ),
);
Textarea.displayName = "Textarea";

export const FileInput = forwardRef<
    HTMLInputElement,
    Omit<InputHTMLAttributes<HTMLInputElement>, "type" | "value" | "defaultValue">
>(({ className, ...props }, ref) => (
    <Input ref={ref} type="file" className={joinClass("vq-file-input", className)} {...props} />
));
FileInput.displayName = "FileInput";
