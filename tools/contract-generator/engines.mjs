import { strict as assert } from "node:assert";
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { format, resolveConfig } from "prettier";

export async function generateEngines(header) {
    const inventory = JSON.parse(readFileSync("contracts/runtime/engines.json", "utf8"));
    const { schema, node, playwright, chromium, browserVersion, platforms } = inventory;
    assert.equal(schema, 1);
    assert.match(playwright, /^\d+\.\d+\.\d+$/);
    assert.match(browserVersion, /^\d+\.\d+\.\d+\.\d+$/);
    for (const n of [node, chromium, inventory.ffmpeg, ...inventory.historicalChromium])
        assert(Number.isSafeInteger(n) && n > 0);
    for (const key of ["label", "target"]) assert.equal(new Set(platforms.map((p) => p[key])).size, platforms.length);
    const prefix = `node${node}-playwright${playwright}-chromium${chromium}-`;
    let rust =
        header +
        `
        pub const NODE: &str = "${node}";
        pub const CHROMIUM: u32 = ${chromium};
        pub const BROWSER_VERSION: &str = "${browserVersion}";
        pub struct Engine {
            pub id: &'static str, pub os: &'static str, pub arch: &'static str,
            pub platform: &'static str, pub node_arch: &'static str,
            pub label: &'static str, pub shell: &'static str,pub headed: &'static str,
        }
    `;
    const names = [];
    for (const p of platforms) {
        for (const value of [p.shell, p.headed, p.ffmpeg]) {
            assert.match(value, /^[a-zA-Z0-9_. /-]+$/);
            assert(!value.startsWith("/") && !value.split("/").includes(".."));
        }
        const name = p.label.toUpperCase().replaceAll("-", "_");
        names.push(name);
        p.id = prefix + p.platform + "-" + p.nodeArch;
        rust += `
        pub const ${name}: Engine = Engine {
            id:"${p.id}",os:"${p.os}",arch:"${p.arch}",platform:"${p.platform}",
            node_arch:"${p.nodeArch}",label:"${p.label}",
            shell:"chromium_headless_shell-${chromium}/${p.shell}",
            headed:"chromium-${chromium}/${p.headed}",
        };
        #[cfg(all(target_os="${p.os}", target_arch="${p.arch}"))]
        pub const NATIVE: Engine = ${name};
        `;
    }
    rust += `
    pub static ALL:&[Engine]=&[${names.join(",")}];
    pub fn by_id(id:&str)->Option<&'static Engine> {ALL.iter().find(|e|e.id==id)}
    pub fn lookup(os:&str,arch:&str)->Option<&'static Engine>{
        ALL.iter().find(|e|(e.os==os||e.platform==os)&&(e.arch==arch||e.node_arch==arch))
    }`;
    writeFileSync(
        "crates/contracts/worker/src/engine.rs",
        execFileSync("rustfmt", ["--edition", "2024"], { input: rust }),
    );
    const filepath = "packages/runner-worker/src/engine.generated.ts";
    const targets = platforms.map(({ platform, nodeArch, id }) => ({ platform, nodeArch, id }));
    const data = { node, playwright, chromium, browserVersion, targets };
    writeFileSync(
        filepath,
        await format(header + "export const inventory=" + JSON.stringify(data) + " as const;", {
            ...(await resolveConfig(filepath)),
            filepath,
        }),
    );
    writeFileSync("distribution/engines.generated.json", JSON.stringify(inventory, null, 4) + "\n");
    return platforms.map((p) => p.id);
}
