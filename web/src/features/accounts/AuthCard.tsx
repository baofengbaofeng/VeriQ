import type { ReactNode } from "react";
import { tx } from "../../i18n/locale";

/**
 * Auth card: renders the top-level heading (tabIndex=-1 so skip links can focus it) and the caller's form content;
 * styling is provided by the vq-auth-card class in auth.css.
 * title follows Panel semantics: the caller passes already-translated text, and the second tx call here stays
 * idempotent through alias mapping.
 */
export function AuthCard({ title, children }: { title: string; children: ReactNode }) {
    return (
        <section className="vq-auth-card">
            <h1 tabIndex={-1}>{tx(title)}</h1>
            {children}
        </section>
    );
}
