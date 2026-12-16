/**
 * Read-only projections can repeat the same visible record without exposing a unique database ID.
 */
export function keyedItems<T>(items: readonly T[], identity: (item: T) => string) {
    const counts = new Map<string, number>();
    return items.map((item) => {
        const id = identity(item);
        const occurrence = counts.get(id) ?? 0;
        counts.set(id, occurrence + 1);
        return { item, key: JSON.stringify([id, occurrence]) };
    });
}
