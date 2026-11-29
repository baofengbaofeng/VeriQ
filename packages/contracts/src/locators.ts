/**
 * 从当前共享契约公开角色选项并检查固定选择器的引擎边界，使编辑器、编译器与执行器保持一致的取值约束。
 */
import schema from "../schemas/platform-v1.schema.json" with { type: "json" };
import type { LocatorV1 } from "./types.generated.js";

/**
 * 所有角色来自锁定 Playwright 的支持集合，契约测试核对工具链升级后的变化，避免手工维护子集遗漏有效角色。
 */
export const ariaRoles = Object.freeze(schema.$defs.LocatorV1.oneOf[1]!.properties.role!.enum) as readonly Extract<
    LocatorV1,
    { by: "role" }
>["role"][];

/**
 * 固定选择器禁止模板绑定和未被引号保护的跨引擎连接符，字符串内的相同字符按选择器字面量保留而不执行。
 */
export function isStaticLocatorSelector(value: string): boolean {
    if (!value.trim() || value.length > 4096 || value.includes("{{")) return false;
    let quote = "";
    for (let i = 0; i < value.length; i++) {
        const character = value[i]!;
        if (character === "\\") {
            i++;
            continue;
        }
        if (quote) {
            if (character === quote) quote = "";
            continue;
        }
        if (character === '"' || character === "'") {
            quote = character;
            continue;
        }
        if (character === ">" && value[i + 1] === ">") return false;
    }
    return true;
}
