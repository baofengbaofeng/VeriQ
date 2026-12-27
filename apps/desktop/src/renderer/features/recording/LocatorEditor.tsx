import { Checkbox } from "@veriq/ui";
import type { LocatorV1 } from "@veriq/contracts";
import {
    isStaticLocatorSelector,
    AriaRoleCombobox,
    validateRecordingSchema,
    RecordingField as Field,
    RecordingSelect as Select,
    RecordingSelectItem as SelectItem,
    useAppLocale,
} from "@veriq/web/desktop";
import { useId } from "react";

const types: readonly LocatorV1["by"][] = ["veriqId", "role", "css", "xpath", "text", "label", "placeholder"];
const labels: Record<LocatorV1["by"], readonly [string, string]> = {
    veriqId: ["VeriQ-ID", "VeriQ-ID"],
    role: ["角色（ROLE）", "Role"],
    css: ["CSS", "CSS"],
    xpath: ["XPath", "XPath"],
    text: ["文本（TEXT）", "Text"],
    label: ["标签（LABEL）", "Label"],
    placeholder: ["占位文本（PLACEHOLDER）", "Placeholder"],
};

/**
 * Creates an independent locator configuration by explicit type, with new text types defaulting to exact matching; an
 * unknown type must error and cannot fall back to another engine.
 */
export function newLocator(by: string): LocatorV1 {
    if (by === "role") return { by, role: "button", exact: true };
    if (by === "css" || by === "xpath" || by === "veriqId") return { by, value: "" };
    if (by === "text" || by === "label" || by === "placeholder") return { by, value: "", exact: true };
    throw new Error("UNKNOWN_LOCATOR_TYPE");
}

/**
 * Reuses the static contract validation function built by the desktop sharing to avoid dynamic Ajv compilation in the
 * renderer, and additionally checks the engine boundary of the fixed selector.
 */
export function validLocator(locator: LocatorV1): boolean {
    return (
        !validateRecordingSchema("LocatorV1", locator).length &&
        (!(locator.by === "css" || locator.by === "xpath") || isStaticLocatorSelector(locator.value))
    );
}

/**
 * Desktop manual locators reuse shared fields and dropdown components, retaining invalid input and old role selections,
 * and use visible validation to prevent an invalid configuration from entering the draft.
 */
export function LocatorEditor({ locator, change }: { locator: LocatorV1; change(locator: LocatorV1): void }) {
    const id = useId();
    const { language } = useAppLocale();
    const index = language === "zh" ? 0 : 1;
    const invalid = (locator.by === "role" || locator.value.length > 0) && !validLocator(locator);
    return (
        <>
            <Field label={language === "zh" ? "定位方式" : "Locator type"} htmlFor={`${id}-type`} required>
                <Select
                    id={`${id}-type`}
                    value={locator.by}
                    onValueChange={(by) => change(newLocator(by))}
                    contentClassName="recording-locator-menu"
                    appearance="default-dropdown"
                    required
                >
                    {types.map((by) => (
                        <SelectItem key={by} value={by}>
                            {labels[by][index]}
                        </SelectItem>
                    ))}
                </Select>
            </Field>
            {locator.by === "role" ? (
                <>
                    <AriaRoleCombobox
                        label={language === "zh" ? "角色" : "Role"}
                        value={locator.role}
                        onValueChange={(role) => change({ ...locator, role })}
                    />
                    <Field
                        label={language === "zh" ? "可访问名称" : "Accessible name"}
                        htmlFor={`${id}-name`}
                        invalid={invalid}
                    >
                        <input
                            id={`${id}-name`}
                            aria-describedby={invalid ? `${id}-name-error` : undefined}
                            value={locator.name ?? ""}
                            maxLength={4096}
                            onChange={(event) => {
                                const { name: _previous, ...role } = locator;
                                change(event.target.value ? { ...role, name: event.target.value } : role);
                            }}
                        />
                    </Field>
                </>
            ) : (
                <Field
                    label={`${labels[locator.by][index]} · ${language === "zh" ? "值" : "Value"}`}
                    htmlFor={`${id}-value`}
                    required
                    invalid={invalid}
                    {...(locator.by === "css" || locator.by === "xpath"
                        ? {
                              hint:
                                  language === "zh"
                                      ? "固定选择器，不支持模板绑定或引擎串联。"
                                      : "Use a static selector without bindings or engine chains.",
                          }
                        : invalid
                          ? { hint: language === "zh" ? "请输入有效的定位值" : "Enter a valid locator value" }
                          : {})}
                >
                    <input
                        id={`${id}-value`}
                        required
                        value={locator.value}
                        maxLength={4096}
                        onChange={(event) => change({ ...locator, value: event.target.value })}
                    />
                </Field>
            )}
            {(locator.by === "role" ||
                locator.by === "text" ||
                locator.by === "label" ||
                locator.by === "placeholder") && (
                <label className="recording-inline">
                    <Checkbox
                        disabled={locator.by === "role" && !locator.name}
                        checked={locator.exact ?? locator.by !== "role"}
                        onChange={(event) => change({ ...locator, exact: event.target.checked })}
                    />
                    {language === "zh" ? "精确匹配" : "Exact match"}
                </label>
            )}
            {locator.by === "role" && invalid && (
                <p id={`${id}-name-error`} role="alert">
                    {language === "zh"
                        ? "请检查可访问名称中的数据或变量绑定"
                        : "Check the data or variable binding in the accessible name"}
                </p>
            )}
        </>
    );
}
