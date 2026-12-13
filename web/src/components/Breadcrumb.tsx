import { Link } from "react-router-dom";
import { NavigationIcon } from "./NavigationIcon";

type BreadcrumbItem = { label: string; to?: string | undefined; state?: unknown };

export function Breadcrumb({ label, items }: { label: string; items: readonly BreadcrumbItem[] }) {
    return (
        <nav className="vq-breadcrumb" aria-label={label}>
            <ol>
                {items.map(({ label, to, state }, index) => {
                    const content = (
                        <>
                            {index === 0 && <NavigationIcon name="home" />}
                            {label}
                        </>
                    );
                    return (
                        <li key={label}>
                            {index > 0 && <NavigationIcon name="chevron-right" />}
                            {to ? (
                                <Link to={to} state={state}>
                                    {content}
                                </Link>
                            ) : (
                                <span aria-current={index === items.length - 1 ? "page" : undefined}>{content}</span>
                            )}
                        </li>
                    );
                })}
            </ol>
        </nav>
    );
}
