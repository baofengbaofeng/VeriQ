import { useState, useEffect, useRef, useCallback } from "react";
import { DialogActions } from "@veriq/ui";
import { Button, Field, Input } from "../../components";
import { useAction } from "../../components/ui";
import { tx } from "../../i18n/locale";
import { deviceQuota, type Quota } from "./adapters";

export function DeviceQuota({ workspace, device }: { workspace: string; device: string }) {
    const input = useRef<HTMLInputElement>(null);
    const [saved, setSaved] = useState<Quota>();
    const [draft, setDraft] = useState("");
    const [failed, setFailed] = useState(false);
    const pending = useRef<AbortController>();
    const action = useAction();

    const load = useCallback(() => {
        pending.current?.abort();
        const request = new AbortController();
        pending.current = request;
        setFailed(false);
        setSaved(undefined);
        void deviceQuota(workspace, device, request.signal).then(
            (current) => {
                if (request.signal.aborted) return;
                setSaved(current);
                setDraft(String(current.quota));
            },
            () => {
                if (!request.signal.aborted) setFailed(true);
            },
        );
    }, [workspace, device]);
    useEffect(() => {
        load();
        return () => pending.current?.abort();
    }, [load]);
    const quota = Number(draft);
    const invalid = !Number.isInteger(quota) || quota < 1 || quota > 8;
    return (
        <form
            className="vq-runtime-form"
            onSubmit={(event) => {
                event.preventDefault();
                if (!saved || action.busy || invalid) return;
                if (!pending.current) return;
                const { signal } = pending.current;
                void action.submit(
                    async (complete) => {
                        const result = await deviceQuota(workspace, device, signal, {
                            revision: saved.revision,
                            quota,
                        });
                        if (!signal.aborted) {
                            setSaved(result);
                            setDraft(String(result.quota));
                            complete("Concurrency quota saved", () => {
                                // Save is disabled once the accepted value matches the field.
                                const field = input.current;
                                if (field && field.closest('[role="dialog"]') === document.activeElement) field.focus();
                            });
                        }
                    },
                    { waitingFrom: (event.nativeEvent as SubmitEvent).submitter, signal, dismissible: false },
                );
            }}
        >
            <Field
                required
                label={tx("Detail field label", { label: tx("Concurrency quota") })}
                invalid={!!saved && invalid}
                hint={tx("Concurrency quota range")}
            >
                <Input
                    ref={input}
                    required
                    type="number"
                    min={1}
                    max={8}
                    step={1}
                    disabled={action.busy || !saved}
                    value={draft}
                    onChange={(event) => setDraft(event.currentTarget.value)}
                />
            </Field>
            {failed && <p role="alert">{tx("Could not read the quota.")}</p>}
            <DialogActions>
                <Button type="button" tone="secondary" disabled={action.busy} onClick={load}>
                    {tx("Refresh")}
                </Button>
                <Button type="submit" disabled={action.busy || !saved || quota === saved.quota}>
                    {tx("Save")}
                </Button>
            </DialogActions>
        </form>
    );
}
