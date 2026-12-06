import path from "node:path";

/**
 * Packaged resource paths are resolved only relative to the fixed renderer root, and the caller must still perform
 * regular-file and symbolic-link checks on the result; path operations may inject Windows or POSIX semantics for
 * cross-platform regression, and the page may not choose another static root directory.
 */
export function bundledAssetPath(assets: string, pathname: string, paths: typeof path = path): string | undefined {
    const target = paths.resolve(assets, "." + pathname);
    const relative = paths.relative(assets, target);
    if (!relative || relative === ".." || relative.startsWith(".." + paths.sep) || paths.isAbsolute(relative))
        return undefined;
    return target;
}

/**
 * The workbench origin owns its entry and Vite assets; guide documents use a separate origin.
 */
export function bundledRendererAssetPath(
    assets: string,
    pathname: string,
    paths: typeof path = path,
): string | undefined {
    if (pathname === "/index.html") return paths.join(assets, "index.html");
    if (!pathname.startsWith("/assets/") || pathname.includes("\\")) return undefined;
    return bundledAssetPath(paths.join(assets, "assets"), pathname.slice("/assets".length), paths);
}
