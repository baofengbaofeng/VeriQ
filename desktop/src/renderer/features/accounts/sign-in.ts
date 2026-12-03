import type { useOperationFeedback } from "@veriq/web/desktop";

const bridge = window.veriq;

/**
 * Employee sign-in is started by the host in the system browser, and after success reads the member workspaces from the
 * shared business interface; closing the waiting dialog cancels authorization, while device enrollment remains
 * independent.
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
