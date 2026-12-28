import { Fragment, type ElementType } from "react";
import { labels } from "./zh";
import { examples } from "./examples.zh";

export function chineseSample() {
    return typeof document !== "undefined" && document.documentElement.lang.startsWith("zh");
}

const copy: Readonly<Record<string, string>> = { ...examples, ...labels };
const units: Record<string, string> = { ms: "毫秒", s: "秒", m: "分钟", h: "小时", d: "天" };
function duration(value: string) {
    return value.replace(/(\d+(?:\.\d+)?)(ms|[smhd])\b/g, (_, amount, unit) => amount + " " + units[unit]);
}

// Format live counters and names from the same localized text as the associated control.
function chinese(key: string): string {
    if (Object.hasOwn(copy, key)) return copy[key];
    if (/^\d+(?:\.\d+)?(?:ms|[smhd])(?: \d+[smh])?$/.test(key)) return duration(key);
    if (!/[a-zA-Z]/.test(key)) return key;
    return key
        .replace(/^(.+) progress$/, (_, label) => chinese(label) + "进度")
        .replace(/^(\d+) words?$/, "$1 个词")
        .replace(/^(\d+) min$/, "$1 分钟")
        .replace(/^Working for (.+)$/, (_, time) => "已处理 " + duration(time))
        .replace(/^(\d+) in (\d+) months$/, "$2 个月内共 $1 次")
        .replace(/^(\d+) more$/, "另有 $1 项")
        .replace(/^\$([\d.]+)\/M$/, "每百万 $1 美元")
        .replace(/^([\d.]+)k$/, (_, amount) => String(Math.round(Number(amount) * 1000)))
        .replace(/^([\d.]+)M$/, (_, amount) => Math.round(Number(amount) * 100) + " 万")
        .replace(/^Support ticket #(\d+)$/, "支持工单 #$1")
        .replace(
            /^Step (\d+): what changed in (.+) this week\?$/,
            (_, n, topic) => `第 ${n} 步：本周${chinese(topic)}有哪些变化？`,
        )
        .replace(
            /^Two pull requests touched (.+)\. Both are merged, and the follow-up check on staging passed without new warnings\.$/,
            (_, topic) => `有两项合并请求涉及${chinese(topic)}，均已合并。预发布环境的后续检查通过，没有新增警告。`,
        )
        .replace(/^(Today|Yesterday) (\d\d:\d\d)$/, (_, day, time) => chinese(day) + " " + time)
        .replace(/^(\d+) days ago$/, "$1 天前")
        .replace(/^(\d+) minutes? ago$/, "$1 分钟前")
        .replace(/^(\d+) queued$/, "$1 条待发送")
        .replace(/^(\d+) vars?$/, "$1 个变量")
        .replace(/^(\d+)M ctx$/, (_, amount) => Number(amount) * 100 + " 万词元上下文")
        .replace(/^(\d+)k ctx$/, (_, k) => Number(k) / 10 + " 万词元上下文")
        .replace(/^Rename (.+)$/, (_, name) => "重命名“" + chinese(name) + "”")
        .replace(/^Delete (.+)$/, (_, name) => "删除“" + chinese(name) + "”")
        .replace(/^Restore to (.+)$/, (_, name) => "恢复到“" + chinese(name) + "”")
        .replace(/^Remove "(.+)" from the queue$/, (_, name) => "从队列移除“" + chinese(name) + "”")
        .replace(/^Forget "(.+)"$/, (_, name) => "忘记“" + chinese(name) + "”")
        .replace(/^remembered (\d+)$/, "已记住 $1 项")
        .replace(/^Try again with (.+)$/, (_, name) => "使用 " + chinese(name) + " 重试")
        .replace(/^Question (\d+) of (\d+)$/, "第 $1 题，共 $2 题")
        .replace(/^(\d+) of (\d+) steps$/, "已完成 $1 / $2 步")
        .replace(/^(\d+) (?:files|files changed)$/, "$1 个文件")
        .replace(/^(\d+) of (\d+) connected$/, "已连接 $1 / $2")
        .replace(/^(\d+) tools?$/, "$1 个工具")
        .replace(/^(\d+) tool calls?$/, "$1 次工具调用")
        .replace(/^(\d+) of (\d+) kept$/, "已保留 $1 / $2")
        .replace(/^(\d+) left to review$/, "还有 $1 处待审阅")
        .replace(/^Apply (\d+)$/, "应用 $1 处修改")
        .replace(/^Keep hunk (.+)$/, "保留差异块 $1")
        .replace(/^Discard hunk (.+)$/, "丢弃差异块 $1")
        .replace(/^Show (\d+) more$/, "再显示 $1 项")
        .replace(/^Playback speed, currently (.+) times$/, "播放速度，当前为 $1 倍速")
        .replace(
            /^(completed|running|failed), starts at (\d+)ms, runs (\d+)ms$/,
            (_, state, start, elapsed) =>
                `${state === "completed" ? "已完成" : state === "running" ? "运行中" : "已失败"}，从 ${start} 毫秒开始，耗时 ${elapsed} 毫秒`,
        )
        .replace(/^(\d+) in flight$/, "$1 项进行中")
        .replace(/^(\d+) ready$/, "$1 项已就绪")
        .replace(/^(\d+) new messages?$/, "$1 条新消息")
        .replace(/^(\d+) messages left$/, "剩余 $1 条消息")
        .replace(/^(\d+) tokens left$/, "剩余 $1 个词元")
        .replace(/^resets in (.+)$/, (_, time) => duration(time) + "后重置")
        .replace(/^([\d,]+) of ([\d,]+) messages used$/, "消息已用 $1 / $2")
        .replace(/^([\d,]+) of ([\d,]+) tokens used$/, "词元已用 $1 / $2")
        .replace(/^([\d,]+) of ([\d,]+) used$/, "已用 $1 / $2")
        .replace(/^([\d.,:]+) of ([\d.,:]+)$/, "$1 / $2")
        .replace(/^(.+) cost share$/, (_, model) => chinese(model) + " 费用占比")
        .replace(/^Source (\d+): (.+)$/, (_, num, title) => `来源 ${num}：${chinese(title)}`)
        .replace(/^(.+) relevance score$/, "$1 相关性评分")
        .replace(/^(\d+\/\d+) sections · (\d+) sources read$/, "$1 节 · 已阅读 $2 个来源")
        .replace(/^(\d+) src$/, "$1 个来源")
        .replace(/^Copy (.+)$/, (_, name) => "复制 " + chinese(name))
        .replace(/^Open image: (.+)$/, (_, name) => "打开图片：" + chinese(name))
        .replace(/^Play (.+)$/, (_, name) => "播放" + chinese(name))
        .replace(/^Pause (.+)$/, (_, name) => "暂停" + chinese(name))
        .replace(/^Map of (\d+) places$/, "地图，共 $1 个地点");
}

export function sampleText(value: string): string {
    if (!chineseSample()) return value;
    const key = value.trim();
    if (!key) return value;
    const localized = chinese(key);
    return localized === key ? value : value.replace(key, () => localized);
}

// Returning the complete string keeps the JSX translator from treating a search term as a sample label.
export function NoSearchMatch({ kind, query }: { kind: "thread" | "command" | "prompt"; query: string }) {
    const zh = chineseSample();
    if (kind === "thread") return zh ? `未找到与“${query}”匹配的会话` : `No thread matches “${query}”`;
    if (kind === "command") return zh ? `没有匹配的命令：“${query}”` : `No command matches “${query}”`;
    return zh ? `未找到匹配项：“${query}”` : `Nothing matches “${query}”`;
}

function text(value: unknown): unknown {
    if (Array.isArray(value)) return value.map(text);
    return typeof value === "string" ? sampleText(value) : value;
}

// Never rewrite IDs, URLs, selection values, user input or callbacks. Only the gallery's
// bundled elements use this JSX runtime. Native props and forwarded accessible labels share it.
export function localized(type: ElementType, props: unknown) {
    if (!chineseSample() || !props || typeof props !== "object") return props;
    const current = props as Record<string, unknown>;
    let next: Record<string, unknown> | undefined;
    for (const key of ["children", "aria-label", "aria-valuetext", "aria-description", "placeholder", "alt", "title"]) {
        if (key === "children" && typeof type !== "string" && type !== Fragment && typeof current[key] !== "string")
            continue;
        if (!Object.hasOwn(current, key)) continue;
        const translated = text(current[key]);
        if (translated !== current[key]) {
            next ??= { ...current };
            next[key] = translated;
        }
    }
    return next ?? props;
}
