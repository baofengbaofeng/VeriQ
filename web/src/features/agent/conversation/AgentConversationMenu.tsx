import { useRef } from "react";
import * as DropdownMenu from "@radix-ui/react-dropdown-menu";
import { IconButton } from "../../../components/Button";
import { tx } from "../../../i18n/locale";
import icons from "../../../styles/admin-icons.svg?no-inline";
import { BackgroundTasks, type useAgentTasks } from "../tasks/BackgroundTasks";

export function AgentConversationMenu({
    onRename,
    onRefresh,
    onArchive,
    refreshing,
    busy,
    tasks,
    editable,
    canReadAnalysis,
}: {
    onRename?: () => void;
    onRefresh: () => void;
    onArchive: () => void;
    refreshing: boolean;
    busy: boolean;
    tasks: ReturnType<typeof useAgentTasks>;
    editable: boolean;
    canReadAnalysis: boolean;
}) {
    const trigger = useRef<HTMLButtonElement>(null);
    const next = useRef<() => void>();
    return (
        <div className="vq-agent-more">
            <DropdownMenu.Root modal={false}>
                <DropdownMenu.Trigger asChild>
                    <IconButton
                        ref={trigger}
                        tone="ghost"
                        aria-label={tx("More conversation actions")}
                        tooltip={tx("More conversation actions")}
                    >
                        <svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="currentColor">
                            <circle cx="5" cy="12" r="1.6" />
                            <circle cx="12" cy="12" r="1.6" />
                            <circle cx="19" cy="12" r="1.6" />
                        </svg>
                    </IconButton>
                </DropdownMenu.Trigger>
                <DropdownMenu.Content
                    className="vq-dropdown vq-agent-more-menu"
                    align="end"
                    sideOffset={4}
                    onCloseAutoFocus={(event) => {
                        if (!next.current) return;
                        const action = next.current;
                        next.current = undefined;
                        event.preventDefault();
                        trigger.current?.focus({ preventScroll: true });
                        action();
                    }}
                >
                    {onRename && (
                        <DropdownMenu.Item
                            className="vq-dropdown-item"
                            onSelect={() => {
                                next.current = onRename;
                            }}
                        >
                            <svg aria-hidden="true" width="16" height="16">
                                <use href={`${icons}#edit`} />
                            </svg>
                            {tx("Rename conversation")}
                        </DropdownMenu.Item>
                    )}
                    <DropdownMenu.Item
                        className="vq-dropdown-item"
                        disabled={refreshing}
                        onSelect={() => {
                            next.current = onRefresh;
                        }}
                    >
                        <svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="none">
                            <path
                                d="M20 7v5h-5M4 17v-5h5M6.1 6.1A8 8 0 0 1 20 12M4 12a8 8 0 0 0 13.9 5.9"
                                stroke="currentColor"
                                strokeWidth="1.5"
                                strokeLinecap="round"
                            />
                        </svg>
                        {tx("Refresh conversation")}
                    </DropdownMenu.Item>
                    {tasks.enabled && (
                        <DropdownMenu.Item
                            className="vq-dropdown-item"
                            onSelect={() => {
                                next.current = () => tasks.setOpen(true);
                            }}
                        >
                            <svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="none">
                                <path
                                    d="m3 6 1.5 1.5L7 5M10 6h11M3 12l1.5 1.5L7 11M10 12h11M3 18l1.5 1.5L7 17M10 18h11"
                                    stroke="currentColor"
                                    strokeWidth="1.5"
                                    strokeLinecap="round"
                                />
                            </svg>
                            {tx("Background tasks")}
                        </DropdownMenu.Item>
                    )}
                    {editable && (
                        <DropdownMenu.Item
                            className="vq-dropdown-item"
                            disabled={busy}
                            onSelect={() => {
                                next.current = onArchive;
                            }}
                        >
                            <svg aria-hidden="true" width="16" height="16">
                                <use href={`${icons}#archive`} />
                            </svg>
                            {tx("Archive conversation")}
                        </DropdownMenu.Item>
                    )}
                </DropdownMenu.Content>
            </DropdownMenu.Root>
            <BackgroundTasks
                tasks={tasks}
                editable={editable}
                canReadAnalysis={canReadAnalysis}
                menuTrigger={trigger}
            />
        </div>
    );
}
