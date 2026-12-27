//! Only one approved equality lookup. Identifiers are schema-checked and
//! quoted, values are bound by the driver. No caller-supplied query language.
use super::*;
use std::collections::BTreeSet;
use std::sync::LazyLock;

const BAD: AssetError = bad("DATABASE_EVIDENCE_POLICY_INVALID");
const UNAVAILABLE: AssetError = AssetError {
    status: 502,
    code: "DATABASE_EVIDENCE_UNAVAILABLE",
};
const SIZE: usize = 25;
static POLICY: LazyLock<Option<jsonschema::Validator>> =
    LazyLock::new(|| crate::authoring::schema("EvidenceConnectionDatabaseSettings"));
fn identifier(k: &str) -> bool {
    (1..=63).contains(&k.len())
        && k.bytes()
            .enumerate()
            .all(|(i, c)| c == b'_' || c.is_ascii_alphabetic() || (i > 0 && c.is_ascii_digit()))
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Object {
    pub name: String,
    pub key: String,
    fields: Vec<String>,
    #[serde(default)]
    masked_fields: BTreeSet<String>,
    tenant_field: Option<String>,
    tenant_value: Option<String>,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Rule {
    pub name: String,
    pub object: String,
    field: String,
    expected: String,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Policy {
    engine: String,
    host: String,
    port: u16,
    database: String,
    username: String,
    pub environment_id: Uuid,
    pub objects: Vec<Object>,
    pub rules: Vec<Rule>,
    pub allow_exploration: bool,
    schema: Option<String>,
    auth_database: Option<String>,
    replica_set: Option<String>,
}
impl Policy {
    pub fn parse(config: &Value) -> Result<Self> {
        if !POLICY.as_ref().ok_or(BAD)?.is_valid(config) || !portable(config, 0) {
            return Err(BAD);
        }
        let policy: Self = serde_json::from_value(config.clone()).map_err(|_| BAD)?;
        policy.check()?;
        Ok(policy)
    }
    fn check(&self) -> Result<()> {
        let mut seen = BTreeSet::new();
        if self.host.contains(':') && self.host.parse::<std::net::Ipv6Addr>().is_err()
            || !identifier(&self.database)
            || self.schema.as_deref().is_some_and(|v| !identifier(v))
            || (self.engine == "MYSQL" && self.schema.as_ref().is_some_and(|v| v != &self.database))
            || (self.engine == "MONGODB" && self.schema.is_some())
            || (self.engine != "MONGODB"
                && (self.auth_database.is_some() || self.replica_set.is_some()))
        {
            return Err(BAD);
        }
        for obj in &self.objects {
            if !identifier(&obj.name)
                || !identifier(&obj.key)
                || !seen.insert(obj.name.to_ascii_lowercase())
                || obj.tenant_field.is_some() != obj.tenant_value.is_some()
                || obj
                    .tenant_field
                    .as_ref()
                    .is_some_and(|v| !identifier(v) || v.eq_ignore_ascii_case(&obj.key))
                || obj.masked_fields.iter().any(|k| !obj.fields.contains(k))
            {
                return Err(BAD);
            }
            let mut fields = BTreeSet::new();
            for field in &obj.fields {
                if !identifier(field)
                    || !fields.insert(field.to_ascii_lowercase())
                    || (!obj.masked_fields.contains(field) && public_field(field).is_err())
                {
                    return Err(BAD);
                }
            }
        }
        seen.clear();
        for rule in &self.rules {
            if !seen.insert(rule.name.clone())
                || !self.objects.iter().any(|v| {
                    v.name == rule.object
                        && v.fields.contains(&rule.field)
                        && !v.masked_fields.contains(&rule.field)
                })
            {
                return Err(BAD);
            }
        }
        Ok(())
    }
    pub fn destination(&self, wid: &str) -> Value {
        json!({"workspaceId":wid,"engine":self.engine,"host":self.host,"port":self.port,
            "database": self.database,
            "username": self.username,
            "schema": self.schema,
            "authDatabase": self.auth_database,
            "replicaSet": self.replica_set
        })
    }
    pub fn accepts(&self, name: &str, rule: Option<&str>) -> Result<&Object> {
        let obj = self
            .objects
            .iter()
            .find(|v| v.name == name)
            .ok_or(FORBIDDEN)?;
        if !rule.map_or(self.allow_exploration, |r| {
            self.rules.iter().any(|v| v.name == r && v.object == name)
        }) {
            return Err(FORBIDDEN);
        }
        Ok(obj)
    }
    fn source(&self, w: i64, password: &str) -> Result<Source> {
        let host = if self.host.contains(':') {
            format!("[{}]", self.host)
        } else {
            self.host.clone()
        };
        let address = format!("{host}:{}/{}", self.port, self.database);
        if self.engine == "ORACLE" {
            return serde_json::from_value(json!({
                "workspace": w,
                "kind": "ORACLE",
                "username": self.username,
                "password": password,
                "url": address
            }))
            .map_err(|_| UNAVAILABLE);
        }
        let scheme = match &*self.engine {
            "MYSQL" => "mysql",
            "POSTGRESQL" => "postgresql",
            "MONGODB" => "mongodb",
            _ => return Err(BAD),
        };
        let mut url = reqwest::Url::parse(&format!("{scheme}://{address}")).map_err(|_| BAD)?;
        url.set_username(&self.username).map_err(|_| BAD)?;
        url.set_password(Some(password)).map_err(|_| BAD)?;
        if self.engine == "MONGODB" {
            if let Some(ref value) = self.auth_database {
                url.query_pairs_mut().append_pair("authSource", value);
            }
            if let Some(ref value) = self.replica_set {
                url.query_pairs_mut().append_pair("replicaSet", value);
            }
        }
        serde_json::from_value(json!({"workspace":w,"kind":self.engine,"url":url.as_str()}))
            .map_err(|_| BAD)
    }
    pub async fn read(
        &self,
        workspace: i64,
        id: &str,
        sealed: &[u8],
        selection: Option<(&str, Option<&str>, &str)>,
    ) -> Result<Value> {
        if !veriq_settings::current().await {
            return Err(FORBIDDEN);
        }
        let password = crate::versions::connection_secret(workspace, id, sealed)?;
        let source = self.source(workspace, &password)?;
        let _global = SLOTS.try_acquire().map_err(|_| BUSY)?;
        let slot = checkout(key(id, &source))?;
        let _permit = slot.readers.try_acquire().map_err(|_| BUSY)?;
        let driver = slot.driver.get_or_try_init(|| connect(&source)).await?;
        let Some((name, rule, value)) = selection else {
            driver.health().await?;
            return Ok(json!({"status":"OK"}));
        };
        let obj = self.accepts(name, rule)?;
        let rule = self
            .rules
            .iter()
            .find(|r| r.object == name && Some(r.name.as_str()) == rule);
        let columns: Vec<_> = if let Some(r) = rule {
            vec![r.field.clone()]
        } else {
            obj.fields.clone()
        };
        let input = Lookup {
            schema: self.schema.as_deref(),
            obj,
            value,
            columns: &columns,
        };
        let mut rows = driver.lookup(&input).await?;
        let truncated = rows.len() > SIZE;
        rows.truncate(SIZE);
        let mut redacted = false;
        for row in &mut rows {
            let values = row.as_object_mut().ok_or(UNAVAILABLE)?;
            values.retain(|k, _| columns.contains(k));
            for k in &columns {
                if obj.masked_fields.contains(k) {
                    values.insert(k.clone(), json!("***"));
                } else if let Some(v) = values.get_mut(k)
                    && (v.is_object()
                        || v.is_array()
                        || v.as_str().is_some_and(|s| s.len() > 512)
                        || !portable(v, 0))
                {
                    *v = Value::Null;
                    redacted = true
                }
            }
        }
        if serde_json::to_vec(&rows).map_err(|_| UNAVAILABLE)?.len() > 65536 {
            return Err(LIMIT);
        }
        let outcome = if rows.is_empty() || truncated {
            "UNVERIFIABLE"
        } else if let Some(r) = rule {
            if redacted || rows.len() != 1 || rows[0][&r.field].is_null() {
                "UNVERIFIABLE"
            } else if rows[0][&r.field] == r.expected {
                "SUPPORTED"
            } else {
                "INCONSISTENT"
            }
        } else {
            "OBSERVATION"
        };
        Ok(json!({"rows":rows,"truncated":truncated,"outcome":outcome}))
    }
}
struct Lookup<'a> {
    schema: Option<&'a str>,
    obj: &'a Object,
    value: &'a str,
    columns: &'a [String],
}
#[derive(Clone, Copy)]
enum Dialect {
    MySql,
    Pg,
    #[cfg(feature = "oracle")]
    Oracle,
}
impl Lookup<'_> {
    fn sql(&self, d: Dialect) -> String {
        let wrap = |s: &str| {
            if matches!(d, Dialect::MySql) {
                format!("`{s}`")
            } else {
                format!("\"{s}\"")
            }
        };
        let table = match self.schema {
            Some(s) => format!("{}.{}", wrap(s), wrap(&self.obj.name)),
            None => wrap(&self.obj.name),
        };
        // Masked columns are replaced by literals in the projection itself.
        let fields = self
            .columns
            .iter()
            .map(|k| {
                let column = wrap(k);
                let expression = if self.obj.masked_fields.contains(k) {
                    "'***'".to_owned()
                } else {
                    match d {
                        Dialect::MySql => format!("LEFT(CAST({column} AS CHAR),513)"),
                        Dialect::Pg => format!("LEFT(CAST({column} AS TEXT),513)"),
                        #[cfg(feature = "oracle")]
                        Dialect::Oracle => format!("SUBSTR(TO_CHAR({column}),1,513)"),
                    }
                };
                format!("{expression} AS {column}")
            })
            .collect::<Vec<_>>()
            .join(",");
        let (key, tenant, limit) = match d {
            Dialect::MySql => ("?", "?", "LIMIT 26"),
            Dialect::Pg => ("$1", "$2", "LIMIT 26"),
            #[cfg(feature = "oracle")]
            Dialect::Oracle => (":1", ":2", "FETCH FIRST 26 ROWS ONLY"),
        };
        let compare = |k: &str, placeholder: &str| {
            let name = wrap(k);
            match d {
                Dialect::MySql => format!("BINARY CAST({name} AS CHAR)=BINARY {placeholder}"),
                Dialect::Pg => format!("CAST({name} AS TEXT)={placeholder}"),
                #[cfg(feature = "oracle")]
                Dialect::Oracle => format!("TO_CHAR({name})={placeholder}"),
            }
        };
        let mut filter = compare(&self.obj.key, key);
        if let Some(k) = &self.obj.tenant_field {
            filter.push_str(" AND ");
            filter.push_str(&compare(k, tenant));
        }
        format!("SELECT {fields} FROM {table} WHERE {filter} {limit}")
    }
    #[cfg(feature = "mongodb")]
    async fn mongo(&self, client: &mongodb::Client) -> Result<Vec<Value>> {
        use futures_util::TryStreamExt;
        use mongodb::bson::{Document, doc};
        let collection = client
            .default_database()
            .ok_or(BAD)?
            .collection::<Value>(&self.obj.name);
        let mut filter = Document::new();
        filter.insert(self.obj.key.clone(), self.value);
        if let (Some(k), Some(v)) = (&self.obj.tenant_field, &self.obj.tenant_value) {
            filter.insert(k.clone(), v);
        }
        let mut projection = doc! {"_id":0};
        for key in self.columns {
            if self.obj.masked_fields.contains(key) {
                projection.insert(key.clone(), doc! {"$literal":"***"});
            } else {
                projection.insert(key.clone(), 1);
            }
        }
        let mut cursor = collection
            .find(filter)
            .projection(projection)
            .limit(26)
            .max_time(Duration::from_secs(4))
            .await
            .map_err(|_| UNAVAILABLE)?;
        let mut rows = vec![];
        while let Some(row) = cursor.try_next().await.map_err(|_| UNAVAILABLE)? {
            if row.to_string().len() > 65536 {
                return Err(LIMIT);
            }
            rows.push(row);
        }
        Ok(rows)
    }
}
// Driver messages may include connection strings. Only expose recognized
// error categories, and keep evidence queries on their existing error path.
fn health_error(error: sqlx::Error) -> AssetError {
    let code = match error {
        sqlx::Error::PoolTimedOut => "EVIDENCE_CHECK_TIMEOUT",
        sqlx::Error::Tls(_) => "EVIDENCE_DATABASE_TLS",
        sqlx::Error::Io(error) => match error.kind() {
            std::io::ErrorKind::TimedOut => "EVIDENCE_CHECK_TIMEOUT",
            std::io::ErrorKind::ConnectionRefused => "EVIDENCE_DATABASE_REFUSED",
            _ => return UNAVAILABLE,
        },
        sqlx::Error::Database(error) => {
            let number = error
                .try_downcast_ref::<sqlx_mysql::MySqlDatabaseError>()
                .map(|e| e.number());
            match (number, error.code().as_deref()) {
                (Some(1049), _) | (_, Some("3D000")) => "EVIDENCE_DATABASE_NOT_FOUND",
                (Some(1044 | 1142), _) | (_, Some("42501")) => "EVIDENCE_DATABASE_ACCESS_DENIED",
                (Some(1045), _) | (_, Some("28P01" | "28000")) => "EVIDENCE_DATABASE_AUTH_FAILED",
                _ => return UNAVAILABLE,
            }
        }
        _ => return UNAVAILABLE,
    };
    AssetError { status: 502, code }
}
impl Driver {
    async fn health(&self) -> Result<()> {
        match self {
            Driver::MySql(pool) => {
                sqlx::query("SELECT 1")
                    .execute(pool)
                    .await
                    .map_err(health_error)?;
            }
            Driver::Postgres(pool) => {
                sqlx::query("SELECT 1")
                    .execute(pool)
                    .await
                    .map_err(health_error)?;
            }
            #[cfg(feature = "mongodb")]
            Driver::Mongo(c) => {
                c.default_database()
                    .ok_or(BAD)?
                    .run_command(mongodb::bson::doc! {"ping":1})
                    .await
                    .map_err(|_| UNAVAILABLE)?;
            }
            #[cfg(feature = "oracle")]
            Driver::Oracle(pool) => {
                oracle(pool.clone(), None).await?;
            }
            Driver::Http(_) => return Err(BAD),
        };
        Ok(())
    }
    async fn lookup(&self, input: &Lookup<'_>) -> Result<Vec<Value>> {
        macro_rules! read {
            ($pool:expr,$kind:expr) => {{
                let sql = input.sql($kind);
                let mut stmt = sqlx::query(&sql).bind(input.value);
                if let Some(ref tenant) = input.obj.tenant_value {
                    stmt = stmt.bind(tenant)
                }
                let mut rows = vec![];
                for row in stmt.fetch_all($pool).await.map_err(|_| UNAVAILABLE)? {
                    let mut fields = serde_json::Map::new();
                    for (i, k) in input.columns.iter().enumerate() {
                        let v: Option<String> = row.try_get(i).map_err(|_| UNAVAILABLE)?;
                        fields.insert(k.clone(), json!(v));
                    }
                    rows.push(Value::Object(fields))
                }
                Ok(rows)
            }};
        }
        match self {
            Driver::MySql(pool) => read!(pool, Dialect::MySql),
            Driver::Postgres(pool) => read!(pool, Dialect::Pg),
            #[cfg(feature = "mongodb")]
            Driver::Mongo(client) => input.mongo(client).await,
            #[cfg(feature = "oracle")]
            Driver::Oracle(pool) => oracle(pool.clone(), Some(input)).await,
            Driver::Http(_) => Err(BAD),
        }
    }
}
#[cfg(feature = "oracle")]
async fn oracle(pool: oracle::pool::Pool, input: Option<&Lookup<'_>>) -> Result<Vec<Value>> {
    let permit = ORACLE_SLOTS.try_acquire().map_err(|_| BUSY)?;
    let plan = input.map(|p| {
        (
            p.sql(Dialect::Oracle),
            p.columns.to_vec(),
            p.value.to_owned(),
            p.obj.tenant_value.clone(),
        )
    });
    tokio::task::spawn_blocking(move || {
        let _permit = permit;
        let db = pool.get().map_err(|_| UNAVAILABLE)?;
        db.set_call_timeout(Some(Duration::from_secs(4)))
            .map_err(|_| UNAVAILABLE)?;
        let Some((sql, fields, value, tenant)) = plan else {
            db.ping().map_err(|_| UNAVAILABLE)?;
            return Ok(vec![]);
        };
        let mut args: Vec<&dyn oracle::sql_type::ToSql> = vec![&value];
        if let Some(ref v) = tenant {
            args.push(v)
        }
        let mut rows = vec![];
        for row in db.query(&sql, &args).map_err(|_| UNAVAILABLE)? {
            let row = row.map_err(|_| UNAVAILABLE)?;
            let mut item = serde_json::Map::new();
            for (i, k) in fields.iter().enumerate() {
                let v: Option<String> = row.get(i).map_err(|_| UNAVAILABLE)?;
                item.insert(k.clone(), json!(v));
            }
            rows.push(Value::Object(item));
        }
        Ok(rows)
    })
    .await
    .map_err(|_| UNAVAILABLE)?
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn connection_check_maps_health_errors_without_driver_text() {
        let refused = sqlx::Error::Io(std::io::Error::new(
            std::io::ErrorKind::ConnectionRefused,
            "private-host",
        ));
        assert_eq!(health_error(refused).code, "EVIDENCE_DATABASE_REFUSED");
        assert_eq!(
            health_error(sqlx::Error::PoolTimedOut).code,
            "EVIDENCE_CHECK_TIMEOUT"
        );
        assert_eq!(
            health_error(sqlx::Error::Protocol("private-value".into())).code,
            UNAVAILABLE.code
        );
    }
    #[test]
    fn masked_columns_are_never_selected_or_compared() {
        let mut settings = json!({
            "engine": "MYSQL",
            "host": "127.0.0.1",
            "port": 3306,
            "database": "orders",
            "username": "reader",
    "environmentId": "706a9856-a9ac-46f3-98c0-42809c120271",
            "objects": [{
        "name": "orders",
        "key": "run_id",
        "fields": ["state","token"],
        "maskedFields": ["token"],
        "tenantField": "tenant",
        "tenantValue": "acme"
    }],
    "rules":[{"name":"done","object":"orders","field":"state","expected":"paid"}],"allowExploration":true});
        let p = Policy::parse(&settings).unwrap();
        let obj = p.accepts("orders", None).unwrap();
        let q = Lookup {
            schema: None,
            obj,
            value: "untrusted",
            columns: &obj.fields,
        };
        for dialect in [Dialect::MySql, Dialect::Pg] {
            let sql = q.sql(dialect);
            assert_eq!(sql.matches("token").count(), 1);
            assert!(
                sql.contains("'***' AS ")
                    && sql.contains(" AND ")
                    && !sql.contains("acme")
                    && !sql.contains("untrusted")
            );
        }
        settings["rules"][0]["field"] = json!("token");
        assert!(Policy::parse(&settings).is_err());
        settings["rules"] = json!([]);
        settings["objects"][0]["tenantField"] = json!("RUN_ID");
        assert!(Policy::parse(&settings).is_err());
        settings["objects"][0]["tenantField"] = json!("tenant");
        settings["objects"][0]["maskedFields"] = json!([]);
        assert!(Policy::parse(&settings).is_err());
    }
}
