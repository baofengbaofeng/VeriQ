use super::*;
use std::{
    cell::{Cell, RefCell},
    collections::BTreeMap,
    fs,
    io::Write,
};
use zeroize::Zeroizing;

#[derive(Default)]
struct Fake {
    locked: Cell<bool>,
    keys: RefCell<BTreeMap<String, String>>,
}

impl Keys for Fake {
    fn key(&self, target: &str, create: Option<&str>) -> Result<Zeroizing<String>> {
        if self.locked.get() {
            return Err("VAULT_LOCKED");
        }
        let mut keys = self.keys.borrow_mut();
        if let Some(key) = create {
            assert!(!keys.contains_key(target));
            keys.insert(target.to_owned(), key.to_owned());
        }
        keys.get(target).cloned().map(Zeroizing::new).ok_or(MISSING)
    }
}

struct Profile {
    _temp: tempfile::TempDir,
    root: std::path::PathBuf,
    scope: Scope,
    package: Value,
    keys: Fake,
}

impl Profile {
    fn new() -> Self {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().join("profile");
        #[cfg(unix)]
        veriq_platform_native::directory(&root).unwrap();
        #[cfg(windows)]
        veriq_platform_native::private_directory(&root).unwrap();
        let id = || Uuid::new_v4().to_string();
        let scope = Scope {
            user: id(),
            workspace: id(),
            device: id(),
        };
        let package = json!({
            "v":2,"packageId":id(),"user":scope.user,"runtimeId":scope.device,
            "issuerId":"issuer","workspaceId":scope.workspace,
            "data":{"secretVersions":[{"secretRef":"login","versionId":id()}]}
        });
        Self {
            _temp: temp,
            root,
            scope,
            package,
            keys: Fake::default(),
        }
    }

    fn set(&self) -> Value {
        json!({"operation":"setCredential","bundleId":self.package["packageId"],
            "reference":{"issuerId":"issuer","workspaceId":self.scope.workspace,
                "secretRef":"login","versionId":self.package["data"]["secretVersions"][0]["versionId"]},
            "value":{"password":"test-secret","custom":{"nested":true}}})
    }

    fn request(&self, request: &Value) -> Result<Value> {
        dispatch(
            self.root.as_path(),
            &self.scope,
            request,
            Some(&self.package),
            &self.keys,
        )
    }

    fn list(&self) -> Result<Value> {
        self.request(&json!({"operation":"credentials","bundleId":self.package["packageId"]}))
    }

    fn legacy(&self, workspace: &str) -> Vec<u8> {
        let version = self.package["data"]["secretVersions"][0]["versionId"]
            .as_str()
            .unwrap();
        let key = slot("issuer", workspace, "login", version);
        let bytes = serde_json::to_vec(&json!({(key): self.set()["value"]})).unwrap();
        let mut file =
            crate::recording::private_file(&self.root.as_path().join("local-secrets.json"))
                .unwrap();
        file.write_all(&bytes).unwrap();
        bytes
    }
}

#[test]
fn mutations_accept_only_catalog_pins_and_never_echo_values() {
    let p = Profile::new();
    assert_eq!(p.list().unwrap()["references"][0]["configured"], false);
    for field in ["issuerId", "workspaceId", "secretRef", "versionId"] {
        let mut request = p.set();
        request["reference"][field] = json!("other");
        assert_eq!(p.request(&request), Err(DENIED));
    }
    for invalid in [
        json!(null),
        json!({}),
        json!({"password":"  "}),
        json!({"token":7}),
        json!({"custom":"a".repeat(32768)}),
    ] {
        let mut request = p.set();
        request["value"] = invalid;
        assert_eq!(p.request(&request), Err(INVALID));
    }
    let mut extra = p.set();
    extra["reference"]["path"] = json!("private");
    assert!(p.request(&extra).is_err());
    assert!(
        p.request(&json!({"operation":"migrateCredentials","path":"private"}))
            .is_err()
    );
    assert_eq!(fs::read_dir(p.root.as_path()).unwrap().count(), 0);
    assert_eq!(p.request(&p.set()).unwrap(), json!({"saved":true}));
    let list = p.list().unwrap();
    assert_eq!(list["references"][0]["configured"], true);
    assert!(!list.to_string().contains("test-secret"));
    let stored = fs::read_to_string(p.root.as_path().join("credential-vault.json")).unwrap();
    assert!(!stored.contains("test-secret"));
    assert!(!stored.contains(p.keys.keys.borrow().values().next().unwrap()));
    let mut remove = p.set();
    remove["operation"] = json!("removeCredential");
    assert!(p.request(&remove).is_err());
    remove.as_object_mut().unwrap().remove("value");
    assert_eq!(p.request(&remove).unwrap(), json!({"saved":true}));
    assert_eq!(p.list().unwrap()["references"][0]["configured"], false);
}

#[test]
fn recovery_only_activates_empty_interrupted_initialization() {
    let p = Profile::new();
    let recover = json!({"operation":"recoverCredentialInitialization"});
    assert!(p.request(&recover).is_err());
    p.keys.locked.set(true);
    assert_eq!(p.request(&p.set()), Err("VAULT_LOCKED"));
    assert_eq!(issue(p.root.as_path(), &p.scope), Some(json!(PENDING)));
    p.keys.locked.set(false);
    assert_eq!(p.request(&p.set()), Err(PENDING));
    assert!(p.keys.keys.borrow().is_empty());
    assert_eq!(p.request(&recover).unwrap()["recovered"], true);
    assert_eq!(p.list().unwrap()["references"][0]["configured"], false);
    p.request(&p.set()).unwrap();
    p.keys.keys.borrow_mut().clear();
    assert!(p.request(&recover).is_err());
    assert_eq!(p.request(&p.set()), Err(MISSING));
    assert!(p.keys.keys.borrow().is_empty());
}

#[test]
fn tampered_or_rebound_tables_fail_closed() {
    let mut p = Profile::new();
    p.request(&p.set()).unwrap();
    let user = p.scope.user.clone();
    p.scope.user = Uuid::new_v4().to_string();
    assert_eq!(p.list(), Err(DENIED));
    assert_eq!(issue(p.root.as_path(), &p.scope), Some(json!(FAILED)));
    p.scope.user = user;
    let path = p.root.as_path().join("credential-vault.json");
    let mut record: Value = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
    let mut body = record["sealed"].as_str().unwrap().to_owned();
    body.replace_range(..1, if body.starts_with('A') { "B" } else { "A" });
    record["sealed"] = json!(body);
    fs::write(&path, record.to_string()).unwrap();
    assert_eq!(p.list(), Err(FAILED));
    assert_eq!(p.request(&p.set()), Err(FAILED));
    assert_eq!(fs::read_to_string(path).unwrap(), record.to_string());
}

#[test]
fn migration_verifies_scope_and_retries_only_the_same_source() {
    let p = Profile::new();
    let migrate = json!({"operation":"migrateCredentials"});
    let path = p.root.as_path().join("local-secrets.json");
    let invalid = p.legacy(&Uuid::new_v4().to_string());
    assert_eq!(p.request(&migrate), Err(INVALID));
    assert_eq!(fs::read(&path).unwrap(), invalid);
    assert!(p.keys.keys.borrow().is_empty());
    fs::remove_file(&path).unwrap();
    let bytes = p.legacy(&p.scope.workspace);
    assert_eq!(p.list(), Err(MIGRATE));
    assert_eq!(p.request(&p.set()), Err(MIGRATE));
    assert_eq!(p.request(&migrate).unwrap()["migrated"], true);
    assert!(!path.exists());
    assert_eq!(p.list().unwrap()["references"][0]["configured"], true);
    p.legacy(&p.scope.workspace);
    fs::write(&path, [bytes.as_slice(), b" "].concat()).unwrap();
    assert_eq!(p.request(&migrate), Err("VAULT_MIGRATION_CONFLICT"));
    assert!(path.exists());
    fs::write(&path, bytes).unwrap();
    p.request(&migrate).unwrap();
    assert!(!path.exists());
}

#[cfg(unix)]
#[test]
fn migration_rejects_links_and_keeps_the_original() {
    let p = Profile::new();
    let path = p.root.as_path().join("local-secrets.json");
    let source = p.root.as_path().join("other");
    fs::write(&source, b"{}").unwrap();
    std::os::unix::fs::symlink(&source, &path).unwrap();
    assert_eq!(
        p.request(&json!({"operation":"migrateCredentials"})),
        Err(FAILED)
    );
    assert!(path.is_symlink());
    assert_eq!(fs::read(&source).unwrap(), b"{}");
}

#[test]
fn unsupported_pins_and_duplicate_legacy_slots_cannot_initialize_a_vault() {
    let mut p = Profile::new();
    p.package["v"] = json!(1);
    assert_eq!(p.request(&p.set()), Err(DENIED));
    p.package["v"] = json!(2);
    let pin = p.package["data"]["secretVersions"][0].clone();
    p.package["data"]["secretVersions"] = json!([pin, pin]);
    assert_eq!(p.request(&p.set()), Err(DENIED));
    let legacy = p.legacy(&p.scope.workspace);
    let duplicate = [&legacy[..legacy.len() - 1], b",", &legacy[1..]].concat();
    let path = p.root.as_path().join("local-secrets.json");
    fs::write(&path, &duplicate).unwrap();
    assert_eq!(
        p.request(&json!({"operation":"migrateCredentials"})),
        Err(INVALID)
    );
    assert_eq!(fs::read(path).unwrap(), duplicate);
    assert!(p.keys.keys.borrow().is_empty());
}
