//! Use only the local, private session bus. Secret Service owns the key and the
//! collection. Never unlock it, run a returned prompt or invoke a shell helper.
use super::{FAILED, MISSING, UNCERTAIN};
use crate::Result;
use dbus::{
    Path,
    arg::{PropMap, Variant},
    blocking::{Connection, stdintf::org_freedesktop_dbus::Properties},
};
use std::{collections::HashMap, time::Duration};
use zeroize::Zeroizing;

const SERVICE: &str = "org.freedesktop.Secret.Service";
const DEST: &str = "org.freedesktop.secrets";
const COLLECTION: &str = "org.freedesktop.Secret.Collection";
const UNAVAILABLE: &str = "VAULT_UNAVAILABLE";
const LOCKED: &str = "VAULT_LOCKED";
const WAIT: Duration = Duration::from_secs(3);
type Object = Path<'static>;
type Secret = (Object, Vec<u8>, Vec<u8>, String);

fn classify(error: dbus::Error) -> &'static str {
    match error.name() {
        Some("org.freedesktop.Secret.Error.IsLocked") => LOCKED,
        Some(
            "org.freedesktop.DBus.Error.ServiceUnknown"
            | "org.freedesktop.DBus.Error.NoReply"
            | "org.freedesktop.DBus.Error.NameHasNoOwner"
            | "org.freedesktop.DBus.Error.Disconnected",
        ) => UNAVAILABLE,
        _ => FAILED,
    }
}

/// Plain Secret Service sessions require a local transport. A fresh private
/// connection scopes the session to this call and closes it even on failure.
pub(super) fn key(target: &str, create: Option<&str>) -> Result<Zeroizing<String>> {
    let address = std::env::var("DBUS_SESSION_BUS_ADDRESS").map_err(|_| UNAVAILABLE)?;
    if !address.split(';').all(|part| part.starts_with("unix:")) {
        return Err(UNAVAILABLE);
    }
    let bus = Connection::new_session().map_err(|_| UNAVAILABLE)?;
    let service = bus.with_proxy(DEST, "/org/freedesktop/secrets", WAIT);
    let attributes = HashMap::from([
        (
            "xdg:schema".to_owned(),
            "org.veriq.DesktopVault1".to_owned(),
        ),
        ("target".to_owned(), target.to_owned()),
    ]);
    let (unlocked, locked): (Vec<Object>, Vec<Object>) = service
        .method_call(SERVICE, "SearchItems", (&attributes,))
        .map_err(classify)?;
    if !locked.is_empty() {
        return Err(LOCKED);
    }
    if unlocked.is_empty() && create.is_none() {
        return Err(MISSING);
    }
    if unlocked.len() > 1 || (!unlocked.is_empty() && create.is_some()) {
        return Err(FAILED);
    }
    let (_, session): (Variant<String>, Object) = service
        .method_call(SERVICE, "OpenSession", ("plain", Variant("")))
        .map_err(classify)?;
    if session == "/" {
        return Err(FAILED);
    }
    let item = if let Some(fresh) = create {
        let (alias,): (Object,) = service
            .method_call(SERVICE, "ReadAlias", ("default",))
            .map_err(classify)?;
        if alias == "/" {
            return Err(UNAVAILABLE);
        }
        let collection = bus.with_proxy(DEST, alias, WAIT);
        if collection
            .get::<bool>(COLLECTION, "Locked")
            .map_err(classify)?
        {
            return Err(LOCKED);
        }
        let mut properties = PropMap::new();
        properties.insert(
            "org.freedesktop.Secret.Item.Label".into(),
            Variant(Box::new("VeriQ Desktop vault".to_owned())),
        );
        properties.insert(
            "org.freedesktop.Secret.Item.Attributes".into(),
            Variant(Box::new(attributes)),
        );
        let secret = (&session, Vec::<u8>::new(), fresh.as_bytes(), "text/plain");
        let (item, prompt): (Object, Object) = collection
            .method_call(COLLECTION, "CreateItem", (properties, secret, false))
            .map_err(|_| UNCERTAIN)?;
        if prompt != "/" {
            return Err(LOCKED);
        }
        if item == "/" {
            return Err(UNCERTAIN);
        }
        item
    } else {
        unlocked.into_iter().next().ok_or(MISSING)?
    };
    let item = bus.with_proxy(DEST, item, WAIT);
    let ((returned, parameters, data, _),): (Secret,) = item
        .method_call("org.freedesktop.Secret.Item", "GetSecret", (&session,))
        .map_err(classify)?;
    let secret = Zeroizing::new(String::from_utf8(data).map_err(|_| FAILED)?);
    if returned != session
        || !parameters.is_empty()
        || secret.len() != 64
        || !secret.bytes().all(|b| b.is_ascii_hexdigit())
    {
        return Err(FAILED);
    }
    Ok(secret)
}
