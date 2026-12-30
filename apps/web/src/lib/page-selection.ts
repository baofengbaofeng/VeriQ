/**
 * Compute the result of toggling this page while preserving selections on other pages. A partial
 * selection adds the missing page IDs. The caller can reject an over-limit proposal without silently
 * dropping existing choices.
 */
export function pageSelection(selected: readonly string[], page: readonly string[], limit = Infinity) {
    // An empty result has no selectable rows. Guard the vacuous truth of every so an empty page never
    // presents a checked control.
    const checked = page.length > 0 && page.every((id) => selected.includes(id));
    const partial = !checked && page.some((id) => selected.includes(id));
    // Deduplicate by full identity across pages. Repeated labels and shortened display IDs cannot
    // establish which records are already selected.
    const next = checked ? selected.filter((id) => !page.includes(id)) : [...new Set([...selected, ...page])];
    return { checked, partial, next, overLimit: next.length > limit };
}
