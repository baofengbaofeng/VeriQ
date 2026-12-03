/**
 * Radix handles menu pointer movement through programmatic focus, while the browser may retain the focus-visible state
 * of the previous keyboard operation. Record the menu interaction source so pure mouse movement shows a lighter hover
 * color and keyboard navigation immediately restores the focus fill. The marker on the root node is also readable by
 * options in a Portal.
 */

const popup = ".vq-menu, .vq-dropdown, .vq-select-content";
const trigger = '.vq-select-trigger, [aria-haspopup="menu"]';

/**
 * Update the menu marker before Radix handles the same event, so when the pointer opens the popover, even without
 * moving onto an option, it does not retain the keyboard fill color.
 * Pointer movement in other areas of the page does not change menu state; after closing, the next trigger operation
 * determines the input source again.
 */
function trackMenuInput(event: Event) {
    const target = event.target;
    const content = event.type === "pointermove" ? popup : `${popup}, ${trigger}`;
    if (!(target instanceof Element) || !target.closest(content)) return;
    document.documentElement.toggleAttribute("data-vq-pointer-menu", event.type !== "keydown");
}

document.addEventListener("pointermove", trackMenuInput, { capture: true, passive: true });
document.addEventListener("pointerdown", trackMenuInput, { capture: true, passive: true });
document.addEventListener("keydown", trackMenuInput, true);
