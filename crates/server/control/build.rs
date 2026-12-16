//! Embed immutable MySQL inputs. Version 1 historically joined six files with a single extra LF.
use sha2::{Digest, Sha256};
use std::{env, fs, path::PathBuf};

fn main() {
    let root = PathBuf::from("../../../database/mysql")
        .canonicalize()
        .unwrap();
    println!("cargo:rerun-if-changed={}/versions.tsv", root.display());
    println!("cargo:rerun-if-changed={}/migrations", root.display());
    let manifest = fs::read_to_string(root.join("versions.tsv")).unwrap();
    let mut dirs: Vec<_> = fs::read_dir(root.join("migrations"))
        .unwrap()
        .map(|entry| entry.unwrap().file_name().into_string().unwrap())
        .collect();
    dirs.sort();
    assert_eq!(dirs.len(), manifest.lines().count(), "Missing migration");
    let mut out = format!("const MIGRATIONS: [(i64, &str); {}] = [\n", dirs.len());
    for (index, line) in manifest.lines().enumerate() {
        let version = index + 1;
        let mut row = line.split('\t');
        assert_eq!(row.next().unwrap(), version.to_string());
        let checksum = row.next().unwrap();
        let dir = &dirs[index];
        assert!(dir.starts_with(&format!("{version:04}_")));
        let mut expected = vec![format!("migrations/{dir}/up.sql")];
        if version == 1 {
            expected.extend(
                ["assets", "intelligence", "identity", "delivery", "plans"]
                    .map(|name| format!("{name}.sql")),
            );
        }
        assert!(
            row.eq(&expected),
            "Unexpected migration input for {version}"
        );
        let sql = expected
            .iter()
            .map(|name| {
                let path = root.join(name);
                assert_eq!(
                    path.canonicalize().unwrap(),
                    path,
                    "Migration must be a regular file"
                );
                println!("cargo:rerun-if-changed={}", path.display());
                fs::read_to_string(path).unwrap()
            })
            .collect::<Vec<_>>()
            .join("\n");
        assert_eq!(
            format!("{:x}", Sha256::digest(sql.as_bytes())),
            checksum,
            "SQL drift at version {version}"
        );
        out.push_str(&format!("({version},{sql:?}),\n"));
    }
    out.push_str("];\n");
    fs::write(
        PathBuf::from(env::var_os("OUT_DIR").unwrap()).join("versions.rs"),
        out,
    )
    .unwrap();
}
