<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/branding/verifyquality-logo-dark.svg">
    <img src="assets/branding/verifyquality-logo-light.svg" alt="VerifyQuality" width="320">
  </picture>
</p>

<p align="center">
  <a href="README.md">English</a> · <a href="README.zh.md">简体中文</a> · <strong><a href="README.jp.md">日本語</a></strong> · <a href="README.pt.md">Português</a> · <a href="README.es.md">Español</a>
</p>

# VeriQ

VeriQ は Web アプリケーションのスモークテストと回帰テストを行うためのプラットフォームです。要件の原文から公開済みのテストケースをたどり、手動テストや Chromium での自動テストを実施できます。失敗した場合は、その実行に使ったバージョンと各ステップの証跡を確認できます。

**開発状況** · 現在開発中です。Web コンソールとデスクトップアプリの表示言語は英語と簡体字中国語です。

## 品質ダッシュボード

同じサンプルワークスペースを英語の画面で表示しています。画像を選択すると拡大できます。

| ライトテーマ | ダークテーマ |
| :---: | :---: |
| [![ライトテーマの品質ダッシュボード。過去 30 日間の実行推移と自動テスト、手動テスト、不具合、要件の内訳](assets/screenshots/dashboard-en-light.svg)](assets/screenshots/dashboard-en-light.svg) | [![ダークテーマで表示した同じ期間の実行推移と品質指標](assets/screenshots/dashboard-en-dark.svg)](assets/screenshots/dashboard-en-dark.svg) |

この例では、要件文書 150 件のうち 132 件で最新版にテストケースが紐づいています。**88%** はこの紐づけの割合です。「Automated runs」には、自動テスト 1,695 回のうち 1,452 回が合格したことが表示されています。

## 主な機能

| モジュール | できること |
| --- | --- |
| アカウントとワークスペース | メンバーの招待、ワークスペースごとの権限設定、セッションの失効を行います。従業員のログイン情報とテスト対象の業務アカウントの認証情報は別々に管理します。 |
| 要件管理 | Markdown、Excel、Word、XMind を取り込み、解析結果を確認します。指定した版の原文の該当箇所から、公開済みテストケースの特定の版にリンクできます。 |
| テスト設計 | 安定した ID、アクセシビリティロール、ロケーターで画面要素を定義します。再利用可能な操作フローとアサーションを組み合わせてケースを作り、スイートにまとめます。 |
| データと環境 | データセット、一時テーブル、事前準備と後処理のフィクスチャを用意し、対象環境の業務ロールと認証情報の参照先を設定します。 |
| 検証と公開 | 依存関係を確認し、承認済みのエンジンで下書きをコンパイルします。検証に合格した版は変更できない状態で公開されます。 |
| 実行計画とデバイス | 計画と利用権限のあるローカルまたはクラウドのデバイスを選び、待ち行列、各試行、後処理を追跡します。権限の再確認後に元の入力で再実行できます。 |
| 手動テスト | 担当者を割り当て、各ステップで確認した内容と結果を記録します。同じケースの同じ版について、手動の結果とブラウザーの証跡を個別に確認できます。 |
| 不具合と再テスト | 失敗した実行から不具合を登録し、証跡を添付して修正を追跡します。再テストの結果を元の失敗に紐づけます。 |
| レポートと診断 | 期待値と実測値の差、スクリーンショット、Playwright のトレースを確認します。リクエストを手がかりに、閲覧権限のあるログ、ソースコードの抜粋、読み取り専用のデータベース照会結果を調べます。 |
| 品質ダッシュボード | 期間を選択して、実行の推移、手動テストの結果、不具合の状況、最新の要件とケースの紐づけ率を確認できます。 |
| AI 支援 | テスト Agent にケースの下書きや失敗の分析を依頼し、変更案を確認してから承認します。モデルの権限と予算を設定し、使用量や呼び出し履歴を確認できます。 |
| デスクトップツールと外部連携 | ブラウザー操作の記録、ローカルレポートの閲覧、デバイスの診断ができます。CLI と MCP は付与された権限で動作します。外部スケジューラーや CI から計画を起動し、品質ゲートの判定と JUnit 形式の結果を取得できます。 |
| 通知と監査 | 受信箱の絞り込み、関連レコードの参照、ワークスペースとシステムの操作監査ができます。表示言語、テーマ、タイムゾーンは個人ごとに設定できます。 |

## アーキテクチャと技術構成

通販サイトの購入手続きを回帰テストする場合、制御サービスは公開済みのケース、データセット、環境の版を固定します。Runtime は有効期限付きのリースでジョブを取得し、Chromium からサイトを操作します。各ステップの入力と証跡はレポートで追跡できます。権限を確認したうえで再実行すると、元の証跡を残したまま新しい実行記録が作成されます。

| ソース | 主要技術 | 役割 |
| --- | --- | --- |
| [`srv/`](srv/pyproject.toml) | Python 3.12 · Django 5.2 · Django REST Framework · Uvicorn | ASGI API を提供し、ワークスペースの権限を検証して Django ORM でデータを永続化します。 |
| [`web/`](web/package.json) · [`ui`](packages/ui/) | TypeScript 5.9 · React 18 · Vite 6 · React Router 7 · TanStack Query & Table · Radix UI · Recharts | Web コンソール、リソースエディター、レポート、共通 UI を構成します。 |
| [`desktop/`](desktop/package.json) | Electron 45 · React · assistant-ui · SQLite | ブラウザーでの OAuth 認証後に Agent の会話画面を開きます。ブラウザー操作の記録、デバイスへのアクセス、ローカル診断は制限付き IPC を介してホストが管理します。 |
| [`runtime/`](runtime/package.json) · [`compiler`](packages/compiler/) · [`runner-sdk`](packages/runner-sdk/) | Node.js 24 · Playwright 1.65 · Chromium | Electron から独立したバージョン固定のツールチェーンでテストをコンパイルして実行します。 |
| [`contracts`](packages/contracts/) · [OpenAPI](packages/contracts/openapi/platform.yaml) | JSON Schema · Pydantic · jsonschema · Ajv | Python と TypeScript でリクエスト、リソース定義、実行メッセージを検証します。 |
| [`ai`](srv/ai/) · [`agent`](srv/agent/) · [`mcp_api`](srv/mcp_api/) | OpenAI SDK · Anthropic SDK · MCP · SSE | サーバー側で応答のストリーミング、ツールの権限確認、モデルの使用量の記録を行います。 |
| [`deploy/`](deploy/) · [`build.sh`](build.sh) | MySQL 8.4 LTS · S3 · Hatchling · systemd | 業務データとジョブキューを MySQL に保存します。本番構成では成果物を共有 S3 に保存し、ローカル評価ではファイルディレクトリを利用できます。 |

アプリ本体は Tailwind CSS 3 を使用し、独立した[コンポーネントプレビュー](web/vendor/README.md)のサンプルには Tailwind CSS 4 も使用します。既存の VeriQ コンポーネントを優先し、新規の TailAdmin 部品はブラウザー、assistant-ui 部品はデスクトップの Agent モードで使用します。

<a id="quickstart"></a>

## Web コンソールをローカルで起動する

リポジトリのルートで POSIX シェルを使用します。Python 3.12、uv、Node.js 24、pnpm 11.25.0、MySQL 8.4 を用意してください。InnoDB と `utf8mb4` を使用する空の**開発用データベース**、マイグレーション権限のあるユーザー、`mysqlclient` のビルドに必要なクライアントのヘッダーファイルも必要です。

### 1. ロックファイルに従って依存関係をインストールする

```sh
pnpm install --frozen-lockfile
uv sync --project srv --frozen --all-groups
```

### 2. 初回のセットアップを行う

新規環境で一度だけ実行します。入力内容が表示されないプロンプトに `mysql://USER:PASSWORD@HOST:3306/DATABASE` 形式の接続先を入力してください。マイグレーションが実行され、設定と初期設定用の使い捨てキーがリポジトリの外に保存されます。

```sh
veriq_dir="${XDG_DATA_HOME:-$HOME/.local/share}/veriq-dev"
install -d -m 0700 "$veriq_dir" "$veriq_dir/artifacts"
VERIQ_ARTIFACT_DIRECTORY="$veriq_dir/artifacts" \
  uv run --project srv --frozen --no-sync veriq_server \
  --config "$veriq_dir/veriq.json" \
  --public-url http://127.0.0.1:5173 --environment development init
```

### 3. API と Web コンソールを起動する

同じターミナルで API を起動します。既定のアドレスは `127.0.0.1:8888` です。

```sh
uv run --project srv --frozen --no-sync veriq_server --config "$veriq_dir/veriq.json" serve
```

別のターミナルを開き、リポジトリのルートで Vite を起動します。

```sh
pnpm --filter @veriq/web dev
```

[初期設定](http://127.0.0.1:5173/setup)を開き、`$veriq_dir/veriq.installation-secret` にあるキーで最初の管理者を作成します。設定ファイルと鍵は非公開で管理してください。次回からは `veriq_dir` を再設定し、両方のサービスを起動して[ログイン](http://127.0.0.1:5173/login)します。[コンポーネントプレビュー](http://127.0.0.1:5173/component-preview)はログインせずに閲覧できます。

リソースの公開には設定済みのコンパイルワーカーと承認済みのエンジンが必要です。自動テストには、制御サービスとテスト対象の両方に接続できる登録済みの Runtime も必要です。オフラインでもデスクトップツールを開けますが、テスト実行中は接続を維持してください。

一連の流れを試すには、[サンプルワークスペースの手順](https://github.com/baofengbaofeng/VeriQ-Knowledge/blob/master/开发使用与接入指南/示例工作区导入与执行入门指南.md)に従って[デモアプリ](fixtures/demo-app/)を起動します。サンプルの取り込みでリソースと計画が作成されます。デバイスの準備ができたら、別途テストを開始してください。

## 開発時のチェック

```sh
pnpm check
pnpm test
pnpm --filter @veriq/web check
pnpm --filter @veriq/web test:unit
```

ワークスペースの検査、契約、コンパイラー、Runner SDK、Runtime のテスト、Web の検査と単体テストを実行します。ブラウザーテストには、固定された Playwright のバージョンに対応するブラウザーが必要です。[サーバーのテスト](srv/tests/)、[ブラウザーとデスクトップの E2E テスト](tests/e2e/)、ネイティブ環境でのインストール検証は別途実施します。

## ガイドとライセンス

[ブラウザー版ガイド](guides/browser/) · [デスクトップ版ガイド](guides/desktop/) · [CI クライアント](scripts/veriq_ci.py) · [開発への参加](AGENTS.md)

[ナレッジベース](https://github.com/baofengbaofeng/VeriQ-Knowledge)の閲覧には別途権限が必要です。[ローカル開発](https://github.com/baofengbaofeng/VeriQ-Knowledge/blob/master/开发使用与接入指南/本地开发环境与项目验证指南.md)、[サーバーのデプロイ](https://github.com/baofengbaofeng/VeriQ-Knowledge/blob/master/部署发布与运维恢复/服务端发行构建与安装手册.md)、[外部スケジューラーと CI の連携](https://github.com/baofengbaofeng/VeriQ-Knowledge/blob/master/对外接口与集成契约/外部调度与持续集成接入规范.md)について説明しています。

VeriQ のライセンスは [AGPL-3.0-only](LICENSE) です。同梱する依存関係については[サードパーティーに関する通知](THIRD_PARTY_NOTICES.md)をご覧ください。
