import { Checkbox } from "@veriq/ui";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { request } from "../../transport/api";
import { Notice, useAction } from "../../components/ui";
import { useAppLocale } from "../../i18n/locale";
type Info = { headless?: boolean; health: string; headedAvailable: boolean; revision: number };
export function BrowserMode({ workspace, id, allowed }: { workspace: string; id: string; allowed: boolean }) {
    const path = "/workspaces/" + workspace + "/devices/" + id + "/browser";
    const zh = useAppLocale().language === "zh",
        action = useAction(),
        cache = useQueryClient();
    const { data, refetch } = useQuery({
        queryKey: ["workspace", workspace, "browser", id],
        queryFn: ({ signal }) => request<Info>(path, "GET", undefined, signal),
        refetchInterval: 5000,
    });
    const healthy = data?.health === "READY";
    return (
        <section className="vq-skills">
            <label className="vq-skills-line">
                <Checkbox
                    checked={data?.headless === true}
                    disabled={
                        !allowed ||
                        !data ||
                        data.headless == null ||
                        action.busy ||
                        data.health === "SWITCHING" ||
                        (data.headless && !data.headedAvailable)
                    }
                    onChange={() => {
                        if (data)
                            void action.submit(async (done) => {
                                await request(path, "PUT", { revision: data.revision, headless: !data.headless });
                                await refetch();
                                await cache.invalidateQueries({ queryKey: ["workspace", workspace] });
                                done(zh ? "浏览器模式已保存" : "Browser mode saved");
                            });
                    }}
                />
                {zh ? "启用无头浏览器（Headless）" : "Enable headless browser"}
            </label>
            <p>
                {zh
                    ? "仅对新领取的任务生效。窗口模式需要图形环境和完整的 Chromium。"
                    : "Applies to new claims. Windowed mode requires a display and full Chromium."}
            </p>
            {!healthy && (
                <p role="status">
                    {data?.health === "SWITCHING"
                        ? zh
                            ? "等待节点切换模式"
                            : "Waiting for the node to switch"
                        : zh
                          ? "请检查运行时连接、浏览器组件和系统依赖"
                          : "Check runtime connectivity, browser binaries and dependencies"}{" "}
                    · {data?.health}
                </p>
            )}
            <Notice error={action.error} />
        </section>
    );
}
