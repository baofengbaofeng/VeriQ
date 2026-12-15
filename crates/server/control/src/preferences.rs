use super::*;
use std::collections::{BTreeMap, HashSet};
use std::sync::LazyLock;

static FIELDS: LazyLock<BTreeMap<String, Vec<String>>> = LazyLock::new(|| {
    serde_json::from_str(include_str!(
        "../../../../contracts/fixtures/preference-fields.json"
    ))
    .expect("invalid table field contract")
});

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Sort {
    table: String,
    sort: String,
}
impl Sort {
    fn validate(&self) -> Result<()> {
        let fields = FIELDS.get(&self.table).ok_or(INVALID)?;
        if self.sort.is_empty() {
            return Ok(());
        }
        let limit = if matches!(
            self.table.as_str(),
            "events" | "databaseEvidence" | "planDevices"
        ) {
            1
        } else {
            10
        };
        checked(self.sort.len() <= 2048, INVALID)?;
        let mut seen = HashSet::new();
        for term in self.sort.split(',') {
            let (key, direction) = term.split_once(':').ok_or(INVALID)?;
            let dynamic = fields.iter().any(|f| f == "order")
                && key.strip_prefix("value.").is_some_and(|name| {
                    name.len() <= 160
                        && name
                            .as_bytes()
                            .first()
                            .is_some_and(|c| c.is_ascii_alphabetic() || *c == b'_')
                        && name
                            .bytes()
                            .all(|c| c.is_ascii_alphanumeric() || b"_.-".contains(&c))
                });
            checked(
                (dynamic || fields.iter().any(|f| f == key))
                    && matches!(direction, "asc" | "desc")
                    && seen.insert(key)
                    && seen.len() <= limit,
                INVALID,
            )?;
        }
        Ok(())
    }
}

// Account ownership and the exclusive PATCH lock both come from the authenticated session.
pub(super) async fn handle(db: &mut Db, uid: i64, r: &Request<'_>) -> Result<Response> {
    let mut state = query_scalar::<_, Option<Value>>(
        "SELECT preferences FROM accounts WHERE id=? AND deleted=0",
    )
    .bind(uid)
    .fetch_one(&mut *db)
    .await?
    .unwrap_or_else(|| json!({"sorts":{}}));
    if r.method == "PATCH" {
        checked(r.body.len() <= 4096, INVALID)?;
        let changes: BTreeMap<String, Value> = parse(r.body)?;
        for (key, value) in changes {
            match key.as_str() {
                "language" => checked(matches!(value.as_str(), Some("zh" | "en")), INVALID)?,
                "theme" => checked(matches!(value.as_str(), Some("light" | "dark")), INVALID)?,
                "timeZone" => checked(
                    value
                        .as_str()
                        .is_some_and(|s| s.len() <= 100 && s.parse::<chrono_tz::Tz>().is_ok()),
                    INVALID,
                )?,
                "tableSort" => {
                    let sort: Sort = serde_json::from_value(value).map_err(|_| INVALID)?;
                    sort.validate()?;
                    let sorts = state["sorts"].as_object_mut().ok_or(BUSY)?;
                    if sort.sort.is_empty() {
                        sorts.remove(&sort.table);
                    } else {
                        sorts.insert(sort.table, Value::String(sort.sort));
                    }
                    continue;
                }
                _ => return Err(INVALID),
            }
            state[key] = value;
        }
        query("UPDATE accounts SET preferences=?,updated_by=? WHERE id=?")
            .bind(&state)
            .bind(uid)
            .bind(uid)
            .execute(db)
            .await?;
        tracing::info!(target:"veriq",tag="_com_mysql_success",event="account.preferences.update",user=uid);
    }
    Ok(response(state))
}
