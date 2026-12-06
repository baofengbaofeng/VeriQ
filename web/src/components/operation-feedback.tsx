/**
 * Operation results are shared by Web, desktop, and standalone mount entries; confirmed results can still be shown
 * when the triggering component unmounts, and multiple completions are confirmed one by one in arrival order.
 */
import { DialogDescription, DialogSurface } from "@veriq/ui";
import { createContext, useContext, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import * as Dialog from "@radix-ui/react-dialog";
import { tx, useAppLocale } from "../i18n/locale";
import { modalPageFocusFallback, useModalEscape } from "./modal-escape";
import "./operation-feedback.css";

/**
 * The caller publishes a safe summary after the current operation completes; the dialog does not read request bodies,
 * credential values, or runtime secrets, nor does it infer whether an unfinished operation succeeded.
 */
type OperationFeedback = {
    showSuccess: (message: string, onDismiss?: () => void) => void;
    showFailure: (message: string, trigger?: HTMLElement | null) => void;
    showPending: (message: string, options: PendingOptions) => PendingOperation;
};
type TerminalVariant = "success" | "failure";
type PendingOptions = { trigger: HTMLElement; onClose: () => void; dismissible?: boolean };
type OperationRetry = { message: string; onRetry: () => void };
type FeedbackMessage = string | { text: string; details: ReactNode };
/**
 * The handle updates only operations still in the queue; a retry read reuses that entry, preserving the original
 * trigger button's focus and the same modal window.
 */
export type PendingOperation = {
    update: (message: string) => void;
    complete: (
        variant: TerminalVariant,
        message: FeedbackMessage,
        retry?: OperationRetry,
        onDismiss?: () => void,
    ) => void;
    dismiss: () => void;
    withdraw: () => void;
};
type OperationResult = {
    id: symbol;
    variant: TerminalVariant | "pending";
    message: FeedbackMessage;
    onDismiss?: () => void;
    pending?: PendingOptions;
    trigger?: HTMLElement | null;
    retry?: OperationRetry;
};
const OperationFeedbackContext = createContext<OperationFeedback | null>(null);

function feedbackCopy({ variant, message }: OperationResult) {
    const copy = typeof message === "string" ? { text: message, details: null } : message;
    const localized = tx(copy.text).trim();
    const detail =
        variant === "failure"
            ? localized.replace(/^(?:Operation failed|操作失败)(?:[.。:：!！…]+|\r?\n|$)\s*/iu, "")
            : localized;
    return {
        ...copy,
        text:
            detail.replace(/(?<!\.)[.。]$/u, "") ||
            (variant === "failure" ? tx("Please try again, or contact your administrator") : ""),
    };
}

/**
 * Return a reference-stable result publication entry; when the shared dialog is not mounted, expose the mount error
 * immediately, avoiding a form completing a write without user feedback.
 */
export function useOperationFeedback() {
    const feedback = useContext(OperationFeedbackContext);
    if (!feedback) throw new Error("Operation feedback requires its application provider.");
    return feedback;
}

/**
 * The same focus trap presents submitted results in order. After the last result closes, return focus to the original
 * control that is still operable, or to the new page's main area.
 */
export function OperationFeedbackProvider({ children }: { children: ReactNode }) {
    useAppLocale();
    const [results, setResults] = useState<OperationResult[]>([]);
    const acknowledge = useRef<HTMLButtonElement>(null);
    const dialogContent = useRef<HTMLDivElement>(null);
    const returnFocus = useRef<HTMLElement | null>(null);
    const afterDismiss = useRef<(() => void)[]>([]);
    const feedback = useMemo<OperationFeedback>(() => {
        const append = (entry: Omit<OperationResult, "id">) => {
            const result = { ...entry, id: Symbol() };
            setResults((queue) => [...queue, result]);
            return result.id;
        };
        return {
            showSuccess: (message, onDismiss) => {
                append({ variant: "success", message, onDismiss });
            },
            showFailure: (message, trigger) => {
                append({ variant: "failure", message, trigger });
            },
            showPending: (message, options) => {
                const id = append({ variant: "pending", message, pending: options });
                // The same waiting entry turns into a result in place; a response arriving after closing cannot reopen
                // the dialog or rewrite other operation feedback in the same queue.
                const ownsPending = (entry: OperationResult) => entry.id === id && entry.variant === "pending";
                return {
                    update: (message) =>
                        setResults((queue) =>
                            queue.map((entry) => (ownsPending(entry) ? { ...entry, message } : entry)),
                        ),
                    complete: (variant, message, retry, onDismiss) =>
                        setResults((queue) =>
                            queue.map((entry) =>
                                ownsPending(entry) ? { ...entry, variant, message, retry, onDismiss } : entry,
                            ),
                        ),
                    dismiss: () =>
                        setResults((queue) =>
                            queue.filter((entry) => !ownsPending(entry) && !(entry.id === id && entry.retry)),
                        ),
                    withdraw: () => setResults((queue) => queue.filter((entry) => entry.id !== id)),
                };
            },
        };
    }, []);
    const current = results[0];
    const copy = current && feedbackCopy(current);
    const success = current?.variant === "success";
    const waiting = current?.variant === "pending";
    const retry = current?.variant === "failure" ? current.retry : undefined;
    const dismiss = () => {
        if (!current || (waiting && current.pending?.dismissible === false)) return;
        if (current.onDismiss) afterDismiss.current.push(current.onDismiss);
        if (waiting) current.pending?.onClose();
        setResults((queue) => queue.filter((entry) => entry.id !== current.id));
    };
    useModalEscape(dialogContent, current ? dismiss : undefined);
    const previousResult = useRef<OperationResult>();
    useLayoutEffect(() => {
        const previous = previousResult.current;
        previousResult.current = current;
        if (!previous || !current || (previous.id === current.id && previous.variant === current.variant)) return;
        // When the waiting entry turns into a result, keep the original dialog node and move focus from the
        // non-dismissible progress area to the newly enabled confirmation button.
        if (waiting && current.pending?.dismissible === false) dialogContent.current?.focus();
        else acknowledge.current?.focus();
    }, [current, waiting]);

    return (
        <OperationFeedbackContext.Provider value={feedback}>
            {children}
            <Dialog.Root
                open={!!current}
                onOpenChange={(open) => {
                    if (!open) dismiss();
                }}
            >
                {current && (
                    <DialogSurface
                        layout="feedback"
                        ref={dialogContent}
                        tabIndex={-1}
                        data-result={current.variant}
                        onEscapeKeyDown={(event) => {
                            if (waiting && current.pending?.dismissible === false) event.preventDefault();
                        }}
                        onPointerDownOutside={(event) => event.preventDefault()}
                        onOpenAutoFocus={(event) => {
                            event.preventDefault();
                            const previous = current.trigger ?? current.pending?.trigger ?? document.activeElement;
                            returnFocus.current = previous instanceof HTMLElement ? previous : null;
                            if (waiting && current.pending?.dismissible === false) dialogContent.current?.focus();
                            else acknowledge.current?.focus();
                        }}
                        onCloseAutoFocus={(event) => {
                            event.preventDefault();
                            // Radix returns focus with a delay; if the employee has already operated other
                            // controls by then, keep the current position to avoid interrupting subsequent
                            // keyboard interaction.
                            const active = document.activeElement;
                            const fallback = modalPageFocusFallback();
                            const previous = returnFocus.current;
                            if (
                                (active === document.body || active === fallback) &&
                                previous?.isConnected &&
                                previous !== document.body &&
                                !previous.matches(":disabled")
                            ) {
                                previous.focus({ preventScroll: true });
                            }
                            if (document.activeElement === document.body) {
                                fallback?.focus({ preventScroll: true });
                            }
                            returnFocus.current = null;
                            // Start subsequent drawers only after the result queue is empty and Radix has
                            // returned focus, avoiding two modals competing for focus and accessibility scope at
                            // once.
                            const continuations = afterDismiss.current.splice(0);
                            for (const continuation of continuations) continuation();
                        }}
                    >
                        {!waiting && (
                            <Dialog.Close type="button" className="vq-operation-close" aria-label={tx("Close")}>
                                <svg aria-hidden="true" width="20" height="20" viewBox="0 0 20 20" fill="none">
                                    <path d="m5 5 10 10M15 5 5 15" stroke="currentColor" strokeWidth="1.5" />
                                </svg>
                            </Dialog.Close>
                        )}
                        <div className="vq-operation-mark" aria-hidden="true">
                            <svg width="42" height="42" viewBox="0 0 42 42" fill="none" aria-hidden="true">
                                <circle
                                    cx="21"
                                    cy="21"
                                    r="17"
                                    stroke="currentColor"
                                    strokeWidth="2.5"
                                    strokeDasharray={waiting ? "75 32" : undefined}
                                />
                                {!waiting && (
                                    <path
                                        d={success ? "m13 21 5 5 11-11" : "m15 15 12 12m0-12L15 27"}
                                        stroke="currentColor"
                                        strokeWidth="2.5"
                                        strokeLinecap="round"
                                        strokeLinejoin="round"
                                    />
                                )}
                            </svg>
                        </div>
                        <Dialog.Title hidden>
                            {tx(
                                waiting
                                    ? "Operation in progress"
                                    : success
                                      ? "Operation succeeded"
                                      : "Operation failed",
                            )}
                        </Dialog.Title>
                        <DialogDescription
                            className="vq-operation-message"
                            aria-live={current.pending ? "polite" : undefined}
                        >
                            {copy?.text}
                        </DialogDescription>
                        {copy?.details && <div className="vq-operation-details">{copy.details}</div>}
                        <div className="vq-operation-actions">
                            {retry && (
                                <button
                                    type="button"
                                    className="vq-operation-acknowledge vq-operation-retry"
                                    onClick={() => {
                                        acknowledge.current?.focus();
                                        setResults((queue) =>
                                            queue.map((entry) =>
                                                entry.id === current.id
                                                    ? {
                                                          ...entry,
                                                          variant: "pending",
                                                          message: retry.message,
                                                          retry: undefined,
                                                      }
                                                    : entry,
                                            ),
                                        );
                                        retry.onRetry();
                                    }}
                                >
                                    {tx("Retry")}
                                </button>
                            )}
                            <Dialog.Close
                                type="button"
                                ref={acknowledge}
                                className="vq-operation-acknowledge"
                                disabled={waiting && current.pending?.dismissible === false}
                            >
                                {tx(waiting ? "Close" : "OK")}
                            </Dialog.Close>
                        </div>
                    </DialogSurface>
                )}
            </Dialog.Root>
        </OperationFeedbackContext.Provider>
    );
}
