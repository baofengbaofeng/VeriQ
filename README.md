<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/branding/verifyquality-logo-dark.svg">
    <img src="assets/branding/verifyquality-logo-light.svg" alt="VerifyQuality" width="320">
  </picture>
</p>

<p align="center">
  <strong><a href="README.md">English</a></strong> · <a href="README.zh.md">简体中文</a> · <a href="README.jp.md">日本語</a> · <a href="README.pt.md">Português</a> · <a href="README.es.md">Español</a>
</p>

# VeriQ

Trace a requirement through a reviewed test revision, a plan, a Chromium run and its evidence. Use the Web console for shared work, Tauri for local recording and diagnostics, or the standalone CLI for automation.

**Development candidate. Formal release is blocked.** [Build checks](.github/workflows/rust-control.yml) · [RustSec](.github/workflows/rust-audit.yml)

![VeriQ](assets/screenshots/dashboard-en-light.svg)

## Quickstart

### Linux x64 server from a verified checkout

Use Bash, Node.js 24, OpenSSL 3 and a private, empty MySQL 8.4 database. Supply absolute paths for SERVER_ARCHIVE and TRUSTED_PUBLIC_KEY. Keep the matching .sig and .sha256 beside the archive. Provision the variables below through a secret manager. Keep the asset key stable across restarts.

```bash
umask 077
export VERIQ_ROOT="$PWD/installation/current"
export VERIQ_STORE="$PWD/state/artifacts"
export VERIQ_ORIGIN=http://127.0.0.1:3000 VERIQ_LISTEN=127.0.0.1:3000
: "${VERIQ_DATABASE_URL:?}" "${VERIQ_MAINTENANCE_URL:?}" "${VERIQ_ASSET_KEY:?}"
: "${VERIQ_ADMIN_EMAIL:?}" "${VERIQ_ADMIN_PASSWORD:?}"
mkdir -p "$VERIQ_STORE"
./deploy/standalone/install.sh "$SERVER_ARCHIVE" "$TRUSTED_PUBLIC_KEY" "$PWD/installation"
"$VERIQ_ROOT/deploy/standalone/start.sh" --init
```

Run once in a new directory. In another shell check readiness, sign in, register a device and run a published case. Stop with Ctrl+C. Restart without --init.

```bash
curl -fsS http://127.0.0.1:3000/ready
```

### Build from source

Linux x64 · Rust 1.93.1 · Node.js 24 · pnpm 11.25.0 · [CI](.github/workflows/rust-candidates.yml) · Ed25519 PEM

```bash
distribution/build-linux.sh server "$PWD/packages-out" "$SIGNING_KEY_FILE"
```

| Target | Evidence and limits |
|---|---|
| Ubuntu 24.04 x64 · Server / Runtime / CLI / Desktop | Linux candidate tests |
| Windows 11 x64 · macOS 15+ Intel / Apple Silicon | Native CI only. Device validation pending |
| Linux ARM64 | Extension pending |

Read the operator guide before enabling cluster mode or raising concurrency above one.

[Web](guides/browser/catalog.json) · [Desktop](guides/desktop/catalog.json) · [OpenAPI](contracts/openapi/v1/openapi.yaml) · [VeriQ-Knowledge](https://github.com/baofengbaofeng/VeriQ-Knowledge/tree/dev) · [AGPL-3.0-only](LICENSE) · [Licenses](THIRD_PARTY_NOTICES.md)
