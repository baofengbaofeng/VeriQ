import { Radio, Tooltip } from "@veriq/ui";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useId } from "react";
import { request } from "../../transport/api";
import { Spinner } from "../../components/Spinner";
import { Notice, useAction } from "../../components/ui";
import { tx, useAppLocale } from "../../i18n/locale";
import { RuntimeRadioField } from "./RuntimeRadioField";

type Info = { headless?: boolean; health: string; headedAvailable: boolean; revision: number };

export function BrowserMode({ workspace, id, allowed }: { workspace: string; id: string; allowed: boolean }) {
    useAppLocale();
    const group = useId();
    const path = "/workspaces/" + workspace + "/devices/" + id + "/browser";
    const action = useAction();
    const cache = useQueryClient();
    const { data, refetch } = useQuery({
        queryKey: ["workspace", workspace, "browser", id],
        queryFn: ({ signal }) => request<Info>(path, "GET", undefined, signal),
        refetchInterval: 5000,
    });
    const switching = data?.health === "SWITCHING";
    const progress = switching
        ? tx(
              data.headless
                  ? "Waiting for the device to switch to headless mode"
                  : "Waiting for the device to switch to windowed mode",
          )
        : undefined;
    const disabled = !allowed || data?.headless == null || action.busy || switching;
    function select(headless: boolean) {
        if (!data || disabled || headless === data.headless || (!headless && !data.headedAvailable)) return;
        void action.submit(async (done) => {
            await request(path, "PUT", { revision: data.revision, headless });
            await refetch();
            await cache.invalidateQueries({ queryKey: ["workspace", workspace] });
            done(tx("Browser mode saved"));
        });
    }
    return (
        <section className="vq-runtime-browser-mode">
            <RuntimeRadioField
                id={group}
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
                            onChange={() => select(headless)}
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
            {data && !switching && data.health !== "READY" && (
                <p role="status">
                    {tx("Check runtime connectivity, browser binaries and dependencies")} · {data.health}
                </p>
            )}
            <Notice error={action.error} />
        </section>
    );
}
