import type { LocatorV1 } from "@veriq/contracts";
import {
    ariaRoles,
    isStaticLocatorSelector,
    ariaRoleDescriptions,
    validateRecordingSchema,
    RecordingField as Field,
    RecordingSelect as Select,
    RecordingSelectItem as SelectItem,
    useAppLocale,
} from "@veriq/web/desktop";
import { useId } from "react";

const types: readonly LocatorV1["by"][] = ["veriqId", "role", "css", "xpath", "text", "label", "placeholder"];
const labels: Record<LocatorV1["by"], readonly [string, string]> = {
    veriqId: ["veriqId", "veriqId"],
    role: ["角色（role）", "Role"],
    css: ["CSS", "CSS"],
    xpath: ["XPath", "XPath"],
    text: ["文本（text）", "Text"],
    label: ["标签（label）", "Label"],
    placeholder: ["占位文本（placeholder）", "Placeholder"],
};

/**
 * 按显式类型创建独立定位配置，新增文本方式默认精确匹配；未知类型必须报错，不能回退成其它引擎。
 */
export function newLocator(by: string): LocatorV1 {
    if (by === "role") return { by, role: "button", exact: true };
    if (by === "css" || by === "xpath" || by === "veriqId") return { by, value: "" };
    if (by === "text" || by === "label" || by === "placeholder") return { by, value: "", exact: true };
    throw new Error("UNKNOWN_LOCATOR_TYPE");
}

/**
 * 复用桌面共享构建的静态契约校验函数，避免 renderer 动态编译 Ajv，并补查固定选择器的引擎边界。
 */
export function validLocator(locator: LocatorV1): boolean {
    return (
        !validateRecordingSchema("LocatorV1", locator).length &&
        (!(locator.by === "css" || locator.by === "xpath") || isStaticLocatorSelector(locator.value))
    );
}

/**
 * 桌面手工定位复用共享字段和下拉组件，保留非法输入与旧角色选值，以可见校验阻止无效配置加入草稿。
 */
export function LocatorEditor({ locator, change }: { locator: LocatorV1; change(locator: LocatorV1): void }) {
    const id = useId();
    const { language } = useAppLocale();
    const index = language === "zh" ? 0 : 1;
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
                    <Field label={language === "zh" ? "角色" : "Role"} htmlFor={`${id}-role`} required>
                        <Select
                            id={`${id}-role`}
                            contentClassName="recording-locator-menu"
                            appearance="default-dropdown"
                            value={locator.role}
                            onValueChange={(role) => change({ ...locator, role: role as typeof locator.role })}
                            required
                        >
                            {!ariaRoles.includes(locator.role) && (
                                <SelectItem value={locator.role} disabled>
                                    {locator.role} — {language === "zh" ? "不支持的角色" : "Unsupported role"}
                                </SelectItem>
                            )}
                            {ariaRoles.map((role) => (
                                <SelectItem key={role} value={role}>
                                    {role} — {ariaRoleDescriptions[role][index]}
                                </SelectItem>
                            ))}
                        </Select>
                    </Field>
                    <Field label={language === "zh" ? "可访问名称" : "Accessible name"} htmlFor={`${id}-name`}>
                        <input
                            id={`${id}-name`}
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
                    {...(locator.by === "css" || locator.by === "xpath"
                        ? {
                              hint:
                                  language === "zh"
                                      ? "固定选择器，不支持模板绑定或引擎串联。"
                                      : "Static selector; no bindings or engine chains.",
                          }
                        : {})}
                >
                    <input
                        id={`${id}-value`}
                        required
                        value={locator.value}
                        maxLength={4096}
                        aria-invalid={!validLocator(locator)}
                        onChange={(event) => change({ ...locator, value: event.target.value })}
                    />
                </Field>
            )}
            {(locator.by === "role" ||
                locator.by === "text" ||
                locator.by === "label" ||
                locator.by === "placeholder") && (
                <label>
                    <input
                        type="checkbox"
                        disabled={locator.by === "role" && !locator.name}
                        checked={locator.exact ?? locator.by !== "role"}
                        onChange={(event) => change({ ...locator, exact: event.target.checked })}
                    />
                    {language === "zh" ? "精确匹配" : "Exact match"}
                </label>
            )}
            {!validLocator(locator) && (
                <p role="alert">
                    {language === "zh" ? "定位配置无效，请检查类型和值。" : "Invalid locator type or value."}
                </p>
            )}
        </>
    );
}
