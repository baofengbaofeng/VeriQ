/**
 * The accompanying legend provides the values even when colors cannot be distinguished.
 */
export function BreakdownPie({
    slices,
    className,
    label,
}: {
    slices: readonly { value: number; color: string }[];
    className: string;
    label?: string;
}) {
    const total = slices.reduce((n, slice) => n + slice.value, 0);
    let sum = 0;
    const stops = slices
        .filter(({ value }) => value > 0)
        .map(({ value, color }) => {
            const start = sum;
            sum += value;
            return `${color} ${(start / total) * 100}% ${(sum / total) * 100}%`;
        });
    return (
        <div
            className={className}
            role="img"
            aria-label={label}
            aria-hidden={label ? undefined : true}
            style={{ background: stops.length ? `conic-gradient(${stops.join(", ")})` : "var(--vq-border)" }}
        />
    );
}
