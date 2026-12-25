import definitions from "@veriq/contracts/schemas/controlled-profiles.json";

export type Schema = {
    type?: string;
    enum?: string[];
    maxLength?: number;
    minimum?: number;
    maximum?: number;
    writeOnly?: boolean;
    properties?: Record<string, Schema | undefined>;
    required?: string[];
    items?: Schema;
    additionalProperties?: Schema | boolean;
    oneOf?: Schema[];
};
export const schemas: Record<string, Schema> = definitions;
export type Entry = { id: string; key: string; values: Record<string, string> };
export type Localize = (zh: string, en: string) => string;
type Field = { path: string; spec: Schema; required: boolean };
export const keep = "••••••••";

export function fields(group: string, values: Entry["values"]): Field[] {
    const active = schemas[group];
    const result: Field[] = [];
    function visit(obj: Schema, prefix: string, required: boolean) {
        for (const [key, spec] of Object.entries(obj.properties ?? {})) {
            if (!spec) continue;
            const path = prefix + key;
            if (key === "passwordEnv" && !values[path]) continue;
            const needed = required && Boolean(obj.required?.includes(key));
            if (spec.properties) {
                visit(
                    spec,
                    path + ".",
                    needed || Object.entries(values).some(([k, v]) => k.startsWith(path + ".") && v),
                );
            } else {
                result.push({ path, spec, required: needed });
            }
        }
    }
    visit(active, "", true);
    return result;
}
function lines(raw: string) {
    return raw
        .split("\n")
        .map((x) => x.trim())
        .filter(Boolean);
}
function convert(spec: Schema, text: string, path: string) {
    if (spec.type === "integer") return Number(text);
    if (spec.type === "array") return lines(text);
    if (spec.additionalProperties) {
        const result: Record<string, unknown> = Object.create(null);
        for (const line of lines(text)) {
            const i = line.indexOf("=");
            const name = line.slice(0, i).trim(),
                value = line.slice(i + 1).trim();
            if (i <= 0 || !name || !value || Object.hasOwn(result, name)) throw new Error(path);
            result[name] = value;
        }
        return result;
    }
    return text;
}
export function serialize(group: string, items: Entry[]) {
    if (items.length !== 1 || !Object.hasOwn(schemas, group)) throw new Error("profile");
    const rows = items.map(({ values }) => {
        const row: Record<string, unknown> = {};
        for (const { spec, path } of fields(group, values)) {
            const text = values[path];
            if (!text) continue;
            if (spec.type === "integer" && !/^\d+$/.test(text)) throw new Error(path);
            const parts = path.split(".");
            const last = parts.pop();
            if (!last) throw new Error(path);
            let target = row;
            for (const part of parts) {
                target[part] ??= {};
                target = target[part] as Record<string, unknown>;
            }
            target[last] = convert(spec, text, path);
        }
        return row;
    });
    return rows[0];
}

export function hydrate(group: string, profile: unknown): Entry[] {
    if (!Object.hasOwn(schemas, group)) throw new Error("profile");
    return [profile].map((raw) => {
        const data = raw as Record<string, unknown>;
        const values: Entry["values"] = {};
        const env = (data.transport as { auth?: { passwordEnv?: string } })?.auth?.passwordEnv;
        if (env) values["transport.auth.passwordEnv"] = env;
        for (const { path, spec } of fields(group, values)) {
            const value = path.split(".").reduce<unknown>((node, k) => (node as Record<string, unknown>)?.[k], data);
            if (value == null) continue;
            if (spec.additionalProperties) {
                values[path] = Object.entries(value)
                    .map(([k, v]) => {
                        if (k.includes("=") || k.includes("\n") || k.trim() !== k) throw new Error(path);
                        return k + "=" + v;
                    })
                    .join("\n");
            } else values[path] = Array.isArray(value) ? value.join("\n") : String(value);
        }
        return { id: crypto.randomUUID(), key: "", values };
    });
}
