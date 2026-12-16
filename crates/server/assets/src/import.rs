//! Bounded extraction of citable locations from original requirement documents.
//!
//! The same budget spans all files in a revision. Read ZIP members in memory and never
//! interpret formulas, macros, hyperlinks, external relationships or embedded objects.

use super::*;
use base64::{Engine, engine::general_purpose::STANDARD};
use roxmltree::{Document, Node, ParsingOptions};
use serde::{Deserialize, Serialize};
use std::{
    collections::BTreeMap,
    io::{Cursor, Read},
    time::{Duration, Instant},
};

const MIB: usize = 1 << 20;
const INVALID: AssetError = bad("INVALID_DOCUMENT");
const LIMIT: AssetError = bad("IMPORT_LIMIT");

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct File {
    pub name: String,
    pub data_base64: String,
}

impl File {
    pub fn bytes(&self) -> Result<Vec<u8>> {
        readable(&self.name, 255)?;
        if self.name.contains(['/', '\\']) || matches!(self.name.as_str(), "." | "..") {
            return Err(INVALID);
        }
        let bytes = STANDARD.decode(&self.data_base64).map_err(|_| INVALID)?;
        if bytes.is_empty() || bytes.len() > 10 * MIB {
            return Err(LIMIT);
        }
        Ok(bytes)
    }
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct Import {
    pub key: String,
    pub title: String,
    pub expected_revision: i64,
    pub files: Vec<File>,
}

struct Extraction {
    started: Instant,
    remaining: usize,
    text_bytes: usize,
    locations: BTreeMap<String, String>,
    order: Option<Vec<String>>,
    file: String,
}

impl Extraction {
    fn budget(&mut self, size: usize) -> Result<()> {
        self.remaining = self.remaining.checked_sub(size).ok_or(LIMIT)?;
        if self.started.elapsed() > Duration::from_secs(4) {
            return Err(LIMIT);
        }
        Ok(())
    }

    fn cite(&mut self, location: String, text: &str) -> Result<()> {
        self.budget(0)?;
        if text.trim().is_empty() {
            return Ok(());
        }
        self.text_bytes += text.len();
        if self.locations.len() >= 10_000 || self.text_bytes > 2 * MIB || text.contains('\0') {
            return Err(LIMIT);
        }
        let key = format!("{}#{location}", self.file);
        if key.chars().count() > 512 {
            return Err(INVALID);
        }
        let std::collections::btree_map::Entry::Vacant(entry) = self.locations.entry(key) else {
            return Err(INVALID);
        };
        if let Some(order) = &mut self.order {
            order.push(entry.key().clone());
        }
        entry.insert(text.to_owned());
        Ok(())
    }

    fn extract(&mut self, file: &File) -> Result<()> {
        let bytes = file.bytes()?;
        self.file = file.name.clone();
        let ext = file
            .name
            .rsplit_once('.')
            .ok_or(INVALID)?
            .1
            .to_ascii_lowercase();
        match ext.as_str() {
            "txt" | "md" | "markdown" => {
                self.budget(bytes.len())?;
                for (i, line) in std::str::from_utf8(&bytes)
                    .map_err(|_| INVALID)?
                    .lines()
                    .enumerate()
                {
                    self.cite(format!("line:{}", i + 1), line)?;
                }
            }
            "docx" | "xlsx" | "xmind" => {
                let parts = self.unpack(&bytes)?;
                match ext.as_str() {
                    "docx" => self.word(document(&parts, "word/document.xml")?)?,
                    "xlsx" => self.excel(&parts)?,
                    _ => self.xmind(&parts)?,
                }
            }
            _ => return Err(INVALID),
        }
        Ok(())
    }

    fn unpack(&mut self, bytes: &[u8]) -> Result<BTreeMap<String, String>> {
        let mut archive = zip::ZipArchive::new(Cursor::new(bytes)).map_err(|_| INVALID)?;
        if archive.len() > 256 {
            return Err(LIMIT);
        }
        let mut parts = BTreeMap::new();
        for i in 0..archive.len() {
            let member = archive.by_index(i).map_err(|_| INVALID)?;
            let name = member.name().map_err(|_| INVALID)?.into_owned();
            if member.enclosed_name().is_none() || member.is_symlink() {
                return Err(INVALID);
            }
            let size = usize::try_from(member.size()).map_err(|_| LIMIT)?;
            self.budget(size)?;
            if !(matches!(
                name.as_str(),
                "word/document.xml" | "xl/sharedStrings.xml" | "content.json" | "content.xml"
            ) || name.starts_with("xl/worksheets/") && name.ends_with(".xml"))
            {
                continue;
            }
            // Refuse both exaggerated headers and streams expanding beyond their declared length.
            let mut part = String::new();
            member
                .take(size as u64 + 1)
                .read_to_string(&mut part)
                .map_err(|_| INVALID)?;
            if part.len() != size || parts.insert(name, part).is_some() {
                return Err(INVALID);
            }
        }
        Ok(parts)
    }

    fn word(&mut self, doc: Document<'_>) -> Result<()> {
        let body = doc
            .descendants()
            .find(|n| n.has_tag_name("body"))
            .ok_or(INVALID)?;
        let (mut paragraph, mut table) = (0, 0);
        for item in body.children() {
            if item.has_tag_name("p") {
                paragraph += 1;
                self.cite(format!("paragraph:{paragraph}"), &text_runs(item))?;
            } else if item.has_tag_name("tbl") {
                table += 1;
                for (row, tr) in item.children().filter(|n| n.has_tag_name("tr")).enumerate() {
                    for (col, tc) in tr.children().filter(|n| n.has_tag_name("tc")).enumerate() {
                        self.cite(
                            format!("table:{table}:{}:{}", row + 1, col + 1),
                            &text_runs(tc),
                        )?;
                    }
                }
            }
        }
        Ok(())
    }

    fn excel(&mut self, parts: &BTreeMap<String, String>) -> Result<()> {
        let shared = if parts.contains_key("xl/sharedStrings.xml") {
            document(parts, "xl/sharedStrings.xml")?
                .root_element()
                .children()
                .filter(|n| n.has_tag_name("si"))
                .map(text_runs)
                .collect::<Vec<_>>()
        } else {
            Vec::new()
        };
        for name in parts
            .keys()
            .filter(|name| name.starts_with("xl/worksheets/"))
        {
            let sheet = name.strip_prefix("xl/worksheets/").ok_or(INVALID)?;
            let doc = document(parts, name)?;
            for cell in doc.descendants().filter(|n| n.has_tag_name("c")) {
                let address = cell.attribute("r").ok_or(INVALID)?;
                if !valid_cell(address) {
                    return Err(INVALID);
                }
                // Formulas only contribute their cached result. No formula evaluation occurs.
                let value = cell
                    .children()
                    .find(|n| n.has_tag_name("v"))
                    .and_then(|v| v.text())
                    .unwrap_or("");
                let location = format!("{sheet}!{address}");
                match cell.attribute("t") {
                    Some("inlineStr") => self.cite(location, &text_runs(cell))?,
                    Some("s") => self.cite(
                        location,
                        shared
                            .get(value.parse::<usize>().map_err(|_| INVALID)?)
                            .ok_or(INVALID)?,
                    )?,
                    _ => self.cite(location, value)?,
                }
            }
        }
        Ok(())
    }

    fn xmind(&mut self, parts: &BTreeMap<String, String>) -> Result<()> {
        if let Some(content) = parts.get("content.json") {
            let sheets: Vec<Value> = serde_json::from_str(content).map_err(|_| INVALID)?;
            for (i, sheet) in sheets.iter().enumerate() {
                self.topic(&sheet["rootTopic"], format!("topic:{}", i + 1))?;
            }
        } else {
            let doc = document(parts, "content.xml")?;
            for (i, sheet) in doc
                .root_element()
                .children()
                .filter(|n| n.has_tag_name("sheet"))
                .enumerate()
            {
                let root = sheet
                    .children()
                    .find(|n| n.has_tag_name("topic"))
                    .ok_or(INVALID)?;
                self.legacy_topic(root, format!("topic:{}", i + 1), 0)?;
            }
        }
        Ok(())
    }

    fn legacy_topic(&mut self, node: Node<'_, '_>, path: String, depth: usize) -> Result<()> {
        if depth > 64 {
            return Err(LIMIT);
        }
        if let Some(title) = node
            .children()
            .find(|n| n.has_tag_name("title"))
            .and_then(|n| n.text())
        {
            self.cite(path.clone(), title)?;
        }
        if let Some(notes) = node.children().find(|n| n.has_tag_name("notes")) {
            let text: String = notes
                .descendants()
                .filter(Node::is_text)
                .filter_map(|n| n.text())
                .collect();
            self.cite(format!("{path}:notes"), &text)?;
        }
        let children = node
            .children()
            .filter(|n| n.has_tag_name("children"))
            .flat_map(|n| n.children())
            .filter(|n| n.has_tag_name("topics"))
            .flat_map(|n| n.children())
            .filter(|n| n.has_tag_name("topic"));
        for (i, topic) in children.enumerate() {
            self.legacy_topic(topic, format!("{path}/{}", i + 1), depth + 1)?;
        }
        Ok(())
    }

    fn topic(&mut self, topic: &Value, path: String) -> Result<()> {
        self.cite(path.clone(), topic["title"].as_str().ok_or(INVALID)?)?;
        if let Some(notes) = topic
            .pointer("/notes/plain/content")
            .and_then(Value::as_str)
        {
            self.cite(format!("{path}:notes"), notes)?;
        }
        for branch in ["attached", "detached"] {
            if let Some(children) = topic["children"][branch].as_array() {
                for (i, child) in children.iter().enumerate() {
                    self.topic(child, format!("{path}/{branch}/{}", i + 1))?;
                }
            }
        }
        Ok(())
    }
}

fn valid_cell(address: &str) -> bool {
    let Some(split) = address.find(|c: char| c.is_ascii_digit()) else {
        return false;
    };
    let (col, row) = address.split_at(split);
    (1..=3).contains(&split)
        && col.bytes().all(|b| b.is_ascii_uppercase())
        && (split < 3 || col <= "XFD")
        && matches!(row.parse::<u32>(), Ok(1..=1048576))
}

/// A filename can contain '#'. Only worksheet paths can also contain it
/// inside a location, so a longest-prefix match cannot determine ownership.
pub fn matches_location(name: &str, location: &str) -> bool {
    let Some((_, suffix)) = name.rsplit_once('.') else {
        return false;
    };
    let number = |s: &str| s.parse::<usize>().is_ok_and(|n| n > 0);
    match suffix.to_ascii_lowercase().as_str() {
        "txt" | "md" | "markdown" => location.strip_prefix("line:").is_some_and(number),
        "docx" => match location.split(':').collect::<Vec<_>>().as_slice() {
            ["paragraph", n] => number(n),
            ["table", n, row, col] => number(n) && number(row) && number(col),
            _ => false,
        },
        "xmind" => {
            let path = location.strip_suffix(":notes").unwrap_or(location);
            let Some(path) = path.strip_prefix("topic:") else {
                return false;
            };
            let mut parts = path.split('/');
            parts.next().is_some_and(number)
                && parts.all(|p| number(p) || matches!(p, "attached" | "detached"))
        }
        "xlsx" => location
            .rsplit_once('!')
            .is_some_and(|(sheet, cell)| sheet.ends_with(".xml") && valid_cell(cell)),
        _ => false,
    }
}

fn document<'a>(parts: &'a BTreeMap<String, String>, name: &str) -> Result<Document<'a>> {
    Document::parse_with_options(
        parts.get(name).ok_or(INVALID)?,
        ParsingOptions {
            nodes_limit: 100_000,
            allow_dtd: false,
            ..Default::default()
        },
    )
    .map_err(|_| INVALID)
}

fn text_runs(node: Node<'_, '_>) -> String {
    node.descendants()
        .filter(|n| n.has_tag_name("t"))
        .filter_map(|n| n.text())
        .collect()
}

pub(crate) fn prepare_import(input: Value) -> Result<Value> {
    let request: Import = parse(input)?;
    if !valid_resource_key(&request.key) {
        return Err(INVALID);
    }
    if !(1..=10).contains(&request.files.len()) {
        return Err(LIMIT);
    }
    let mut extraction = Extraction {
        started: Instant::now(),
        remaining: 16 * MIB,
        text_bytes: 0,
        locations: BTreeMap::new(),
        order: None,
        file: String::new(),
    };
    let mut names = std::collections::HashSet::new();
    for file in &request.files {
        if !names.insert(&file.name) {
            return Err(INVALID);
        }
        let count = extraction.locations.len();
        extraction.extract(file)?;
        if count == extraction.locations.len() {
            return Err(INVALID);
        }
    }
    Ok(json!({"request":request,"anchors":extraction.locations}))
}

/// Reuse the bounded import parser on just the selected immutable original.
/// No adjacent original or subsequent edit may enter this model context.
pub fn selected_text(name: String, bytes: &[u8]) -> Result<String> {
    let mut extraction = Extraction {
        started: Instant::now(),
        remaining: 16 * MIB,
        text_bytes: 0,
        locations: BTreeMap::new(),
        order: Some(Vec::new()),
        file: String::new(),
    };
    extraction.extract(&File {
        name,
        data_base64: STANDARD.encode(bytes),
    })?;
    if extraction.locations.is_empty() {
        return Err(INVALID);
    }
    let mut text = String::new();
    for key in extraction.order.ok_or(INVALID)? {
        if !text.is_empty() {
            text.push('\n');
        }
        text.push_str(&key);
        text.push_str(": ");
        text.push_str(&extraction.locations[&key]);
    }
    Ok(text)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::mpsc;

    #[test]
    fn timeout_applies_across_file_boundaries() {
        let mut extraction = Extraction {
            started: Instant::now(),
            remaining: 16 * MIB,
            text_bytes: 0,
            locations: BTreeMap::new(),
            order: None,
            file: "first.txt".into(),
        };
        extraction.cite("line:1".into(), "first").unwrap();
        extraction.started -= Duration::from_secs(5);
        let next = File {
            name: "second.md".into(),
            data_base64: STANDARD.encode("second"),
        };
        assert_eq!(extraction.extract(&next), Err(LIMIT));
        assert_eq!(extraction.locations.len(), 1);
    }

    /// Keep this runtime's blocking thread occupied without changing the production deadline.
    /// Timed-out jobs must hold their permits until the blocking task actually exits.
    #[test]
    fn queued_parsers_time_out_and_recover_without_leaking_permits() {
        let runtime = tokio::runtime::Builder::new_current_thread()
            .max_blocking_threads(1)
            .enable_time()
            .build()
            .unwrap();
        let (release, wait) = mpsc::channel();
        let blocker = runtime.spawn_blocking(move || wait.recv_timeout(Duration::from_secs(15)));
        runtime.block_on(async {
            let parse = || {
                prepare(
                    1,
                    "import-requirement",
                    json!({
                        "key":"QUEUE","title":"queue","expectedRevision":0,
                        "files":[{"name":"spec.md","dataBase64":STANDARD.encode("ready")}]
                    }),
                )
            };
            let (a, b) = tokio::join!(parse(), parse());
            assert_eq!(a, Err(LIMIT));
            assert_eq!(b, Err(LIMIT));
            let busy = parse().await.unwrap_err();
            assert_eq!((busy.status, busy.code), (429, "IMPORT_BUSY"));
            release.send(()).unwrap();
            blocker.await.unwrap().unwrap();
            tokio::task::spawn_blocking(|| ()).await.unwrap();
            let (a, b) = tokio::join!(parse(), parse());
            for result in [a, b] {
                assert_eq!(result.unwrap()["anchors"]["spec.md#line:1"], "ready");
            }
        });
    }
}
