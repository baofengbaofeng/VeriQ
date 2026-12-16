// Preserve the original top-level outcome and retry projection. Child observations
// are diagnostics only. Wire IDs and all source text stay inside this process.
export function locations(plan, steps, truncated) {
    if (truncated || !steps.length) return;
    let next = 0;
    const nodes = new Map();
    function index(list, parent) {
        for (const item of list) {
            const id = item.step.id;
            const assertions = [...item.before, ...item.responseAssertions, ...item.after];
            const refs = new Map(assertions.map(({ assertion }, i) => [assertion.id, i + 1]));
            if (nodes.has(id) || next >= 65535 || refs.size !== assertions.length || refs.size > 65535) return false;
            nodes.set(id, { node: ++next, parent, refs });
            if (!index(item.children ?? [], id)) return false;
        }
        return true;
    }
    if (!index(plan.prepare ?? []) || !index(plan.steps)) return;
    for (const branch of plan.cleanup ?? []) if (!index(branch.steps)) return;
    let last = 0,
        count = 0,
        checks = 0;
    function locate(step, parent, children) {
        const position = nodes.get(step.id);
        if (!position || position.parent !== parent || position.node <= last || ++count > 1024) return;
        last = position.node;
        checks += step.assertions.length;
        if (checks > 4096) return;
        const refs = step.assertions.map((item) => position.refs.get(item.id));
        if (refs.includes(undefined) || new Set(refs).size !== refs.length) return;
        const entry = { node: position.node, refs };
        if (parent !== undefined)
            children.push({
                ...entry,
                status: step.status,
                durationMs: Math.min(4294967295, Math.max(0, Math.round(step.durationMs))),
                assertions: step.assertions.map((a) => a.status),
            });
        for (const child of step.children) if (!locate(child, step.id, children)) return;
        return entry;
    }
    const positions = [];
    for (const step of steps) {
        const children = [];
        const root = locate(step, undefined, children);
        if (!root) return;
        positions.push({ ...root, children });
    }
    return { v: 1, steps: positions };
}
