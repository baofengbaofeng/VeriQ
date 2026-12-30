/**
 * Organize the existing syntax audit by source owner without changing its inventory or acceptance criteria.
 * Line counts are additive. Averaging per-file percentages would overstate the effect of tiny, well-covered files.
 */
export function byModule(report) {
    const groups = new Map();
    for (const file of report.files) {
        const parts = file.path.split("/");
        parts.pop();
        const depth = parts[0] === "crates" || parts[1] === "desktop" ? 3 : 2;
        const module = parts.slice(0, depth).join("/") || "(root)";
        const group = groups.get(module) ?? { module, files: 0, comments: 0, code: 0 };
        group.files++;
        group.comments += file.commentLines;
        group.code += file.codeLines;
        groups.set(module, group);
    }
    // Without a complete parser inventory a partial percentage can conceal entire unsupported modules.
    return [...groups.values()]
        .sort((a, b) => a.module.localeCompare(b.module, "en"))
        .map((group) => ({
            ...group,
            ratio: report.coverageComplete ? group.comments / (group.comments + group.code || 1) : null,
        }));
}
