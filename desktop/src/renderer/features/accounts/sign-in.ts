import type { useOperationFeedback } from "@veriq/web/desktop";

const bridge = window.veriq;

/**
 * 员工登录由宿主启动系统浏览器，成功后读取共享业务接口的成员工作区；关闭等待弹窗会取消授权，设备登记仍保持独立。
 */
export async function signIn(
    trigger: HTMLElement,
    feedback: ReturnType<typeof useOperationFeedback>,
    language: "zh" | "en",
    connected: string,
) {
    const pending = feedback.showPending(
        language === "zh" ? "请在系统浏览器中完成登录。" : "Complete sign-in in your system browser.",
        {
            trigger,
            onClose: () => {
                void bridge.loginCancel();
            },
        },
    );
    try {
        await bridge.login();
        pending.complete("success", connected);
    } catch (failure) {
        pending.complete(
            "failure",
            language === "zh" ? "登录未完成，请重试。" : "Sign-in did not complete. Try again.",
        );
        throw failure;
    }
}
