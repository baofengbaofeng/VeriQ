import type { RuntimeDistribution } from "./runtime.ts";

const nativeCapabilities = new WeakMap<RuntimeDistribution, string>();

/**
 * 发行解析器在完整库存核验后按原发行对象登记原生模块路径，同字段的对象副本读不到这条登记。
 */
export function registerNativeAddon(distribution: RuntimeDistribution, path: string): void {
    nativeCapabilities.set(distribution, path);
}

/**
 * 原生能力只属于本解析器完整核验后返回的发行对象，不能靠具有相同字段的档案 JSON 或调用者自报路径获得；
 * 此取值接口不重新搜索源码、全局模块或配置目录，也不把完整性校验误称为发布签名。
 */
export function verifiedNativeAddon(distribution: RuntimeDistribution): string {
    const path = nativeCapabilities.get(distribution);
    if (!path) throw new Error("RUNTIME_NATIVE_CAPABILITY_UNVERIFIED");
    return path;
}
