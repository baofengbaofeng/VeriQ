import { useEffect } from "react";

const mark = "data-vq-native-invalid";

export function parseInputJson(value: string): unknown {
    try {
        return JSON.parse(value);
    } catch {
        return undefined;
    }
}

export function nonBlankTextPattern(maximum: number) {
    return String.raw`(?=.*\S).{1,${maximum}}`;
}

/**
 * Keep native submission constraints and render their feedback through the existing field styles.
 */
export function useInlineFormValidation() {
    useEffect(() => {
        const previous = new WeakMap<HTMLElement, string | null>();

        function clear(control: HTMLElement) {
            if (!previous.has(control)) return;
            const invalid = previous.get(control);
            // A controlled field can clear or replace its own error while the input event bubbles.
            if (control.getAttribute("aria-invalid") === "true") {
                if (invalid == null) control.removeAttribute("aria-invalid");
                else if (invalid !== "true") control.setAttribute("aria-invalid", invalid);
            }
            control.removeAttribute(mark);
            previous.delete(control);
        }

        function onInvalid(event: Event) {
            const input = event.target;
            if (
                !(
                    input instanceof HTMLInputElement ||
                    input instanceof HTMLTextAreaElement ||
                    input instanceof HTMLSelectElement
                )
            ) {
                return;
            }
            event.preventDefault();
            // Radix validates the hidden native select. The visible trigger owns the field's feedback and focus.
            const control =
                input instanceof HTMLSelectElement && input.getAttribute("aria-hidden") === "true"
                    ? (input.parentElement?.querySelector<HTMLElement>(".vq-select-trigger") ?? input)
                    : input;
            // Suppressing the native popup also suppresses the browser's focus transfer. Focus before
            // marking the field so the focusin listener doesn't immediately erase the new error.
            // Table rows can associate controls with a separate form using the form attribute.
            const first =
                input.form &&
                Array.from(input.form.elements).find((field) =>
                    field.matches("input:invalid, textarea:invalid, select:invalid"),
                );
            if (first === input) control.focus();
            if (!previous.has(control)) previous.set(control, control.getAttribute("aria-invalid"));
            control.setAttribute("aria-invalid", "true");
            control.setAttribute(mark, "");
        }

        function onFocus(event: FocusEvent) {
            if (event.target instanceof HTMLElement) clear(event.target);
        }

        // Enter can validate a field without moving focus. Clear its native error as soon as the edit is valid.
        function onInput(event: Event) {
            const input = event.target;
            if (
                (input instanceof HTMLInputElement || input instanceof HTMLTextAreaElement) &&
                previous.has(input) &&
                input.validity.valid
            ) {
                clear(input);
            }
        }

        function onReset(event: Event) {
            if (event.target instanceof HTMLFormElement) {
                for (const control of event.target.elements) {
                    if (control instanceof HTMLElement) clear(control);
                }
            }
        }

        const listener = new AbortController();
        const options = { capture: true, signal: listener.signal };
        document.addEventListener("invalid", onInvalid, options);
        document.addEventListener("focusin", onFocus, options);
        // React field handlers can call setCustomValidity while the event bubbles through the form.
        // Read the updated constraints after those handlers have run, including for a still-focused field.
        document.addEventListener("input", onInput, { signal: listener.signal });
        document.addEventListener("reset", onReset, options);
        return () => listener.abort();
    }, []);
}
