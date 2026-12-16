use super::*;
use reqwest::header::{HeaderMap, HeaderName, HeaderValue};
use signing::{Pairs, Strings, Wire, pairs};

pub(super) fn parameters(source: &Value, args: &Value) -> Result<Strings> {
    let values = args.as_object().ok_or(DENIED)?;
    let types = source["parameters"].as_object().ok_or(DENIED)?;
    if types.len() != values.len() {
        return Err(DENIED);
    }
    let mut params = Strings::new();
    for (k, kind) in types {
        let v = values.get(k).ok_or(DENIED)?;
        let valid = match text(kind)? {
            "integer" => v.as_f64().is_some_and(|n| n.fract() == 0.0),
            "number" => v.is_number(),
            "boolean" => v.is_boolean(),
            "string" => v.is_string(),
            "array" => v.is_array(),
            "object" => v.is_object(),
            "null" => v.is_null(),
            _ => false,
        };
        if !valid {
            return Err(DENIED);
        }
        params.insert(
            k.clone(),
            if let Some(s) = v.as_str() {
                s.to_owned()
            } else {
                String::from_utf8(crate::authoring::canonical(v)).map_err(|_| DENIED)?
            },
        );
    }
    Ok(params)
}

pub enum Prepared {
    Send(Box<Pending>),
    Verified(bool),
}
pub struct Pending {
    alias: String,
    source: Source,
    method: reqwest::Method,
    url: reqwest::Url,
    headers: HeaderMap,
    body: Vec<u8>,
}
impl Pending {
    pub(super) async fn send(self, left: &mut usize, digest: &mut Sha256) -> Result<Value> {
        let _global = SLOTS.try_acquire().map_err(|_| AssetError {
            status: 429,
            code: "DATASET_BUSY",
        })?;
        let (client, _lease) = pools::http(&self.alias, &self.source).await?;
        let mut response = client
            .request(self.method, self.url)
            .headers(self.headers)
            .body(self.body)
            .timeout(Duration::from_secs(4))
            .send()
            .await
            .map_err(|_| SOURCE_ERROR)?;
        if !response.status().is_success()
            || response
                .headers()
                .get("content-encoding")
                .is_some_and(|v| v != "identity")
        {
            return Err(SOURCE_ERROR);
        }
        let mut bytes = vec![];
        while let Some(chunk) = response.chunk().await.map_err(|_| SOURCE_ERROR)? {
            *left = left.checked_sub(chunk.len()).ok_or(LIMIT)?;
            bytes.extend_from_slice(&chunk);
        }
        digest.update((bytes.len() as u64).to_be_bytes());
        digest.update(&bytes);
        serde_json::from_slice(&bytes).map_err(|_| SOURCE_ERROR)
    }
}
fn expand(mut raw: &str, params: &Strings, timestamp: &str) -> Result<String> {
    let mut value = String::new();
    while let Some((literal, tail)) = raw.split_once("{{") {
        let (name, rest) = tail.split_once("}}").ok_or(DENIED)?;
        value.push_str(literal);
        value.push_str(if name == "request.timestamp" {
            timestamp
        } else {
            params
                .get(name.strip_prefix("arg.").ok_or(DENIED)?)
                .ok_or(DENIED)?
        });
        if value.len() > 4096 {
            return Err(LIMIT);
        }
        raw = rest;
    }
    value.push_str(raw);
    if value.len() > 4096 || !value.bytes().all(|b| (32..=126).contains(&b)) {
        return Err(DENIED);
    }
    Ok(value)
}
impl Preview {
    fn resolve<'a>(&'a self, v: &'a Value) -> Result<&'a str> {
        if let Some(s) = v.as_str() {
            return Ok(s);
        }
        self.params
            .get(text(&v["parameter"])?)
            .map(String::as_str)
            .ok_or(DENIED)
    }
    fn ordered(&self, array: &Value) -> Result<Pairs> {
        let mut output = vec![];
        let mut len = 0;
        for entry in array.as_array().ok_or(DENIED)? {
            let name = text(&entry["name"])?;
            let value = self.resolve(&entry["value"])?;
            len += name.len() + value.len();
            if len > 65536 {
                return Err(LIMIT);
            }
            output.push((name.to_owned(), value.to_owned()));
        }
        Ok(output)
    }
    fn body(&self, v: &Value) -> Result<(Vec<u8>, &'static str)> {
        if v.is_null() {
            return Ok((vec![], ""));
        }
        if let Some(raw) = v.get("raw") {
            if let Some(name) = raw.get("parameter")
                && !self.arguments[text(name)?].is_string()
            {
                return Err(DENIED);
            }
            return Ok((
                self.resolve(raw)?.as_bytes().to_vec(),
                "text/plain; charset=utf-8",
            ));
        }
        if let Some(form) = v.get("form") {
            return Ok((
                pairs(&self.ordered(form)?, true)?.into_bytes(),
                "application/x-www-form-urlencoded",
            ));
        }
        let data = if let Some(p) = v.get("parameter") {
            self.arguments.get(text(p)?).ok_or(DENIED)?
        } else {
            v.get("json").ok_or(DENIED)?
        };
        Ok((crate::authoring::canonical(data), "application/json"))
    }
    pub async fn prepare(
        &self,
        db: &mut MySqlConnection,
        uid: i64,
        probe: Option<(i64, &str)>,
    ) -> Result<Prepared> {
        self.authorize(db, uid).await?;
        let source = &self.doc["source"];
        let mut ordered = self.ordered(&source["query"])?;
        if let Some(p) = source.get("pagination") {
            let token = if p["kind"] == "PAGE" {
                Some(self.number.to_string())
            } else {
                self.cursor.clone()
            };
            if let Some(v) = token {
                ordered.push((text(&p["parameter"])?.to_owned(), v))
            }
        }
        let query = pairs(&ordered, false)?;
        let (body, media) = self.body(&source["body"])?;
        if query.len() > 8192 || body.len() > 65536 {
            return Err(LIMIT);
        }
        let timestamp = probe
            .map_or_else(|| time::OffsetDateTime::now_utc().unix_timestamp(), |p| p.0)
            .to_string();
        let mut headers = HeaderMap::new();
        headers.insert("accept-encoding", HeaderValue::from_static("identity"));
        if !media.is_empty() {
            headers.insert("content-type", HeaderValue::from_static(media));
        }
        for (k, v) in source["headers"].as_object().ok_or(DENIED)? {
            let value = expand(text(v)?, &self.params, &timestamp)?;
            headers.insert(
                HeaderName::from_bytes(k.as_bytes()).map_err(|_| DENIED)?,
                HeaderValue::from_str(&value).map_err(|_| DENIED)?,
            );
        }
        let method = text(&source["method"])?;
        let path = text(&source["path"])?;
        let wire = Wire {
            method,
            path,
            timestamp: &timestamp,
            query: &query,
            body: &body,
            args: &self.params,
            ordered: &ordered,
        };
        let auth = &source["auth"];
        if auth["kind"] != "NONE" {
            let secret = crate::versions::dataset_secret(
                db,
                self.workspace,
                text(&auth["secretVersionId"])?,
            )
            .await?;
            if let Some((_, expected)) = probe {
                return Ok(Prepared::Verified(wire.verify(auth, &secret, expected)?));
            }
            let name = auth["header"].as_str().unwrap_or("authorization");
            let value = wire.authorization(auth, &secret)?;
            let mut header = HeaderValue::from_str(&value).map_err(|_| DENIED)?;
            header.set_sensitive(true);
            headers.insert(
                HeaderName::from_bytes(name.as_bytes()).map_err(|_| DENIED)?,
                header,
            );
        } else if probe.is_some() {
            return Err(DENIED);
        }
        if headers
            .iter()
            .map(|(k, v)| k.as_str().len() + v.len() + 4)
            .sum::<usize>()
            > 16384
        {
            return Err(LIMIT);
        }
        let mut url = reqwest::Url::parse(&self.connection.origin).map_err(|_| DENIED)?;
        url.set_path(path);
        if !query.is_empty() {
            url.set_query(Some(&query));
        }
        if url.path() != path || url.query().unwrap_or("") != query {
            return Err(DENIED);
        }
        let registered:Source=serde_json::from_value(json!({"kind":"HTTP","workspace":self.workspace,
            "url":self.connection.origin,"address":self.connection.address,"caPem":self.connection.ca_pem})).map_err(|_|DENIED)?;
        Ok(Prepared::Send(Box::new(Pending {
            alias: self.alias.clone(),
            source: registered,
            method: method.parse().map_err(|_| DENIED)?,
            url,
            headers,
            body,
        })))
    }
}
