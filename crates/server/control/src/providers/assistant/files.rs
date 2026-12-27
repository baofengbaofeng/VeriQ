// Only explicitly selected originals enter this turn. The history stores names
// and private IDs. Model material is discarded when the request finishes.
use super::*;
use base64::{Engine, engine::general_purpose::STANDARD};
use image::{ImageFormat, ImageReader, Limits};
use std::{collections::HashSet, io::Cursor};

const BAD: Fault = Fault(422, "AGENT_ATTACHMENT_INVALID");
const LIMIT: Fault = Fault(413, "AGENT_ATTACHMENT_LIMIT");
const MIB: usize = 1 << 20;

#[derive(Deserialize, serde::Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Upload {
    name: String,
    media_type: String,
    data_base64: String,
}

fn mime(name: &str) -> Result<&'static str> {
    checked(!name
        .trim()
        .is_empty() && !name
        .contains(['/', '\\']) && name
        .chars()
        .count()<=255 && !name
        .chars()
        .any(|c|c
        .is_control() || matches!(c,'\u{200b}'..='\u{200f}'|'\u{202a}'..='\u{202e}'|'\u{2066}'..='\u{2069}')), BAD)?;
    let (stem, ext) = name.rsplit_once('.').ok_or(BAD)?;
    checked(!stem.trim().is_empty(), BAD)?;
    Ok(match ext.to_ascii_lowercase().as_str() {
        "txt" => "text/plain",
        "md" | "markdown" => "text/markdown",
        "csv" => "text/csv",
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "xlsx" => "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        "docx" => "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        "xmind" => "application/x-xmind",
        _ => return Err(BAD),
    })
}

fn picture(bytes: &[u8], mime: &str) -> Result<String> {
    let format = if mime == "image/png" {
        ImageFormat::Png
    } else {
        ImageFormat::Jpeg
    };
    checked(image::guess_format(bytes).ok() == Some(format), BAD)?;
    let mut limits = Limits::default();
    limits.max_image_width = Some(4096);
    limits.max_image_height = Some(4096);
    limits.max_alloc = Some(64 * MIB as u64);
    let mut reader = ImageReader::with_format(Cursor::new(bytes), format);
    reader.limits(limits);
    let image = reader.decode().map_err(|_| BAD)?;
    checked(
        image.width() as u64 * image.height() as u64 <= 8_000_000,
        LIMIT,
    )?;
    // Re-encode only pixels. Never send original EXIF, text or appended bytes.
    let mut out = Cursor::new(Vec::new());
    image.write_to(&mut out, format).map_err(|_| BAD)?;
    checked(out.get_ref().len() <= 10 * MIB, LIMIT)?;
    Ok(STANDARD.encode(out.into_inner()))
}

#[derive(Default)]
pub(super) struct Materials {
    pub details: Vec<Value>,
    pub excerpts: Vec<Value>,
    images: Vec<(String, String)>,
    originals: Vec<(String, Vec<u8>)>,
}
impl Materials {
    fn add(
        &mut self,
        w: i64,
        u: i64,
        tid: &str,
        name: String,
        bytes: Vec<u8>,
        source: Option<Uuid>,
    ) -> Result<()> {
        checked(!bytes.is_empty() && bytes.len() <= 10 * MIB, LIMIT)?;
        let media = mime(&name)?;
        let file = id();
        self.details.push(
            json!({"attachmentId":file,"name":name,"mediaType":media,"sizeBytes":bytes.len()}),
        );
        let mut item = json!({"name":name,"mediaType":media});
        if let Some(s) = source {
            item["requirementAttachmentId"] = json!(s);
            item["content"] = json!(veriq_assets::selected_text(name, &bytes)?);
        } else if media.starts_with("text/") {
            let text = std::str::from_utf8(&bytes)
                .map_err(|_| BAD)?
                .trim_start_matches('\u{feff}');
            checked(!text.trim().is_empty() && !text.contains('\0'), BAD)?;
            item["content"] = json!(text);
        } else {
            checked(media.starts_with("image/"), BAD)?;
            item["imageIndex"] = json!(self.images.len());
            self.images
                .push((media.to_owned(), picture(&bytes, media)?));
        }
        self.excerpts.push(item);
        self.originals.push((
            file.clone(),
            veriq_assets::seal_assistant_file(w, u, tid, &file, &bytes)?,
        ));
        Ok(())
    }
    fn bound(&mut self) {
        let mut budget = 24 * 1024;
        let mut texts = self
            .excerpts
            .iter_mut()
            .filter_map(|v| v["content"].as_str().map(str::len).map(|n| (n, v)))
            .collect::<Vec<_>>();
        texts.sort_by_key(|v| v.0);
        let mut remaining = texts.len();
        for (len, item) in texts {
            let value = item["content"].as_str().unwrap();
            let end = value.floor_char_boundary((budget / remaining).min(len));
            if end < len {
                item["content"] = json!(&value[..end]);
                item["contentTruncated"] = json!(true);
            }
            budget -= end;
            remaining -= 1;
        }
    }

    pub fn has_images(&self) -> bool {
        !self.images.is_empty()
    }

    pub fn content(&mut self, message: String, anthropic: bool) -> Value {
        if self.images.is_empty() {
            return Value::String(message);
        }
        let mut list = vec![json!({"type":"text","text":message})];
        for (mime, data) in self.images.drain(..) {
            list.push(if anthropic {
                json!({"type":"image","source":{"type":"base64","media_type":mime,"data":data}})
            } else {
                json!({"type":"image_url","image_url":{"url":format!("data:{mime};base64,{data}")}})
            });
        }
        Value::Array(list)
    }

    pub async fn persist(self, db: &mut Db, w: i64, u: i64, turn: u64) -> Result<()> {
        for (file, data) in self.originals {
            query("INSERT INTO veriq_assistant_files(workspace_id,public_id,turn_id,sealed,created_by,\
                    updated_by) VALUES(?,?,?,?,?,?)")
            .bind(w).bind(file).bind(turn).bind(data).bind(u).bind(u).execute(&mut *db).await?;
        }
        Ok(())
    }
}

pub(super) async fn prepare(
    r: &Request<'_>,
    a: &Access,
    sid: &str,
    tid: &str,
    uploads: Vec<Upload>,
    document: Option<Uuid>,
    ids: &[Uuid],
) -> Result<Materials> {
    if uploads.is_empty() && ids.is_empty() {
        return Ok(Materials::default());
    }
    checked(uploads.len() + ids.len() <= 10, LIMIT)?;
    checked(ids.iter().collect::<HashSet<_>>().len() == ids.len(), BAD)?;
    let (w, u) = (a.w, a.uid);
    let mut originals = Vec::new();
    {
        let mut db = r.app.pool.acquire().await?;
        owned(&mut db, a, sid, false).await?;
        for id in ids {
            checked(a.download, FORBIDDEN)?;
            let document = document.ok_or(BAD)?;
            let source =
                veriq_assets::requirement_source(&mut db, w, &document.to_string(), Some(*id))
                    .await?;
            originals.push((*id, source));
        }
    }
    let turn = tid.to_owned();
    tokio::task::spawn_blocking(move || {
        let mut materials = Materials::default();
        for upload in uploads {
            checked(mime(&upload.name)? == upload.media_type, BAD)?;
            let data = STANDARD.decode(upload.data_base64).map_err(|_| BAD)?;
            materials.add(w, u, &turn, upload.name, data, None)?;
        }
        for (id, source) in originals {
            let (_, name, bytes) = source.verify()?;
            materials.add(w, u, &turn, name, bytes, Some(id))?;
        }
        materials.bound();
        Ok(materials)
    })
    .await
    .map_err(|_| BUSY)?
}

pub(super) async fn download(
    db: &mut Db,
    a: &Access,
    sid: &str,
    tid: &str,
    file: &str,
) -> Result<Vec<u8>> {
    checked(a.download, FORBIDDEN)?;
    let c: i64 = owned(db, a, sid, false).await?.get("id");
    let (w, u) = (a.w, a.uid);
    let sealed:Vec<u8>=query_scalar("SELECT f.sealed FROM veriq_assistant_files f JOIN veriq_assistant_turns t \
            ON f.turn_id=t.id AND f.workspace_id=t.workspace_id
        WHERE f.workspace_id=? AND f.created_by=? AND t.created_by=? AND t.conversation_id=? AND t.public_id=? \
            AND f.public_id=? AND f.deleted=0 AND t.deleted=0")
        .bind(w).bind(u).bind(u).bind(c).bind(tid).bind(file).fetch_one(db).await?;
    let (turn, key) = (tid.to_owned(), file.to_owned());
    tokio::task::spawn_blocking(move || veriq_assets::assistant_file(w, u, &turn, &key, &sealed))
        .await
        .map_err(|_| BUSY)?
        .map_err(|_| Fault(410, "EVIDENCE_CORRUPT"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn excerpt_budget_includes_labels_and_stops_before_partial_characters() {
        let limit = 24 * 1024;
        let mut materials = Materials::default();
        let exact = "a".repeat(limit);
        materials.excerpts.push(json!({"content":exact}));
        materials.bound();
        assert_eq!(materials.excerpts[0], json!({"content":exact}));
        let short = "a.md#line:1: abcd";
        let long =
            veriq_assets::selected_text("b.md".into(), "正文\n".repeat(2000).as_bytes()).unwrap();
        materials.excerpts = vec![json!({"content":long}), json!({"content":short})];
        materials.bound();
        let end = long.floor_char_boundary(limit - short.len());
        assert!(end < limit - short.len());
        assert_eq!(
            materials.excerpts[0],
            json!({"content":&long[..end],"contentTruncated":true})
        );
        assert_eq!(materials.excerpts[1], json!({"content":short}));
    }
}
