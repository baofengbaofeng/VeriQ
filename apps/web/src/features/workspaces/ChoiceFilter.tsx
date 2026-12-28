import { ChoiceTooltip } from "@veriq/ui";
/**
 * Single-value filters inside a table filter popup share the inline label and compact radio menu.
 */
import { useId } from "react";
import { Button, Menu, MenuItem, MenuTrigger, Popover, SelectionIndicator } from "react-aria-components";
import { Field } from "../../components";

/**
 * The caller owns the filter value and translated options. The visible label identifies the filter category, and
 * the current selection updates in sync through the button text and accessible description.
 */
export function ChoiceFilter({
    label,
    value,
    onChange,
    choices,
    disabled,
}: {
    label: string;
    value: string;
    onChange: (value: string) => void;
    choices: readonly (readonly [string, string])[];
    disabled?: boolean;
}) {
    const id = useId();
    const summaryId = `${id}-value`;
    const active = (choices.find(([item]) => item === value) ?? choices[0])?.[1] ?? label;
    return (
        <div className="vq-workspace-filter">
            <Field label={label} htmlFor={id}>
                <MenuTrigger>
                    <Button
                        id={id}
                        className="vq-btn vq-btn-secondary"
                        isDisabled={disabled}
                        aria-describedby={summaryId}
                    >
                        <span id={summaryId}>{active}</span>
                        <svg aria-hidden="true" width="12" height="12" viewBox="0 0 12 12" fill="none">
                            <path d="m3 4.5 3 3 3-3" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
                        </svg>
                    </Button>
                    <Popover
                        className="vq-dropdown vq-workspace-filter-menu"
                        placement="bottom start"
                        offset={4}
                        style={{
                            minWidth: "min(var(--trigger-width), calc(100vw - 16px))",
                            maxWidth: "calc(100vw - 16px)",
                            zIndex: 1001,
                        }}
                    >
                        <Menu
                            aria-label={label}
                            selectionMode="single"
                            disallowEmptySelection
                            selectedKeys={[value || "all"]}
                            onSelectionChange={(keys) => {
                                if (keys === "all") return;
                                const selected = [...keys][0];
                                if (typeof selected === "string") onChange(selected === "all" ? "" : selected);
                            }}
                        >
                            {choices.map(([item, option]) => (
                                <ChoiceTooltip key={item || "all"} content={option}>
                                    <MenuItem id={item || "all"} className="vq-dropdown-item" textValue={option}>
                                        <span>{option}</span>
                                        <SelectionIndicator className="vq-dropdown-check">
                                            <svg
                                                aria-hidden="true"
                                                width="14"
                                                height="14"
                                                viewBox="0 0 14 14"
                                                fill="none"
                                            >
                                                <path
                                                    d="m3 7.5 2.5 2.5L11 4.5"
                                                    stroke="currentColor"
                                                    strokeWidth="1.5"
                                                    strokeLinecap="round"
                                                />
                                            </svg>
                                        </SelectionIndicator>
                                    </MenuItem>
                                </ChoiceTooltip>
                            ))}
                        </Menu>
                    </Popover>
                </MenuTrigger>
            </Field>
        </div>
    );
}
