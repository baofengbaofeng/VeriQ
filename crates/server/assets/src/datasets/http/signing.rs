//! Evaluate a bounded signing expression against the exact encoded bytes.
//! Expressions have no filesystem, network, environment or key-reading operations.
use super::*;
use aes_gcm::{
    Aes256Gcm, KeyInit,
    aead::{Aead, AeadCore, OsRng},
};
use base64::{Engine, engine::general_purpose::STANDARD};
use hmac::{Hmac, Mac};
use zeroize::Zeroizing;

pub(super) type Strings = BTreeMap<String, String>;
pub(super) type Pairs = Vec<(String, String)>;
pub(super) fn encode(raw: &[u8], form: bool) -> String {
    use std::fmt::Write;
    let mut out = String::new();
    for b in raw {
        if b.is_ascii_alphanumeric() || b"-_.~".contains(b) {
            out.push(*b as char)
        } else if form && *b == b' ' {
            out.push('+')
        } else {
            let _ = write!(out, "%{b:02X}");
        }
    }
    out
}
pub(super) fn pairs(values: &Pairs, form: bool) -> Result<String> {
    let mut out = String::new();
    for (k, v) in values {
        if !out.is_empty() {
            out.push('&')
        }
        out.push_str(&encode(k.as_bytes(), form));
        out.push('=');
        out.push_str(&encode(v.as_bytes(), form));
        if out.len() > 65536 {
            return Err(LIMIT);
        }
    }
    Ok(out)
}
pub(super) struct Wire<'a> {
    pub method: &'a str,
    pub path: &'a str,
    pub timestamp: &'a str,
    pub query: &'a str,
    pub body: &'a [u8],
    pub args: &'a Strings,
    pub ordered: &'a Pairs,
}
impl Wire<'_> {
    fn expr(&self, n: &Value, depth: u8, left: &mut usize) -> Result<Vec<u8>> {
        if depth > 8 || *left == 0 {
            return Err(LIMIT);
        }
        *left -= 1;
        let op = text(&n["op"])?;
        let result = match op {
            "QUERY" => self.query.as_bytes().to_vec(),
            "BODY" => self.body.to_vec(),
            "METHOD" => self.method.as_bytes().to_vec(),
            "PATH" => self.path.as_bytes().to_vec(),
            "TIMESTAMP" => self.timestamp.as_bytes().to_vec(),
            "PARAMETER" => self
                .args
                .get(text(&n["name"])?)
                .ok_or(DENIED)?
                .as_bytes()
                .to_vec(),
            "LITERAL" => text(&n["value"])?.as_bytes().to_vec(),
            "SORTED_QUERY" => {
                let names = n["names"].as_array();
                let mut selected: Pairs = self
                    .ordered
                    .iter()
                    .filter(|(key, _)| names.is_none_or(|list| list.iter().any(|name| name == key)))
                    .cloned()
                    .collect();
                selected.sort();
                pairs(&selected, false)?.into_bytes()
            }
            "JOIN" => {
                let mut out = vec![];
                for (i, node) in n["parts"].as_array().ok_or(DENIED)?.iter().enumerate() {
                    if i > 0 {
                        out.extend_from_slice(text(&n["separator"])?.as_bytes())
                    }
                    out.extend(self.expr(node, depth + 1, left)?);
                    if out.len() > 65536 {
                        return Err(LIMIT);
                    }
                }
                out
            }
            "SHA256" | "BASE64" | "PERCENT_ENCODE" => {
                let input = self.expr(&n["input"], depth + 1, left)?;
                match op {
                    "SHA256" => hex::encode(Sha256::digest(input)).into_bytes(),
                    "BASE64" => STANDARD.encode(input).into_bytes(),
                    _ => encode(&input, false).into_bytes(),
                }
            }
            _ => return Err(DENIED),
        };
        if result.len() > 65536 {
            return Err(LIMIT);
        }
        Ok(result)
    }
    fn signer(&self, auth: &Value, secret: &Value) -> Result<Hmac<Sha256>> {
        let mut mac = <Hmac<Sha256> as Mac>::new_from_slice(text(&secret["key"])?.as_bytes())
            .map_err(|_| DENIED)?;
        mac.update(&self.expr(&auth["input"], 1, &mut 64)?);
        Ok(mac)
    }
    pub fn verify(&self, auth: &Value, secret: &Value, expected: &str) -> Result<bool> {
        if auth["algorithm"] != "HMAC_SHA256"
            || expected.len() != 64
            || expected.bytes().any(|c| c.is_ascii_uppercase())
        {
            return Err(DENIED);
        }
        let expected = hex::decode(expected).map_err(|_| DENIED)?;
        Ok(self.signer(auth, secret)?.verify_slice(&expected).is_ok())
    }
    pub fn authorization(&self, auth: &Value, secret: &Value) -> Result<Zeroizing<String>> {
        let value = match text(&auth["kind"])? {
            "BEARER" => format!("Bearer {}", text(&secret["token"])?),
            "BASIC" => {
                let user = text(&secret["username"])?;
                if user.contains(':') {
                    return Err(DENIED);
                }
                let raw = Zeroizing::new(format!("{}:{}", user, text(&secret["password"])?));
                format!("Basic {}", STANDARD.encode(raw.as_bytes()))
            }
            "API_KEY" => text(&secret["apiKey"])?.to_string(),
            "SIGNED" if auth["algorithm"] == "HMAC_SHA256" => {
                hex::encode(self.signer(auth, secret)?.finalize().into_bytes())
            }
            "SIGNED" if auth["algorithm"] == "AES256_GCM" => {
                let key =
                    Zeroizing::new(STANDARD.decode(text(&secret["key"])?).map_err(|_| DENIED)?);
                let cipher = Aes256Gcm::new_from_slice(&key).map_err(|_| DENIED)?;
                let nonce = Aes256Gcm::generate_nonce(&mut OsRng);
                let mut sealed = nonce.to_vec();
                let data = self.expr(&auth["input"], 1, &mut 64)?;
                sealed.extend(
                    cipher
                        .encrypt(&nonce, data.as_slice())
                        .map_err(|_| DENIED)?,
                );
                STANDARD.encode(sealed)
            }
            _ => return Err(DENIED),
        };
        Ok(Zeroizing::new(value))
    }
}
