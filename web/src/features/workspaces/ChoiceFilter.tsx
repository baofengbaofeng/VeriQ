/**
 * Single-value filters in workspace lists share the member page's inline label, compact trigger, and cross-layer
 * menu, so different tabs do not each maintain their own filter sizing.
 */
import { useId } from "react";
import * as DropdownMenu from "@radix-ui/react-dropdown-menu";
import { Button, Field } from "../../components";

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
                <DropdownMenu.Root>
                    <DropdownMenu.Trigger asChild>
                        <Button
                            id={id}
                            size="compact"
                            tone="secondary"
                            disabled={disabled}
                            aria-describedby={summaryId}
                        >
                            <span id={summaryId}>{active}</span>
                            <FilterChevron />
                        </Button>
                    </DropdownMenu.Trigger>
                    <DropdownMenu.Portal>
                        <DropdownMenu.Content
                            className="vq-dropdown vq-workspace-filter-menu"
                            align="start"
                            sideOffset={4}
                            collisionPadding={8}
                        >
                            <DropdownMenu.RadioGroup value={value} onValueChange={onChange}>
                                {choices.map(([item, option]) => (
                                    <DropdownMenu.RadioItem key={item} value={item} className="vq-dropdown-item">
                                        {option}
                                        <DropdownMenu.ItemIndicator className="vq-dropdown-check">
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
                                                    strokeLinejoin="round"
                                                />
                                            </svg>
                                        </DropdownMenu.ItemIndicator>
                                    </DropdownMenu.RadioItem>
                                ))}
                            </DropdownMenu.RadioGroup>
                        </DropdownMenu.Content>
                    </DropdownMenu.Portal>
                </DropdownMenu.Root>
            </Field>
        </div>
    );
}

/**
 * Single-select and multi-select filters use the same-sized chevron, and the icon does not participate in computing
 * the button name, avoiding screen readers announcing the expandable state twice.
 */
export function FilterChevron() {
    return (
        <svg aria-hidden="true" width="12" height="12" viewBox="0 0 12 12" fill="none">
            <path d="m3 4.5 3 3 3-3" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
        </svg>
    );
}
