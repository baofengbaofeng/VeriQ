import "./spinner.css";

export function Spinner({
    label,
    className,
    size,
}: { label?: string; className?: string; size?: "compact" }) {
    return (
        <div
            className={className ? `vq-spinner ${className}` : "vq-spinner"}
            data-size={size}
            role="status"
            aria-hidden={label ? undefined : true}
            aria-label={label}
        >
            <svg aria-hidden="true" viewBox="0 0 24 24" fill="none">
                <path
                    d="M21 12a9 9 0 11-6.219-8.56"
                    stroke="currentColor"
                    strokeWidth="2"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                />
            </svg>
        </div>
    );
}
