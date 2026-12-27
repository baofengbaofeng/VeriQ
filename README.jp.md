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

新規インストールでは SMTP と OAuth は未設定です。管理画面の実行時設定で指定します。[アップグレード](https://github.com/baofengbaofeng/VeriQ-Knowledge/blob/dev/部署发布与运维恢复/升级回退/README.md)では、移行 0057 の実行前に従来の設定と参照先の認証情報を保守プロセスに渡してください。移行後、各サービスは両方の設定をデータベースからのみ取得します。

### Linux コンテナ

Linux x64 のビルドホストで `VERIQ_CENTOS_SERVER=1 distribution/build-linux.sh server "$OUT" "$SIGNING_KEY_FILE"` を実行します。Docker 内で glibc 2.28 向けにサーバーをビルドし、ホスト側で署名します。

署名を検証して展開した Linux x64 Server のディレクトリを使用します。認証情報、運用データ、署名用ファイルはその外に保管します。[CentOS Linux 8.4.2105](https://vault.centos.org/8.4.2105/) は[サポートが終了](https://www.centos.org/centos-linux-eol/)しています。導入前にリスクを評価してください。

```bash
cd "$VERIQ_ROOT"
docker build --platform linux/amd64 -f deploy/cluster/Dockerfile --target server -t veriq-server:local .
```

MySQL を別途用意し、保守用アカウントで移行を一度実行します。実行用アカウントには業務データへの権限に加え、認可ビューの検証用に `SHOW VIEW` が必要です。選択した Compose ファイルの隣に `server.env` を置き、閲覧者を制限します。単一ホストでは書き込み可能な非公開の `VERIQ_DATA` ディレクトリを、クラスターではバージョニングを有効にした S3 を用意します。初期化後に 4 つのサービスを起動します。

クラスターでは、非公開の共有 Git ボリュームのホスト上の絶対パスを `VERIQ_REPOSITORY_MOUNT` に、標準形式の小文字でゼロ以外の UUID を `VERIQ_REPOSITORY_VOLUME_ID` に設定してエクスポートします。マウントを確認し、ディレクトリの所有者を UID 65534、モードを `0700` に設定し、同じ UUID を `.veriq-volume` に保存します。書き込みの許可前に、全 API と Worker が同じ内容を参照し、排他ロックを共有することを確認します。未マウントの空ディレクトリに識別ファイルを再作成しないでください。

ビルドした候補は隔離してください。導入前に、保守担当者とリリース責任者が[イメージ承認手順](https://github.com/baofengbaofeng/VeriQ-Knowledge/blob/dev/部署发布与运维恢复/平台发行/README.md)に従い、同じ記録に署名します。承認済みのレジストリダイジェストを `VERIQ_SERVER_IMAGE` に指定し、`node deploy/centos/images.mjs compose cluster` または `deploy/standalone/start.sh --compose` で起動します。承認がない場合や期限切れの場合は起動できません。マネージド実行環境とスキル実行環境も起動ごとに各自の承認を確認します。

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
