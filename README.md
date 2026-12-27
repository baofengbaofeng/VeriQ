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

New installations start with SMTP and OAuth unconfigured. Manage both in Runtime configuration. For an [upgrade](https://github.com/baofengbaofeng/VeriQ-Knowledge/blob/dev/部署发布与运维恢复/升级回退/README.md), supply the previous settings and referenced credentials to the maintenance process before migration 0057. Runtime services read both settings exclusively from the database.

### Linux containers

On the Linux x64 build host, set `VERIQ_CENTOS_SERVER=1` when running `distribution/build-linux.sh server "$OUT" "$SIGNING_KEY_FILE"`. This compiles the Server roles against glibc 2.28 in Docker. The signing step runs on the host.

Use the verified, unpacked Linux x64 Server release as the build context. Keep credentials, data and signing files outside it. The runtime images use [CentOS Linux 8.4.2105](https://vault.centos.org/8.4.2105/), which is [out of support](https://www.centos.org/centos-linux-eol/). Review the risk before deployment.

```bash
cd "$VERIQ_ROOT"
docker build --platform linux/amd64 -f deploy/cluster/Dockerfile --target server -t veriq-server:local .
```

Set `VERIQ_SERVER_IMAGE` to the approved repository digest. Provision MySQL separately and run migrations once with the maintenance connection. The runtime user needs `SHOW VIEW` for the authorization view in addition to business data privileges. Keep `server.env` private beside the chosen Compose file. Provide a private writable `VERIQ_DATA` directory for standalone or versioned S3 storage for cluster. Run the four roles only after initialization.

For cluster Compose, export `VERIQ_REPOSITORY_MOUNT` as the absolute host path to a private shared Git volume and `VERIQ_REPOSITORY_VOLUME_ID` as its canonical, lowercase nonzero UUID. Provision the directory on the mounted volume with mode `0700` for UID 65534 and put the same UUID in its `.veriq-volume` file. Verify that all API and Worker nodes see the same contents and exclusive file locks before accepting writes. Never create a replacement marker on an empty mount point.

Treat these builds as isolated candidates. Before deployment, have the maintainer and release owner sign the same image record under the [image approval procedure](https://github.com/baofengbaofeng/VeriQ-Knowledge/blob/dev/部署发布与运维恢复/平台发行/README.md). Set `VERIQ_SERVER_IMAGE` to the approved registry digest and start with `node deploy/centos/images.mjs compose cluster` or `deploy/standalone/start.sh --compose`. A missing or expired approval blocks startup. The managed executor and skill runner check their own approvals before every launch.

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
