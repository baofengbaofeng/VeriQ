/**
 * Reusable lightweight UI primitives provide alerts, native form fields, asynchronous action feedback, and a titled
 * Panel container. The components rely on the global style.css and let each page keep owning its business data.
 * They are not bound to a Workspace; error text prefers to display ApiError.message.
 */

import { useState, useCallback, useEffect, useRef, type FormEvent, type ReactNode } from "react";
import { ApiError } from "../transport/api";
import { tx } from "../i18n/locale";
import { Input, Field as FormField } from ".";
import { useOperationFeedback } from "./operation-feedback";

type CompleteAction = (message: string, onDismiss?: () => void) => boolean;
type WaitingAction = {
    waitingFrom: HTMLElement | null;
    signal?: AbortSignal;
    dismissible?: boolean;
    failureMessage?: (error: unknown) => string;
};
/**
 * Render the passed error and success messages under role=alert and role=status respectively, giving login, account,
 * and administrator forms a consistent feedback region that assistive technology can identify, while keeping the
 * message text determined by the calling page.
 * It renders only the passed strings and does no i18n; the caller is responsible for turning an ApiError into
 * readable text.
 */
export function Notice({ error, message }: { error?: string; message?: string }) {
    return (
        <>
            {error && <p role="alert">{tx(error)}</p>}
            {message && <p role="status">{tx(message)}</p>}
        </>
    );
}
/**
 * An uncontrolled input field with a label keeps the browser's required and length validation and selects maxLength
 * and autocomplete by field type; a short hint is shown inline, and longHint is collapsed into a "?" icon shown on
 * hover, giving ordinary authentication and account forms consistent operation hints. The field structure reuses the
 * component library's Field and Input to avoid reimplementing label, hint, and focus styles.
 * It is used for authentication, account, and management forms; for resource DSL editing, use the RHF fields in
 * features/resources/fields instead.
 */
export function Field({
    name,
    label,
    type = "text",
    minLength,
    hint,
    longHint,
}: {
    name: string;
    label: string;
    type?: string;
    minLength?: number;
    hint?: string;
    longHint?: string;
}) {
    return (
        <FormField label={label} htmlFor={name} hint={hint} longHint={longHint} required>
            <Input
                id={name}
                name={name}
                type={type}
                required
                minLength={minLength}
                maxLength={type === "password" ? 1024 : type === "email" ? 254 : 160}
                autoComplete={
                    type === "password"
                        ? name === "password"
                            ? "current-password"
                            : "new-password"
                        : name === "email"
                          ? "username"
                          : "off"
                }
            />
        </FormField>
    );
}
/**
 * Manage the asynchronous state of queries and writes in a unified way; only the latest action in the current mount
 * can publish results, and the caller decides the success copy after the server confirms the write.
 */
export function useAction() {
    const feedback = useOperationFeedback();
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState("");
    const mounted = useRef(false),
        generation = useRef(0);
    const disposeWaiting = useRef<() => void>();
    useEffect(() => {
        mounted.current = true;
        return () => {
            mounted.current = false;
            generation.current += 1;
            disposeWaiting.current?.();
        };
    }, []);
    /**
     * Each action executes immediately. Only the current generation may publish a confirmed result, while queries
     * continue to use inline errors to preserve retries; refresh failures after a result is confirmed are handled by
     * the query area.
     * When a result closes, delivery continues only while the same action still owns it; leaving the page or starting
     * a new action does not restore the old interface.
     */
    const execute = useCallback(
        async (fn: (complete: CompleteAction) => Promise<void>, dialog: boolean, options?: WaitingAction) => {
            if (!mounted.current || options?.signal?.aborted) return;
            const request = ++generation.current;
            const current = () => mounted.current && generation.current === request;
            disposeWaiting.current?.();
            const trigger = options?.waitingFrom ?? document.activeElement;
            let waitingClosed = false;
            const waiting =
                options && trigger instanceof HTMLElement
                    ? feedback.showPending("Working…", {
                          trigger,
                          dismissible: options.dismissible,
                          onClose: () => {
                              waitingClosed = true;
                          },
                      })
                    : undefined;
            const dispose = () => {
                waiting?.dismiss();
                options?.signal?.removeEventListener("abort", dispose);
                if (disposeWaiting.current === dispose) disposeWaiting.current = undefined;
            };
            if (waiting) {
                disposeWaiting.current = dispose;
                options?.signal?.addEventListener("abort", dispose, { once: true });
            }
            setBusy(true);
            setError("");
            let succeeded = false;
            try {
                await fn((message, onDismiss) => {
                    if (!dialog || succeeded || !current() || options?.signal?.aborted || waitingClosed) return false;
                    succeeded = true;
                    const continuation =
                        onDismiss &&
                        (() => {
                            if (current() && !options?.signal?.aborted) onDismiss();
                        });
                    // Present the success result on the original waiting entry with the action to run after closing,
                    // avoiding focus and form input flicker caused by reopening the dialog.
                    if (waiting) waiting.complete("success", message, undefined, continuation);
                    else feedback.showSuccess(message, continuation);
                    return true;
                });
            } catch (e) {
                if (!current() || options?.signal?.aborted || (e instanceof DOMException && e.name === "AbortError"))
                    return;
                const message =
                    options?.failureMessage?.(e) ??
                    (e instanceof ApiError ? e.message : "Unable to reach VeriQ. Please try again.");
                if (!dialog || succeeded) setError(message);
                else if (waiting) waiting.complete("failure", message);
                else feedback.showFailure(message);
            } finally {
                dispose();
                if (current()) setBusy(false);
            }
        },
        [feedback],
    );
    const run = useCallback((fn: () => Promise<void>) => execute(fn, false), [execute]);
    const submit = useCallback(
        (fn: (complete: CompleteAction) => Promise<void>, options?: WaitingAction) => execute(fn, true, options),
        [execute],
    );
    return { busy, error, run, submit };
}
/**
 * Prevent the browser's default submit and, during this submit, read FormData into the string record used by ordinary
 * authentication and management forms, preserving the current values of uncontrolled fields without issuing requests
 * or submit state during input. It does not validate fields; required and length are handled by Field's native
 * required/minLength.
 */
export function values(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    return Object.fromEntries(new FormData(e.currentTarget)) as Record<string, string>;
}
/**
 * The panel keeps the level-one heading used for route focus. When there is a page-level action, place it next to the
 * heading; events, authorization, and action state remain owned by the page.
 */
export function Panel({
    title,
    hideTitle = false,
    action,
    children,
}: {
    title: string;
    hideTitle?: boolean;
    action?: ReactNode;
    children: ReactNode;
}) {
    const heading = (
        <h1 className={hideTitle ? "vq-visually-hidden" : undefined} tabIndex={-1}>
            {tx(title)}
        </h1>
    );
    return (
        <section className="panel">
            {action ? (
                <div className="vq-page-heading">
                    {heading}
                    {action}
                </div>
            ) : (
                heading
            )}
            {children}
        </section>
    );
}
