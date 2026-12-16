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
            if (invalid == null) control.removeAttribute("aria-invalid");
            else control.setAttribute("aria-invalid", invalid);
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
            if (!previous.has(control)) previous.set(control, control.getAttribute("aria-invalid"));
            control.setAttribute("aria-invalid", "true");
            control.setAttribute(mark, "");
        }

        function onFocus(event: FocusEvent) {
            if (event.target instanceof HTMLElement) clear(event.target);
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
        document.addEventListener("reset", onReset, options);
        return () => listener.abort();
    }, []);
}
