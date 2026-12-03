import { ApiError } from "../transport/api";
import { tx, useAppLocale } from "../i18n/locale";
import { Button } from "./Button";

/**
 * 查询失败时的告警与可选 retry 按钮，避免空白页吞掉 ApiError 信息。无 retry 时仅展示错误文本。
 * retry 由调用方绑定 refetch；本组件不直接触碰 adapter。
 */
export function ErrorState({ error, retry }: { error: Error; retry?: () => void }) {
    useAppLocale();
    return (
        <div role="alert">
            {requestErrorMessage(error)}
            {retry && (
                <Button tone="secondary" onClick={retry}>
                    {tx("重试 / Retry")}
                </Button>
            )}
        </div>
    );
}

/**
 * * 查询告警和操作结果共用同一安全错误摘要，让服务端错误代号与请求标识在弹窗迁移后仍可以核对。
 */
export function requestErrorMessage(error: unknown) {
    if (error instanceof ApiError)
        return tx("{{value0}} · {{value1}} · Request {{value2}}", {
            value0: error.code,
            value1: tx(error.message),
            value2: error.requestId,
        });
    return error instanceof Error ? tx(error.message) : tx("Operation failed");
}
