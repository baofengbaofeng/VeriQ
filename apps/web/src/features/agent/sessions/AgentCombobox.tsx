/**
 * The model and session selectors reuse the shared combobox, and the Agent layer supplies failure retry prompts,
 * loading information, and the corresponding empty-list state.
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
