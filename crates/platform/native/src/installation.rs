//! Resolve engines relative to the running executable. A packaged binary must
//! never fall back to a different Node or browser in PATH or the user's cache.
use std::{
    env,
    path::{Path, PathBuf},
};

pub struct Engines {
    pub node: PathBuf,
    pub worker: PathBuf,
    pub browsers: PathBuf,
}

fn root(exe: &Path) -> Option<&Path> {
    let dir = exe.parent()?;
    if dir.ends_with("engines/packages/desktop") {
        return dir.ancestors().nth(3);
    }
    (dir.ends_with("bin") || dir.ends_with("libexec"))
        .then(|| dir.parent())
        .flatten()
}

pub fn engines() -> Option<Engines> {
    let exe = env::current_exe().ok()?;
    let release = root(&exe)?;
    if !release.join("manifest.json").is_file() && !release.join("engines").is_dir() {
        return None;
    }
    let base = release.join("engines");
    Some(Engines {
        node: base
            .join("node/bin")
            .join(format!("node{}", env::consts::EXE_SUFFIX)),
        worker: base.join("packages/runner-worker/src/main.ts"),
        browsers: base.join("browsers"),
    })
}

#[test]
fn resolve_installed_roles_only() {
    for role in [
        "bin/veriq-agent",
        "bin/veriq-supervisor.exe",
        "libexec/veriq-supervisor",
        "engines/packages/desktop/veriq-desktop",
    ] {
        let path = Path::new("VeriQ Release").join(role);
        assert_eq!(root(&path), Some(Path::new("VeriQ Release")));
    }
    assert_eq!(root(Path::new("target/release/veriq-agent")), None);
}
