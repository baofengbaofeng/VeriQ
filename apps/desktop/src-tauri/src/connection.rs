//! The employee session and HTTP connection pool belong to one validated destination.
//! The renderer cannot choose a settings file, provide proxy credentials or rebind an Agent.
use crate::{Host, Result, Session, check, origin};
use reqwest::{Client, Proxy, Url};
use serde::{Deserialize, Serialize};
use std::{
    env, fs,
    io::{ErrorKind, Write},
    path::{Path, PathBuf},
    time::Duration,
};
use tauri::WebviewWindow;
use uuid::Uuid;
const INVALID: &str = "INVALID_ORIGIN";
const PROXY: &str = "PROXY_INVALID";
const PROFILE: &str = "INVALID_PROFILE";
const BOUND: &str = "UNBIND_DEVICE_BEFORE_ORIGIN_CHANGE";
const LOCAL: &str = "SOURCE_WORKBENCH_LOCAL_ONLY";

fn local(url: &Url) -> bool {
    matches!(url.host_str(), Some("127.0.0.1" | "localhost" | "[::1]"))
}
fn endpoint(value: &str, proxy: bool) -> Result<String> {
    let error = if proxy { PROXY } else { INVALID };
    let (scheme, authority) = value.split_once("://").ok_or(error)?;
    let authority = if proxy {
        authority
    } else {
        authority.strip_suffix('/').unwrap_or(authority)
    };
    if value.len() > 2048
        || !matches!(scheme, "http" | "https")
        || authority.is_empty()
        || authority.ends_with(':')
        || !authority
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b".:[]-".contains(&b))
    {
        return Err(error);
    }
    let url = Url::parse(value).map_err(|_| error)?;
    if url.port() == Some(0) || !url.has_host() {
        return Err(error);
    }
    if proxy {
        let port = authority
            .rsplit_once(':')
            .and_then(|(_, v)| v.parse::<u16>().ok())
            .filter(|p| *p > 0)
            .ok_or(error)?;
        Ok(format!(
            "{scheme}://{}:{port}",
            url.host_str().ok_or(error)?
        ))
    } else {
        origin(value)
    }
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
#[serde(deny_unknown_fields)]
struct Settings {
    origin: String,
    proxy: String,
}
impl Settings {
    fn parse(server: &str, proxy: &str) -> Result<Self> {
        Ok(Self {
            origin: endpoint(server, false)?,
            proxy: if proxy.is_empty() {
                String::new()
            } else {
                endpoint(proxy, true)?
            },
        })
    }
    fn file(profile: &Path) -> PathBuf {
        profile.join("desktop-connection.json")
    }
    fn read(profile: &Path) -> Result<Option<Self>> {
        let file = Self::file(profile);
        match file.symlink_metadata() {
            Err(e) if e.kind() == ErrorKind::NotFound => return Ok(None),
            Ok(meta) if meta.is_file() && meta.len() <= 8192 => {
                #[cfg(unix)]
                {
                    use std::os::unix::fs::MetadataExt;
                    if meta.uid() != rustix::process::geteuid().as_raw()
                        || meta.mode() & 0o077 != 0
                        || meta.nlink() != 1
                    {
                        return Err(PROFILE);
                    }
                }
                #[cfg(windows)]
                veriq_platform_native::private_path(&file, false).map_err(|_| PROFILE)?;
            }
            _ => return Err(PROFILE),
        }
        let stored: Self =
            serde_json::from_slice(&fs::read(file).map_err(|_| PROFILE)?).map_err(|_| PROFILE)?;
        Self::parse(&stored.origin, &stored.proxy).map(Some)
    }
    fn save(&self, profile: &Path) -> Result<()> {
        verify_profile(profile)?;
        let _ = Self::read(profile)?;
        let tmp = profile.join(format!(".connection-{}.tmp", Uuid::new_v4()));
        let mut output = crate::recording::private_file(&tmp).map_err(|_| PROFILE)?;
        let commit = || -> std::io::Result<()> {
            output.write_all(&serde_json::to_vec(self)?)?;
            output.sync_all()?;
            drop(output);
            fs::rename(&tmp, Self::file(profile))
        };
        if commit().is_err() {
            let _ = fs::remove_file(&tmp);
            return Err(PROFILE);
        }
        Ok(())
    }
    fn client(&self) -> Result<Client> {
        let mut builder = Client::builder()
            .pool_max_idle_per_host(4)
            .pool_idle_timeout(Duration::from_secs(60))
            .timeout(Duration::from_secs(5))
            .redirect(reqwest::redirect::Policy::none());
        if local(&Url::parse(&self.origin).map_err(|_| INVALID)?) {
            // No loopback credentials on an explicit or environment proxy.
            builder = builder.no_proxy();
        } else if !self.proxy.is_empty() {
            builder = builder.proxy(Proxy::all(&self.proxy).map_err(|_| PROXY)?);
        }
        builder.build().map_err(|_| "HOST_UNAVAILABLE")
    }
}
pub(super) fn verify_profile(root: &Path) -> Result<()> {
    if !root.is_absolute() {
        return Err(PROFILE);
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        let meta = root.symlink_metadata().map_err(|_| PROFILE)?;
        if !meta.is_dir()
            || meta.uid() != rustix::process::geteuid().as_raw()
            || meta.mode() & 0o077 != 0
        {
            return Err(PROFILE);
        }
    }
    #[cfg(windows)]
    veriq_platform_native::private_path(root, true).map_err(|_| PROFILE)?;
    Ok(())
}
pub(super) fn initial(server: &str) -> Result<(String, Client)> {
    let settings = Settings::parse(server, "")?;
    let client = settings.client()?;
    Ok((settings.origin, client))
}
impl Host {
    pub(super) fn load_connection(&mut self) -> Result<()> {
        verify_profile(&self.profile)?;
        if cfg!(debug_assertions)
            && let Ok(primary) = env::var("VERIQ_SOURCE_CONTROL_ORIGIN")
        {
            let mut allowed = vec![];
            for item in std::iter::once(primary.as_str()).chain(
                env::var("VERIQ_SOURCE_CONTROL_ORIGINS")
                    .unwrap_or_default()
                    .split(',')
                    .filter(|s| !s.is_empty()),
            ) {
                let url = endpoint(item, false)?;
                if !local(&Url::parse(&url).map_err(|_| LOCAL)?) {
                    return Err(LOCAL);
                }
                if !allowed.contains(&url) {
                    allowed.push(url);
                }
            }
            self.sources = allowed;
            return self
                .apply(Settings::parse(&primary, "")?, false)
                .map(|_| ());
        }
        if let Some(settings) = Settings::read(&self.profile)? {
            self.apply(settings, false)?;
        }
        Ok(())
    }
    fn apply(&mut self, settings: Settings, save: bool) -> Result<Option<reqwest::RequestBuilder>> {
        if !self.sources.is_empty()
            && (!self.sources.contains(&settings.origin) || !settings.proxy.is_empty())
        {
            return Err(LOCAL);
        }
        if settings.origin == self.origin && settings.proxy == self.proxy {
            return Ok(None);
        }
        if !self.binding.device.is_empty()
            || env::var_os("VERIQ_TOKEN_FILE").is_some()
            || env::var_os("VERIQ_CREDENTIAL_TARGET").is_some()
        {
            return Err(BOUND);
        }
        let client = settings.client()?;
        if save && self.sources.is_empty() {
            settings.save(&self.profile)?;
        }
        if let Some((_, stop)) = self.login.take() {
            let _ = stop.send(());
        }
        self.streams.clear();
        self.agent_pool.clear();
        self.editing = Default::default();
        self.recorder = None;
        self.selected.clear();
        let token = self.token.take();
        let revoke = if save {
            token.map(|token| {
                self.client
                    .post(format!("{}/api/v1/logout", self.origin))
                    .bearer_auth(token)
                    .json(&serde_json::json!({}))
            })
        } else {
            None
        };
        self.client = client;
        self.origin = settings.origin;
        self.proxy = settings.proxy;
        Ok(revoke)
    }
}

#[tauri::command]
pub async fn configure(
    window: WebviewWindow,
    session: Session<'_>,
    origin: String,
    proxy: String,
) -> Result<()> {
    check(&window)?;
    let next = Settings::parse(&origin, &proxy)?;
    let previous = session.lock().await.apply(next, true)?;
    if let Some(request) = previous {
        // No access to the replacement client or session in the retiring request.
        let _ = veriq_telemetry::control_request(
            &veriq_telemetry::TraceContext::new(),
            "desktop.control",
            request,
        )
        .await;
    }
    Ok(())
}

#[tauri::command]
pub async fn directory(window: WebviewWindow, session: Session<'_>) -> Result<()> {
    check(&window)?;
    let profile = session.lock().await.profile.clone();
    verify_profile(&profile)?;
    open::that_detached(profile).map_err(|_| "HOST_UNAVAILABLE")
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn strict_origins_and_proxies_carry_no_paths_credentials_or_fragment() {
        for invalid in [
            "https://@host",
            "http://example.test",
            "https://u:p@server",
            "https://server:0",
            "https://host/?a",
            "https://host/../",
            "https://host\\",
            "https://host#",
            "https://host\n",
            "file:///tmp",
        ] {
            assert!(Settings::parse(invalid, "").is_err(), "{invalid:?}");
        }
        for invalid in [
            "http://user@proxy:80",
            "http://proxy:8080/",
            "http://proxy",
            "socks5://proxy:1080",
            "https://proxy:65536",
            "https://proxy:0",
            "https://proxy:80?x",
        ] {
            assert!(
                Settings::parse("https://server", invalid).is_err(),
                "{invalid:?}"
            );
        }
        let s = Settings::parse("https://SERVER:443/", "http://[::1]:80").unwrap();
        assert_eq!(s.origin, "https://server");
        assert_eq!(s.proxy, "http://[::1]:80");
    }
    #[cfg(unix)]
    fn profile() -> tempfile::TempDir {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempfile::tempdir().unwrap();
        fs::set_permissions(dir.path(), fs::Permissions::from_mode(0o700)).unwrap();
        dir
    }
    #[cfg(unix)]
    #[test]
    fn switched_credentials_stay_at_the_old_destination_and_stale_profiles_fail_closed() {
        let dir = profile();
        let mut host = Host::new(false).unwrap();
        host.binding.device.clear();
        host.profile = dir.path().into();
        host.token = Some("private-fixture".into());
        host.selected = Uuid::new_v4().to_string();
        let before = host.origin.clone();
        let next =
            Settings::parse("https://changed.example", "https://relay.example:3213").unwrap();
        let (abort, mut cancelled) = tokio::sync::oneshot::channel();
        host.login = Some((Uuid::new_v4(), abort));
        let revoke = host
            .apply(next.clone(), true)
            .unwrap()
            .unwrap()
            .build()
            .unwrap();
        assert!(cancelled.try_recv().is_ok());
        assert_eq!(revoke.url().as_str(), format!("{before}/api/v1/logout"));
        assert_eq!(revoke.headers()["authorization"], "Bearer private-fixture");
        assert!(host.token.is_none() && host.selected.is_empty());
        let file = Settings::file(dir.path());
        assert!(
            !fs::read_to_string(&file)
                .unwrap()
                .contains("private-fixture")
        );
        assert_eq!(Settings::read(dir.path()).unwrap(), Some(next.clone()));
        let mut reopened = Host::new(false).unwrap();
        reopened.profile = dir.path().into();
        reopened.token = Some("old".into());
        reopened.load_connection().unwrap();
        assert!(reopened.token.is_none());
        assert_eq!(reopened.origin, next.origin);
        assert_eq!(reopened.proxy, next.proxy);
        fs::remove_file(&file).unwrap();
        let target = dir.path().join("other");
        fs::write(&target, b"unchanged").unwrap();
        std::os::unix::fs::symlink(&target, &file).unwrap();
        assert!(Settings::read(dir.path()).is_err());
        assert!(next.save(dir.path()).is_err());
        assert_eq!(fs::read(&target).unwrap(), b"unchanged");
    }
    #[test]
    fn agent_binding_and_source_allowlist_are_checked_before_session_retirement() {
        let mut host = Host::new(false).unwrap();
        let first = host.origin.clone();
        let other = Settings::parse("http://127.0.0.1:9144", "").unwrap();
        host.token = Some("fixture".into());
        host.binding.device = Uuid::new_v4().to_string();
        assert_eq!(host.apply(other.clone(), true).unwrap_err(), BOUND);
        host.binding.device.clear();
        host.sources = vec![first.clone()];
        assert_eq!(host.apply(other.clone(), true).unwrap_err(), LOCAL);
        host.sources.push(other.origin.clone());
        assert_eq!(
            host.apply(
                Settings::parse(&other.origin, "http://proxy:3128").unwrap(),
                true
            )
            .unwrap_err(),
            LOCAL
        );
        assert_eq!(host.origin, first);
        assert_eq!(host.token.as_deref(), Some("fixture"));
        assert!(host.apply(other, true).unwrap().is_some());
        assert!(host.token.is_none());
    }
}
