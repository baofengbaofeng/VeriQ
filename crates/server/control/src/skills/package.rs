//! Immutable, bounded packages. Files are never unpacked onto a host search path.
use super::*;
use std::{
    collections::{BTreeMap, BTreeSet},
    io::{Cursor, Read},
};
const MAX: usize = 10 * 1024 * 1024;
pub struct Package {
    pub files: BTreeMap<String, Vec<u8>>,
    pub manifest: Value,
    pub scripted: bool,
}
pub fn path_ok(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= 255
        && name.split('/').all(|part| {
            !part.is_empty()
                && !part.starts_with('.')
                && !part.ends_with([' ', '.'])
                && part
                    .chars()
                    .all(|c| c.is_alphanumeric() || " -_.".contains(c))
        })
}
pub fn decode(format: &str, bytes: &[u8]) -> Result<Package> {
    checked(!bytes.is_empty() && bytes.len() <= MAX, INVALID)?;
    let mut files = BTreeMap::new();
    match format {
        "MD" => {
            files.insert("SKILL.md".to_owned(), bytes.to_vec());
        }
        "ZIP" => {
            let mut archive = zip::ZipArchive::new(Cursor::new(bytes)).map_err(|_| INVALID)?;
            checked(archive.len() <= 128 && !archive.is_empty(), INVALID)?;
            let mut names = BTreeSet::new();
            let mut total = 0;
            for i in 0..archive.len() {
                let mut f = archive.by_index(i).map_err(|_| INVALID)?;
                let name = f
                    .name()
                    .map_err(|_| INVALID)?
                    .trim_end_matches('/')
                    .to_owned();
                checked(
                    path_ok(&name)
                        && names.insert(name.to_lowercase())
                        && !f.is_symlink()
                        && !f.encrypted(),
                    INVALID,
                )?;
                if f.is_dir() {
                    continue;
                }
                checked(
                    f.size() <= MAX as u64 && f.size() <= f.compressed_size().saturating_mul(200),
                    INVALID,
                )?;
                let mut data = Vec::new();
                f.by_ref()
                    .take(MAX as u64 + 1)
                    .read_to_end(&mut data)
                    .map_err(|_| INVALID)?;
                total += data.len();
                checked(
                    total <= 32 * 1024 * 1024 && data.len() as u64 == f.size(),
                    INVALID,
                )?;
                files.insert(name, data);
            }
            let roots: Vec<String> = files
                .keys()
                .filter_map(|name| {
                    name.strip_suffix("SKILL.md")
                        .filter(|p| p.is_empty() || p.ends_with('/'))
                        .map(String::from)
                })
                .collect();
            checked(
                roots.len() == 1 && files.keys().all(|k| k.starts_with(&roots[0])),
                INVALID,
            )?;
            files = files
                .into_iter()
                .map(|(k, v)| (k[roots[0].len()..].to_string(), v))
                .collect();
        }
        _ => return Err(INVALID),
    }
    let mut entries = Vec::new();
    let mut scripted = false;
    for (key, data) in &files {
        let script = key.starts_with("scripts/")
            && (key.ends_with(".py") || key.ends_with(".js") || key.ends_with(".mjs"));
        scripted |= script;
        let extension = key.rsplit('.').next().unwrap_or_default().to_lowercase();
        checked(
            script
                || matches!(
                    extension.as_str(),
                    "md" | "csv"
                        | "txt"
                        | "json"
                        | "yaml"
                        | "yml"
                        | "jpg"
                        | "jpeg"
                        | "png"
                        | "webp"
                        | "xml"
                        | "html"
                ),
            INVALID,
        )?;
        entries.push(json!({"path":key,"size":data.len(),"sha256":hex::encode(digest(data)),"script":script}));
    }
    let main = std::str::from_utf8(files.get("SKILL.md").ok_or(INVALID)?).map_err(|_| INVALID)?;
    checked(
        !main.trim().is_empty() && !main.contains('\0') && main.len() <= 65536,
        INVALID,
    )?;
    Ok(Package {
        files,
        manifest: json!({"format":format,"files":entries}),
        scripted,
    })
}

pub async fn parse_package(format: String, bytes: Vec<u8>) -> Result<Package> {
    static SLOTS: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(2);
    let permit = SLOTS.try_acquire().map_err(|_| BUSY)?;
    tokio::task::spawn_blocking(move || {
        let _guard = permit;
        decode(&format, &bytes)
    })
    .await
    .map_err(|_| BUSY)?
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;
    fn pack(items: &[&str]) -> Vec<u8> {
        let mut w = zip::ZipWriter::new(Cursor::new(vec![]));
        for name in items {
            w.start_file(*name, zip::write::SimpleFileOptions::default())
                .unwrap();
            w.write_all(b"# demo").unwrap();
        }
        w.finish().unwrap().into_inner()
    }
    #[test]
    fn root_and_script_are_unambiguous() {
        assert!(decode("MD", b" \n").is_err());
        assert!(
            decode("ZIP", &pack(&["order/SKILL.md", "order/scripts/read.py"]))
                .unwrap()
                .scripted
        );
        for path in [
            "../escape.md",
            "/tmp/out.md",
            "a\\other.md",
            "SKILL.MD",
            "nested/SKILL.md",
            "evil.zip",
            "scripts/run.sh",
        ] {
            assert!(decode("ZIP", &pack(&["SKILL.md", path])).is_err(), "{path}");
        }
    }
}
