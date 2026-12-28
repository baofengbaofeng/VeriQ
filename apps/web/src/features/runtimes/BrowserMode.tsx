import { Radio, Tooltip } from "@veriq/ui";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useId, useRef } from "react";
import { request } from "../../transport/api";
import { ErrorState } from "../../components/ErrorState";
import { Spinner } from "../../components/Spinner";
import { useAction } from "../../components/ui";
import { tx, useAppLocale } from "../../i18n/locale";
import { RuntimeRadioField } from "./RuntimeRadioField";

type Info = { headless?: boolean; health: string; headedAvailable: boolean; revision: number };

/**
 * Commits a browser preference independently of the drawer's unsaved device quota.
 * A successful write means the server accepted the requested mode. Keep both radios
 * disabled while polling for the device's acknowledgement.
 */
export function BrowserMode({ workspace, id, allowed }: { workspace: string; id: string; allowed: boolean }) {
    useAppLocale();
    const group = useId();
    const groupRef = useRef<HTMLDivElement>(null);
    const path = "/workspaces/" + workspace + "/devices/" + id + "/browser";
    const action = useAction();
    const cache = useQueryClient();
    const { data, error, refetch } = useQuery({
        queryKey: ["workspace", workspace, "browser", id],
        queryFn: ({ signal }) => request<Info>(path, "GET", undefined, signal),
        refetchInterval: 5000,
    });
    const switching = !error && data?.health === "SWITCHING";
    const progress = switching
        ? tx(
              data.headless
                  ? "Waiting for the device to switch to headless mode"
                  : "Waiting for the device to switch to windowed mode",
          )
        : undefined;
    const disabled = !allowed || !!error || data?.headless == null || action.busy || switching;
    function select(headless: boolean, trigger: HTMLInputElement) {
        if (!data || disabled || headless === data.headless || (!headless && !data.headedAvailable)) return;
        void action.submit(
            async (done) => {
                // Use the revision displayed when the operator chose a mode. The server
                // can reject a stale view or loss of a display even after the control was enabled.
                await request(path, "PUT", { revision: data.revision, headless });
                await refetch();
                await cache.invalidateQueries({ queryKey: ["workspace", workspace] });
                done(tx("Browser mode saved"), () => {
                    // While the device switches modes neither radio can accept focus.
                    if (trigger.isConnected && trigger.disabled) groupRef.current?.focus();
                });
            },
            { waitingFrom: trigger, dismissible: false },
        );
    }
    return (
        <section className="vq-runtime-browser-mode">
            <RuntimeRadioField
                id={group}
                groupRef={groupRef}
                label={tx("Detail field label", { label: tx("Browser mode") })}
                hint={tx("Applies to new claims. Windowed mode requires a display and full Chromium.")}
            >
                {[true, false].map((headless) => (
                    <label key={String(headless)} className="check">
                        <Radio
                            name={group}
                            value={headless ? "headless" : "windowed"}
                            checked={data?.headless === headless}
                            disabled={disabled || (!headless && !data?.headedAvailable)}
                            required
                            onChange={(event) => select(headless, event.currentTarget)}
                        />
                        {tx(headless ? "Headless" : "Windowed")}
                    </label>
                ))}
                {progress && (
                    <Tooltip focusable content={progress}>
                        <div className="vq-runtime-browser-progress" role="status" aria-label={progress}>
                            <Spinner />
                        </div>
                    </Tooltip>
                )}
            </RuntimeRadioField>
            {error && (
                <ErrorState
                    error={error}
                    retry={() => {
                        groupRef.current?.focus();
                        void refetch();
                    }}
                />
            )}
            {!error && data && !switching && data.health !== "READY" && (
                <p role="status">
                    {tx("Check runtime connectivity, browser binaries and dependencies")} · {data.health}
                </p>
            )}
        </section>
    );
}
