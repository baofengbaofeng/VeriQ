import { useEffect, useId, useState } from "react";
import { Button } from "./Button";
import { Field } from "./Field";
import { Input } from "./Input";
import icons from "../styles/admin-icons.svg?no-inline";
import "./one-time-token.css";

export function OneTimeTokenField({
    token,
    label,
    hideLabel = false,
    selectOnFocus = false,
    copyLabel,
    copiedLabel,
    copyError,
    copyValue,
    copiedDurationMs,
}: {
    token: string;
    label: string;
    hideLabel?: boolean;
    selectOnFocus?: boolean;
    copyLabel: string;
    copiedLabel: string;
    copyError: string;
    copyValue?: (value: string) => Promise<void>;
    copiedDurationMs?: number;
}) {
    const inputId = useId();
    const [copyResult, setCopyResult] = useState<"copied" | "failed">();
    useEffect(() => {
        if (copyResult !== "copied" || !copiedDurationMs) return;
        const timer = window.setTimeout(() => setCopyResult(undefined), copiedDurationMs);
        return () => window.clearTimeout(timer);
    }, [copyResult, copiedDurationMs]);

    async function copyToken() {
        try {
            if (copyValue) await copyValue(token);
            else await navigator.clipboard.writeText(token);
            setCopyResult("copied");
        } catch {
            setCopyResult("failed");
        }
    }

    const copied = copyResult === "copied";
    const content = (
        <>
            <div className="vq-one-time-token">
                <Input
                    id={inputId}
                    aria-label={hideLabel ? label : undefined}
                    readOnly
                    value={token}
                    onFocus={selectOnFocus ? (event) => event.currentTarget.select() : undefined}
                    autoComplete="off"
                    spellCheck={false}
                />
                <Button
                    className="vq-one-time-token-copy"
                    tone="ghost"
                    data-copied={copied || undefined}
                    onClick={() => void copyToken()}
                >
                    <svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="none">
                        {copied ? (
                            <use href={`${icons}#check`} />
                        ) : (
                            <g stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
                                <rect x="8" y="8" width="12" height="12" rx="2" />
                                <path d="M16 4H6a2 2 0 0 0-2 2v10" />
                            </g>
                        )}
                    </svg>
                    <span aria-live="polite">{copied ? copiedLabel : copyLabel}</span>
                </Button>
            </div>
            {copyResult === "failed" && <span role="alert">{copyError}</span>}
        </>
    );
    return hideLabel ? (
        content
    ) : (
        <Field label={label} htmlFor={inputId}>
            {content}
        </Field>
    );
}
