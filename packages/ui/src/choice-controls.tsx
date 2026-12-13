import { forwardRef, type InputHTMLAttributes } from "react";
import "./choice-controls.css";

type ChoiceProps = Omit<InputHTMLAttributes<HTMLInputElement>, "type">;

/**
 * Keep native form values, refs, and input events behind the shared checkbox appearance.
 */
export const Checkbox = forwardRef<HTMLInputElement, ChoiceProps>(({ className, ...props }, ref) => (
    <input {...props} ref={ref} type="checkbox" className={className ? `vq-choice ${className}` : "vq-choice"} />
));
Checkbox.displayName = "Checkbox";

/**
 * Radios with the same name retain mutual exclusion and standard arrow-key navigation.
 */
export const Radio = forwardRef<HTMLInputElement, ChoiceProps>(({ className, ...props }, ref) => (
    <input {...props} ref={ref} type="radio" className={className ? `vq-choice ${className}` : "vq-choice"} />
));
Radio.displayName = "Radio";
