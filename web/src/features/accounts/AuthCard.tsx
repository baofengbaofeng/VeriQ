import type { ReactNode } from "react";
import { tx } from "../../i18n/locale";

/**
 * 认证卡片：渲染一级标题（tabIndex=-1 供跳转链接聚焦）与调用方表单内容，样式由 auth.css 的 vq-auth-card 承载。
 * title 沿用 Panel 语义——调用方传入已翻译文本，此处再次 tx 因别名映射保持幂等。
 */
export function AuthCard({ title, children }: { title: string; children: ReactNode }) {
    return (
        <section className="vq-auth-card">
            <h1 tabIndex={-1}>{tx(title)}</h1>
            {children}
        </section>
    );
}
