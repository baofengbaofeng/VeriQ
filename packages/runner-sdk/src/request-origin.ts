/**
 * 公开函数 authorizedURL 在业务基址上解析相对路径：拒绝越出授权 Origin 的地址（authorizedURL/INVALID_PATH）。
 */
export function authorizedURL(path: string, base: string, origins: string[]): URL {
    let decoded = path;
    while (true) {
        // biome-ignore lint/suspicious/noControlCharactersInRegex: 本正则有意拒绝控制字符与 DEL 路径输入，属安全校验
        if (!/^\/(?!\/)/u.test(decoded) || /[\\\u0000-\u001f\u007f]/u.test(decoded)) throw new Error("INVALID_PATH");
        let next: string;
        try {
            next = decodeURIComponent(decoded);
        } catch {
            throw new Error("INVALID_PATH");
        }
        if (next === decoded) break;
        decoded = next;
    }
    const url = new URL(path, base);
    if (url.origin !== new URL(base).origin || !origins.includes(url.origin)) throw new Error("ORIGIN_NOT_ALLOWED");
    return url;
}
