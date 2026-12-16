import adminIcons from "../styles/admin-icons.svg?no-inline";
/**
 * Menu icons reuse TailAdmin's outlines and the current text color; the readable name of a link or button always comes
 * from its text.
 */
export function NavigationIcon({ name }: { name: string }) {
    return (
        <svg className="vq-nav-icon" aria-hidden="true" width="16" height="16">
            <use href={`${adminIcons}#${name}`} />
        </svg>
    );
}
