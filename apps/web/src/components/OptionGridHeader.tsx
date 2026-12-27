/**
 * Keep the heading out of listbox navigation and the accessible names of the options.
 */
export function OptionGridHeader({ labels }: { labels: readonly string[] }) {
    return (
        <div className="vq-option-header" aria-hidden="true">
            {labels.map((label) => (
                <span key={label}>{label}</span>
            ))}
            <span />
        </div>
    );
}
