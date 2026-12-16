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

从需求追踪到评审通过的用例版本、计划、Chromium 执行和报告证据。团队在 Web 管理台协作，桌面工作台负责录制和本机诊断，自动化接入使用独立 CLI。

**开发候选版，正式发布仍被阻断。** [M6](tests/acceptance/rust/candidate.json) · [RustSec](.github/workflows/rust-audit.yml)

![VeriQ](assets/screenshots/dashboard-zh-light.svg)

## Quickstart

### 从可信源码目录安装 Linux x64 服务

准备 Bash、Node.js 24、OpenSSL 3 和独立的 MySQL 8.4 空库。SERVER_ARCHIVE 与 TRUSTED_PUBLIC_KEY 指向绝对路径，同名 .sig 和 .sha256 放在包旁。通过密钥管理器提供下列环境变量，重启和恢复时保留同一资产密钥。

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

在全新安装目录首次执行。在另一个终端检查就绪状态，登录、登记设备并运行已发布的用例。用 Ctrl+C 停止，再次启动时省略 --init。

```bash
curl -fsS http://127.0.0.1:3000/ready
```

### 从源码构建

Linux x64 · Rust 1.93.1 · Node.js 24 · pnpm 11.25.0 · [CI](.github/workflows/rust-candidates.yml) · Ed25519 PEM

```bash
distribution/build-linux.sh server "$PWD/packages-out" "$SIGNING_KEY_FILE"
```

| 目标平台 | 验证范围与限制 |
|---|---|
| Ubuntu 24.04 x64 · Server / Runtime / CLI / Desktop | Linux 候选测试 |
| Windows 11 x64 · macOS 15+ Intel / Apple Silicon | 仅原生 CI，真机待验 |
| Linux ARM64 | 扩展待验 |

启用集群或将并发上调到 1 以上前请先核对运维手册。

[Web](guides/browser/catalog.json) · [Desktop](guides/desktop/catalog.json) · [OpenAPI](contracts/openapi/v1/openapi.yaml) · [VeriQ-Knowledge](https://github.com/baofengbaofeng/VeriQ-Knowledge/tree/dev) · [AGPL-3.0-only](LICENSE) · [Licenses](THIRD_PARTY_NOTICES.md)
