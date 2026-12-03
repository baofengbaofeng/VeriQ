import { Outlet } from "react-router-dom";
import { PageBreadcrumb } from "./layout";
import { tx, useAppLocale } from "../i18n/locale";
import { LanguageDropdown } from "../i18n/locale-ui";
import { ThemeToggle } from "./theme-toggle";
import logoDark from "../../../assets/branding/verifyquality-logo-dark.svg";

/**
 * 认证布局：左深色品牌面板（白色 logo + 标语，装饰纯 CSS）在窄屏隐藏；右栏顶部放主题与语言控件，正文居中承载认证路由。
 */
export function AuthLayout() {
    useAppLocale();
    return (
        <div className="vq-auth">
            <aside className="vq-auth-panel">
                <img className="vq-auth-logo" src={logoDark} alt="VeriQ" />
                <p className="vq-auth-tagline">{tx("Reproducible verification, reliable software quality.")}</p>
            </aside>
            <main id="main-content" className="vq-auth-main" tabIndex={-1}>
                <div className="vq-auth-tools">
                    <ThemeToggle />
                    <LanguageDropdown />
                </div>
                <PageBreadcrumb />
                <div className="vq-auth-content">
                    <Outlet />
                </div>
            </main>
        </div>
    );
}
