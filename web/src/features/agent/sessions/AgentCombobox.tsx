/**
 * 模型和会话选择器复用共享组合框，Agent 层为它提供失败重试提示、加载信息和对应的列表空态。
 */
import type { ComponentProps } from "react";
import { SearchCombobox } from "../../../components/SearchCombobox";
import { tx } from "../../../i18n/locale";
import { AgentError } from "../feedback";

export function AgentCombobox({
    retry,
    ...props
}: Omit<ComponentProps<typeof SearchCombobox>, "errorContent" | "emptyLabel"> & { retry(): void }) {
    return (
        <SearchCombobox
            {...props}
            emptyLabel={tx("No conversations in this list.")}
            errorContent={<AgentError error={props.error} retry={retry} />}
        />
    );
}
