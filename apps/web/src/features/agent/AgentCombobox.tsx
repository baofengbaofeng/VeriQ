/**
 * 模型和会话选择器沿用共享组合框，保留 Agent 的错误提示和空态文案。
 */
import type { ComponentProps } from "react";
import { SearchCombobox } from "../../components/SearchCombobox";
import { tx } from "../../locale";
import { AgentError } from "./feedback";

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
