export function pageSelection(selected: readonly string[], page: readonly string[], limit = Infinity) {
    const checked = page.length > 0 && page.every((id) => selected.includes(id));
    const partial = !checked && page.some((id) => selected.includes(id));
    const next = checked ? selected.filter((id) => !page.includes(id)) : [...new Set([...selected, ...page])];
    return { checked, partial, next, overLimit: next.length > limit };
}
