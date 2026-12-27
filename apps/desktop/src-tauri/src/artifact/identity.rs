//! The webview identifies the viewed versions. The host re-reads current authorized
//! metadata and creates its own workbook. It accepts neither bytes nor a destination.
use super::*;
use std::collections::BTreeSet;
use std::sync::Mutex;

const PAGE: usize = 100;
const TOO_LARGE: &str = "ARTIFACT_TOO_LARGE";

#[derive(Deserialize, Clone, Copy)]
#[serde(rename_all = "lowercase")]
enum Table {
    Credentials,
    Adapters,
}
#[derive(Deserialize, Clone, Copy)]
#[serde(rename_all = "lowercase")]
enum Language {
    Zh,
    En,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct Export {
    workspace_id: String,
    request_id: String,
    table: Table,
    language: Language,
    q: String,
    sort: String,
    total: usize,
    pages: Vec<String>,
}

// Only one file picker can be open. Cancellation and final publication are
// serialized so a closed panel cannot publish a previously staged response.
static ACTIVE: Mutex<Option<Uuid>> = Mutex::new(None);
struct Pending(Uuid);

impl Pending {
    fn begin(id: Uuid) -> Result<Self> {
        let mut active = ACTIVE.lock().map_err(|_| DENIED)?;
        if active.is_some() {
            return Err("HOST_BUSY");
        }
        *active = Some(id);
        Ok(Self(id))
    }

    fn check_active(&self) -> Result<()> {
        self.while_active(|| Ok(()))
    }

    fn while_active<T>(&self, action: impl FnOnce() -> Result<T>) -> Result<T> {
        let active = ACTIVE.lock().map_err(|_| DENIED)?;
        if *active != Some(self.0) {
            return Err(DENIED);
        }
        action()
    }
}

impl Drop for Pending {
    fn drop(&mut self) {
        if let Ok(mut active) = ACTIVE.lock()
            && *active == Some(self.0)
        {
            *active = None;
        }
    }
}

impl Export {
    fn validate(&self) -> Result<Uuid> {
        uuid(&self.workspace_id)?;
        if self.q.len() > 512
            || self.q.trim() != self.q
            || self.sort.len() > 64
            || !(1..=1_048_575).contains(&self.total)
            || self.pages.len() != self.total.div_ceil(PAGE)
            || self.pages.iter().any(|s| {
                s.len() != 64 || !s.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
            })
        {
            return Err(INVALID);
        }
        let mut used = BTreeSet::new();
        if !self.sort.is_empty() {
            for term in self.sort.split(',') {
                let (field, order) = term.split_once(':').ok_or(INVALID)?;
                if !(matches!(field, "createdAt" | "revoked")
                    || field == "kind" && matches!(self.table, Table::Adapters))
                    || !matches!(order, "asc" | "desc")
                    || !used.insert(field)
                {
                    return Err(INVALID);
                }
            }
        }
        uuid(&self.request_id)?.parse().map_err(|_| INVALID)
    }

    fn path(&self, page: usize) -> String {
        let table = match self.table {
            Table::Credentials => "credentials",
            Table::Adapters => "auth-adapters",
        };
        let mut query = url::form_urlencoded::Serializer::new(String::new());
        query.append_pair("page", &page.to_string());
        query.append_pair("size", &PAGE.to_string());
        for (key, value) in [("q", &self.q), ("sort", &self.sort)] {
            if !value.is_empty() {
                query.append_pair(key, value);
            }
        }
        format!(
            "workspaces/{}/{table}?{}",
            self.workspace_id,
            query.finish()
        )
    }

    // A version ID is immutable. Revocation is the only mutable property in
    // either projection, and must be compared even if the total is unchanged.
    fn accept_page(
        &self,
        page: usize,
        mut response: Value,
        seen: &mut BTreeSet<Uuid>,
    ) -> Result<Vec<Value>> {
        if page == 0
            || page > self.pages.len()
            || response["page"] != page
            || response["size"] != PAGE
            || response["total"] != self.total
            || response["totalPages"] != self.pages.len()
        {
            return Err(INVALID);
        }
        let items = response
            .get_mut("items")
            .and_then(Value::as_array_mut)
            .ok_or(INVALID)?;
        if items.len() != (self.total - (page - 1) * PAGE).min(PAGE) {
            return Err(INVALID);
        }
        let mut keys = Vec::with_capacity(items.len());
        for row in items.iter() {
            let id = uuid(row["versionId"].as_str().ok_or(INVALID)?)?;
            if !seen.insert(id.parse().map_err(|_| INVALID)?) {
                return Err(INVALID);
            }
            keys.push((id, row["revoked"].as_bool().ok_or(INVALID)?));
        }
        let bytes = serde_json::to_vec(&keys).map_err(|_| INVALID)?;
        if self.pages[page - 1] != hex::encode(Sha256::digest(bytes)) {
            return Err(INVALID);
        }
        Ok(std::mem::take(items))
    }

    fn granted(&self, me: &Value) -> Result<String> {
        let account = uuid(me["accountId"].as_str().ok_or(DENIED)?)?;
        let member = me["workspaces"]
            .as_array()
            .and_then(|rows| {
                rows.iter()
                    .find(|row| row["workspaceId"] == self.workspace_id)
            })
            .ok_or(DENIED)?;
        let permissions = member["permissions"].as_array().ok_or(DENIED)?;
        let has = |key: &str| permissions.iter().any(|v| v == key);
        let history = member["archived"] == true && member["archivedEnvironment"] == true;
        if has("download") && (has("manage_environment") || history) {
            Ok(account.to_owned())
        } else {
            Err(DENIED)
        }
    }

    async fn authorize(&self, host: &Host, epoch: u64) -> Result<String> {
        if self.workspace_id != host.selected || host.streams.epoch != epoch {
            return Err(DENIED);
        }
        self.granted(&host.identity().await?)
    }
}

#[tauri::command]
pub fn cancel_identity_workbook(window: WebviewWindow, request_id: String) -> Result<()> {
    check(&window)?;
    cancel(&request_id)
}

fn cancel(request_id: &str) -> Result<()> {
    let id = uuid(request_id)?.parse().map_err(|_| INVALID)?;
    let mut active = ACTIVE.lock().map_err(|_| DENIED)?;
    if *active == Some(id) {
        *active = None;
    }
    Ok(())
}

#[tauri::command]
pub async fn save_identity_workbook(
    window: WebviewWindow,
    session: Session<'_>,
    input: Export,
) -> Result<()> {
    check(&window)?;
    let _permit = DIALOG.try_acquire().map_err(|_| "HOST_BUSY")?;
    let pending = Pending::begin(input.validate()?)?;
    let (epoch, account) = {
        let host = session.lock().await;
        let epoch = host.streams.epoch;
        (epoch, input.authorize(&host, epoch).await?)
    };
    let credentials = matches!(input.table, Table::Credentials);
    let chinese = matches!(input.language, Language::Zh);
    let name = if credentials {
        "credential-versions"
    } else {
        "adapter-versions"
    };
    pending.check_active()?;
    check(&window)?;
    let Some(path) = choose(&window, format!("{name}.xlsx")).await else {
        return Ok(());
    };
    if !path
        .extension()
        .and_then(|s| s.to_str())
        .is_some_and(|s| s.eq_ignore_ascii_case("xlsx"))
    {
        return Err(DENIED);
    }
    let mut seen = BTreeSet::new();
    let mut rows = Vec::new();
    let mut remaining = MAX;
    for page in 1..=input.pages.len() {
        let response = {
            let host = session.lock().await;
            pending.check_active()?;
            check(&window)?;
            if input.authorize(&host, epoch).await? != account {
                return Err(DENIED);
            }
            host.request(&input.path(page)).await?
        };
        let batch = input.accept_page(page, response, &mut seen)?;
        let size = serde_json::to_vec(&batch).map_err(|_| INVALID)?.len();
        remaining = remaining.checked_sub(size).ok_or(TOO_LARGE)?;
        rows.extend(batch);
    }
    pending.check_active()?;
    let (temp, path) = tokio::task::spawn_blocking(move || {
        let bytes = workbook::encode(credentials, chinese, &rows)?;
        Result::Ok((stage(&path, &bytes)?, path))
    })
    .await
    .map_err(|_| DENIED)??;
    let host = session.lock().await;
    if input.authorize(&host, epoch).await? != account {
        return Err(DENIED);
    }
    check(&window)?;
    pending.while_active(|| {
        temp.persist_noclobber(path).map_err(|_| DENIED)?;
        Ok(())
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn command() -> Value {
        json!({
            "workspaceId": Uuid::new_v4(), "requestId": Uuid::new_v4(),
            "table": "credentials", "language": "en", "total": 1,
            "q": "one & two=三", "sort": "createdAt:desc,revoked:asc",
            "pages": ["f".repeat(64)]
        })
    }

    fn parse(v: Value) -> Result<Export> {
        let export: Export = serde_json::from_value(v).map_err(|_| INVALID)?;
        export.validate()?;
        Ok(export)
    }

    #[test]
    fn closed_operation_rejects_paths_contents_and_unbounded_requests() {
        for (field, value) in [
            ("workspaceId", json!("other")),
            ("requestId", json!(Uuid::nil())),
            ("table", json!("users")),
            ("language", json!("fr")),
            ("path", json!("/external")),
            ("rows", json!([])),
            ("bytes", json!("data")),
            ("q", json!("a".repeat(513))),
            ("total", json!(-1)),
            ("total", json!(0)),
            ("total", json!(101)),
            ("total", json!(1_048_576)),
            ("pages", json!([])),
            ("pages", json!(["A".repeat(64)])),
            ("pages", json!(["0".repeat(63)])),
            ("sort", json!("kind:asc")),
            ("sort", json!("revoked:asc,revoked:desc")),
            ("sort", json!("createdAt:desc&size=122")),
        ] {
            let mut v = command();
            v[field] = value;
            assert!(parse(v).is_err(), "accepted {field}");
        }
        let mut v = command();
        v["table"] = json!("adapters");
        v["sort"] = json!("kind:asc");
        let selection = parse(v).unwrap();
        let path = selection.path(2);
        assert_eq!(
            path,
            format!(
                "workspaces/{}/auth-adapters?page=2&size=100&q=one+%26+two%3D%E4%B8%89&sort=kind%3Aasc",
                selection.workspace_id
            )
        );
    }

    #[test]
    fn current_membership_requires_readable_versions_and_download() {
        let input = parse(command()).unwrap();
        let mut me = json!({"accountId": Uuid::new_v4(), "workspaces":[
            {"workspaceId": Uuid::new_v4(), "permissions":["manage_environment","download"]},
            {"workspaceId": input.workspace_id,"permissions":[]}
        ]});
        for rights in [
            json!([]),
            json!(["manage_environment"]),
            json!(["download"]),
        ] {
            me["workspaces"][1]["permissions"] = rights;
            assert!(input.granted(&me).is_err());
        }
        me["workspaces"][1]["archivedEnvironment"] = json!(true);
        assert!(input.granted(&me).is_err());
        me["workspaces"][1]["archived"] = json!(true);
        assert_eq!(input.granted(&me).unwrap(), me["accountId"]);
        me["workspaces"][1]["archived"] = json!(false);
        me["workspaces"][1]["permissions"] = json!(["download", "manage_environment"]);
        assert_eq!(input.granted(&me).unwrap(), me["accountId"]);
        me["accountId"] = json!(Uuid::nil());
        assert!(input.granted(&me).is_err());
    }

    #[test]
    fn re_read_must_match_identity_order_count_and_revocation_on_every_page() {
        let ids = (0..101).map(|_| Uuid::new_v4()).collect::<Vec<_>>();
        let mut input = parse(command()).unwrap();
        input.total = 101;
        input.pages = ids
            .chunks(100)
            .map(|page| {
                let entries = page
                    .iter()
                    .map(|id| format!(r#"["{id}",false]"#))
                    .collect::<Vec<_>>()
                    .join(",");
                hex::encode(Sha256::digest(format!("[{entries}]")))
            })
            .collect();
        input.validate().unwrap();
        let batch = |page: usize, slice: &[Uuid]| {
            json!({
                "page":page,"total":101,"size":100,"totalPages":2,
                "items":slice.iter().map(|id|json!({"versionId":id,"revoked":false})).collect::<Vec<_>>()
            })
        };
        let first = batch(1, &ids[..100]);
        let second = batch(2, &ids[100..]);
        let mut seen = BTreeSet::new();
        assert_eq!(
            input
                .accept_page(1, first.clone(), &mut seen)
                .unwrap()
                .len(),
            100
        );
        assert_eq!(
            input
                .accept_page(2, second.clone(), &mut seen)
                .unwrap()
                .len(),
            1
        );
        assert!(input.accept_page(2, second.clone(), &mut seen).is_err());
        let mut reordered = first;
        reordered["items"].as_array_mut().unwrap().swap(0, 1);
        assert!(
            input
                .accept_page(1, reordered, &mut BTreeSet::new())
                .is_err()
        );
        for (field, value) in [
            ("/items/0/revoked", json!(true)),
            ("/items/0/versionId", json!(Uuid::new_v4())),
            ("/items/0/revoked", json!("false")),
            ("/items", json!([])),
            ("/total", json!(102)),
            ("/page", json!(1)),
            ("/size", json!(1)),
            ("/totalPages", json!(3)),
        ] {
            let mut changed = second.clone();
            *changed.pointer_mut(field).unwrap() = value;
            assert!(input.accept_page(2, changed, &mut BTreeSet::new()).is_err());
        }
    }

    #[test]
    fn cancellation_before_publication_discards_the_private_temporary_file() {
        let root = tempfile::tempdir().unwrap();
        let path = root.path().join("versions.xlsx");
        let temp = stage(&path, b"example").unwrap();
        let request = Uuid::new_v4();
        let pending = Pending::begin(request).unwrap();
        assert!(Pending::begin(Uuid::new_v4()).is_err());
        cancel(&Uuid::new_v4().to_string()).unwrap();
        assert!(pending.check_active().is_ok());
        cancel(&request.to_string()).unwrap();
        assert!(
            pending
                .while_active(|| {
                    temp.persist_noclobber(&path).map_err(|_| DENIED)?;
                    Ok(())
                })
                .is_err()
        );
        assert_eq!(std::fs::read_dir(root.path()).unwrap().count(), 0);
        let next = Pending::begin(Uuid::new_v4()).unwrap();
        drop(pending);
        assert!(next.check_active().is_ok());
    }
}
