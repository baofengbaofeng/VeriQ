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

要件から承認済みのテスト版、実行計画、Chromium の実行証跡まで追跡できます。共同作業には Web、記録と診断には Tauri、外部連携には CLI を使います。

**開発候補版です。正式リリースは保留中です。** [ビルド検証](.github/workflows/rust-control.yml) · [RustSec](.github/workflows/rust-audit.yml)

![VeriQ](assets/screenshots/dashboard-en-light.svg)

## Quickstart

### 信頼できるソースから Linux x64 サーバーを設置

Bash、Node.js 24、OpenSSL 3、専用の空の MySQL 8.4 データベースを用意します。SERVER_ARCHIVE と TRUSTED_PUBLIC_KEY には絶対パスを指定し、.sig と .sha256 を同じ場所に置きます。下記の変数を秘密管理から渡し、資産鍵は再起動後も保持します。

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

初回は新しいディレクトリを使います。別の端末で状態を確認し、ログインして端末を登録し、公開済みのケースを実行します。Ctrl+C で終了し、再起動時は --init を外します。

```bash
curl -fsS http://127.0.0.1:3000/ready
```

### ソースからビルド

Linux x64 · Rust 1.93.1 · Node.js 24 · pnpm 11.25.0 · [CI](.github/workflows/rust-candidates.yml) · Ed25519 PEM

```bash
distribution/build-linux.sh server "$PWD/packages-out" "$SIGNING_KEY_FILE"
```

| 対象 | 検証範囲 |
|---|---|
| Ubuntu 24.04 x64 · Server / Runtime / CLI / Desktop | Linux 候補版の試験 |
| Windows 11 x64 · macOS 15+ Intel / Apple Silicon | ネイティブ CI のみ。実機は未検証 |
| Linux ARM64 | 拡張予定 |

クラスタの使用や並列数の増加前に運用手順を確認してください。

[Web](guides/browser/catalog.json) · [Desktop](guides/desktop/catalog.json) · [OpenAPI](contracts/openapi/v1/openapi.yaml) · [VeriQ-Knowledge](https://github.com/baofengbaofeng/VeriQ-Knowledge/tree/dev) · [AGPL-3.0-only](LICENSE) · [Licenses](THIRD_PARTY_NOTICES.md)
