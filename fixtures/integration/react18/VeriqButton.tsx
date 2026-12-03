import { forwardRef, type ComponentPropsWithoutRef } from "react";
import { cva, type VariantProps } from "class-variance-authority";

// CVA is responsible only for presentation variants; the native button keeps focus, disabled, keyboard, and click
// semantics, and all data and aria attributes must pass through so that Radix asChild and the VeriQ catalog locate the
// same real DOM element. The composed className does not participate in test identity, and colors, layout, or
// translation text are never encoded into veriq-id. Tests may switch intent, but the accessible name and behavior of
// key interactions must stay the same. The component never adds random identifiers; the business page provides stable
// semantic anchors.
const styles = cva("rounded px-3 py-2 focus-visible:outline disabled:opacity-50", {
    variants: { intent: { primary: "bg-blue-700 text-white", quiet: "border" } },
    defaultVariants: { intent: "primary" },
});

/**
 * Native button props stay separate from CVA presentation parameters, and external callers can pass real button events
 * and accessible attributes; the ref must ultimately reach the button rather than stop at a wrapper div and break
 * focus restoration in overlays. type defaults to button, and form submission is an explicit choice made by the
 * business page. disabled keeps its native semantics, and aria-disabled is not used to disguise a button that is
 * actually clickable. No new dependency package is introduced; the example reuses the repository's existing React 18
 * and CVA baseline.
 */
export type VeriqButtonProps = ComponentPropsWithoutRef<"button"> & VariantProps<typeof styles>;

/**
 * This button hands the ref, events, and all standard data and aria attributes to the final interactive DOM, allowing
 * Radix Trigger or Close to merge behavior through asChild; callers need no force click or test-only bypass to
 * activate normal business interaction. Presentation parameters are consumed first, so intent never lands on the
 * element as a meaningless HTML attribute. Attribute pass-through preserves React's event merging chain, and overlays
 * still use normal keyboard and focus logic. children is rendered by React alone; the component never hands plain text
 * to an HTML parser.
 */
export const VeriqButton = forwardRef<HTMLButtonElement, VeriqButtonProps>(
    ({ intent, className, type = "button", ...props }, ref) => (
        <button ref={ref} type={type} className={styles({ intent, className })} {...props} />
    ),
);
VeriqButton.displayName = "VeriqButton";
