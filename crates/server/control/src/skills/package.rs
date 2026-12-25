//! Immutable, bounded packages. Files are never unpacked onto a host search path.
use super::*;
use std::{
    collections::{BTreeMap, BTreeSet},
    io::{Cursor, Read, Write},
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
pub(super) fn is_script(key: &str) -> bool {
    key.starts_with("scripts/")
        && (key.ends_with(".py") || key.ends_with(".js") || key.ends_with(".mjs"))
}

pub fn decode(format: &str, bytes: &[u8]) -> Result<Package> {
    checked(!bytes.is_empty() && bytes.len() <= MAX, INVALID)?;
    let mut files = BTreeMap::new();
    match format {
        "MD" => {
            files.insert("SKILL.md".to_owned(), bytes.to_vec());
        }
        "ZIP" => {
            files = read_files(bytes, None)?;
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
        let script = is_script(key);
        if script {
            checked(
                std::str::from_utf8(data).is_ok() && !data.contains(&0),
                INVALID,
            )?;
        }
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
                        | "svg"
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

pub(super) async fn bounded<T: Send + 'static>(
    parse: impl FnOnce() -> Result<T> + Send + 'static,
) -> Result<T> {
    static SLOTS: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(2);
    let permit = SLOTS.try_acquire().map_err(|_| BUSY)?;
    tokio::task::spawn_blocking(move || {
        let _guard = permit;
        parse()
    })
    .await
    .map_err(|_| BUSY)?
}

pub async fn parse_package(format: String, bytes: Vec<u8>) -> Result<Package> {
    bounded(move || decode(&format, &bytes)).await
}

type Files = BTreeMap<String, Vec<u8>>;
const MAX_ENTRIES: usize = 512;
const MAX_EXPANDED: usize = 32 * 1024 * 1024;

fn archive(bytes: &[u8]) -> Result<zip::ZipArchive<Cursor<&[u8]>>> {
    checked(!bytes.is_empty() && bytes.len() <= MAX, INVALID)?;
    let mut archive = zip::ZipArchive::new(Cursor::new(bytes)).map_err(|_| INVALID)?;
    checked(
        (1..=MAX_ENTRIES).contains(&archive.len())
            && !archive.has_duplicate_names()
            && !archive.has_overlapping_entries().map_err(|_| INVALID)?,
        INVALID,
    )?;
    Ok(archive)
}

// In a repository export only open Markdown documents inside the chosen skills tree.
// In particular, do not resolve repository symlinks, install hooks or retain the outer ZIP.
fn read_files(bytes: &[u8], collection: Option<&str>) -> Result<Files> {
    let mut archive = archive(bytes)?;
    checked(collection.is_some() || archive.len() <= 128, INVALID)?;
    let mut names = BTreeSet::new();
    let mut total = 0;
    let mut files = Files::new();
    for i in 0..archive.len() {
        let f = archive.by_index_raw(i).map_err(|_| INVALID)?;
        let raw = f.name().map_err(|_| INVALID)?;
        let name = raw.strip_suffix('/').unwrap_or(&raw);
        checked(
            !name.contains(['\\', ':', '\0'])
                && name.split('/').all(|part| !matches!(part, "" | "." | ".."))
                && names.insert(name.to_lowercase()),
            INVALID,
        )?;
        let name = if let Some(root) = collection {
            let Some(relative) = name.strip_prefix(root) else {
                continue;
            };
            relative
        } else {
            name
        };
        checked(path_ok(name) && !f.is_symlink() && !f.encrypted(), INVALID)?;
        if f.is_dir() {
            continue;
        }
        if collection.is_some()
            && (!name.ends_with(".md")
                || name.split('/').any(|p| p.eq_ignore_ascii_case("scripts")))
        {
            continue;
        }
        let name = name.to_owned();
        let size = f.size();
        checked(
            size <= MAX as u64 && size <= f.compressed_size().saturating_mul(200),
            INVALID,
        )?;
        total += size as usize;
        checked(total <= MAX_EXPANDED, INVALID)?;
        drop(f);
        let mut data = Vec::new();
        archive
            .by_index(i)
            .map_err(|_| INVALID)?
            .take(size + 1)
            .read_to_end(&mut data)
            .map_err(|_| INVALID)?;
        checked(data.len() as u64 == size, INVALID)?;
        files.insert(name, data);
    }
    Ok(files)
}

// Accept skills/<slug>/SKILL.md with at most one repository wrapper directory.
// Single packages still use the strict original decoder, including the script allowlist.
pub(super) fn collection(bytes: &[u8]) -> Result<Option<BTreeMap<String, Vec<u8>>>> {
    let zip = archive(bytes)?;
    let mut prefix = None;
    let mut slugs = BTreeSet::new();
    let mut other_main = false;
    for path in zip.file_names() {
        let path = path.map_err(|_| INVALID)?;
        if path.rsplit('/').next() != Some("SKILL.md") {
            continue;
        }
        let parts: Vec<_> = path.split('/').collect();
        let slug = match parts.as_slice() {
            ["skills", slug, _] | [_, "skills", slug, _] => *slug,
            _ => {
                other_main = true;
                continue;
            }
        };
        let root = &path[..path.len() - slug.len() - "/SKILL.md".len()];
        checked(prefix.as_deref().is_none_or(|old| old == root), INVALID)?;
        prefix = Some(root.to_owned());
        slugs.insert(slug.to_owned());
    }
    if slugs.len() < 2 {
        return Ok(None);
    }
    checked(!other_main && slugs.len() <= 32, INVALID)?;
    let prefix = prefix.ok_or(INVALID)?;
    let files = read_files(bytes, Some(&prefix))?;
    let mut groups = BTreeMap::<String, Files>::new();
    for (path, data) in files {
        let Some((slug, relative)) = path.split_once('/') else {
            continue;
        };
        if !slugs.contains(slug) {
            continue;
        }
        checked(
            slug.bytes()
                .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'-' | b'_'))
                && std::str::from_utf8(&data).is_ok()
                && !data.contains(&0),
            INVALID,
        )?;
        groups
            .entry(slug.into())
            .or_default()
            .insert(relative.into(), data);
    }
    checked(groups.len() == slugs.len(), INVALID)?;
    let mut packages = BTreeMap::new();
    for (slug, docs) in groups {
        checked(docs.len() <= 128, INVALID)?;
        let mut writer = zip::ZipWriter::new(Cursor::new(Vec::new()));
        let options = zip::write::SimpleFileOptions::default()
            .compression_method(zip::CompressionMethod::Stored);
        for (name, data) in docs {
            writer.start_file(name, options).map_err(|_| INVALID)?;
            writer.write_all(&data).map_err(|_| INVALID)?;
        }
        packages.insert(slug, writer.finish().map_err(|_| INVALID)?.into_inner());
    }
    Ok(Some(packages))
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
