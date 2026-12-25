export { useModalEscape } from "@veriq/ui";

/**
 * Forms and operation results both use the main area or its focusable heading as a temporary fallback position, so
 * focus can still be returned to the original entry after the form unmounts.
 */
export function modalPageFocusFallback() {
    return document.querySelector<HTMLElement>("main h1[tabindex='-1'], main[tabindex='-1']");
}
