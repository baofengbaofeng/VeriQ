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

VeriQ helps teams run smoke and regression tests for web applications. Trace a requirement to a published test case, run it manually or in Chromium, and investigate a failure using the exact versions and evidence from that run.

**Development status** · The project is under active development. The web console and desktop workbench support English and Simplified Chinese.

## Quality dashboard

The same example workspace is shown in both themes. Select an image to see the full dashboard.

| Light theme | Dark theme |
| :---: | :---: |
| [![Light dashboard with a 30-day run trend and breakdowns for automated runs, manual tests, defects and requirements](assets/screenshots/dashboard-en-light.svg)](assets/screenshots/dashboard-en-light.svg) | [![Dark dashboard with the same 30-day trend and quality metrics](assets/screenshots/dashboard-en-dark.svg)](assets/screenshots/dashboard-en-dark.svg) |

In this sample, 132 of 150 current requirement revisions are linked to test cases. That gives **88%** requirement coverage. The **Automated runs** card separately shows that 1,452 of 1,695 runs passed.

## What you can do

| Module | Workflow |
| --- | --- |
| Accounts and workspaces | Invite teammates, assign workspace permissions, revoke sessions and manage business credentials separately from employee sign-in. |
| Requirements | Import Markdown, Excel, Word or XMind. Review the parsed text and link a source location in a specific revision to a published case version. |
| Test design | Define page elements using stable IDs, accessible roles or locators. Combine reusable flows and assertions into cases, then group cases into suites. |
| Data and environments | Bind datasets, temporary tables, setup and cleanup fixtures, roles and credential references to the environment under test. |
| Validation and publishing | Check dependencies and compile drafts with an approved engine. Publish immutable versions after validation succeeds. |
| Plans and devices | Select a plan and an authorized local or cloud device. Follow queued jobs, execution attempts and cleanup. Rerun with the original inputs after an authorization check. |
| Manual testing | Assign a case, record observations and outcomes step by step, and keep the manual result alongside browser evidence for the same case version. |
| Defects and retests | Register a defect from a failed execution, attach evidence, track the fix and link a retest to the original failure. |
| Reports and diagnostics | Inspect assertion differences, screenshots and Playwright traces. Correlate requests with authorized system logs, source excerpts and read-only database evidence. |
| Quality dashboard | Compare run trends, manual outcomes, defect states and coverage of the latest requirement revisions over a selected period. |
| AI assistance | Ask the Test Agent to draft cases or investigate a failure. Review proposed changes before confirmation. Configure model access and budgets, then inspect usage and call history. |
| Desktop and integrations | Record browser actions, inspect local reports and diagnose devices. Use the CLI or MCP for authorized tasks. External schedulers and CI can trigger plans and collect gate outcomes and JUnit results. |
| Notifications and audit | Filter the inbox, open related records and review workspace or system operations. Set a preferred language, theme and display time zone. |

## Architecture and technology

For example, when testing an online store’s checkout, the control service records the published case, dataset and environment versions. A Runtime claims the job under a lease and drives Chromium against the application. The report ties each step to the recorded inputs. An authorized rerun creates a separate run and preserves the original evidence.

| Source | Core technologies | Responsibility |
| --- | --- | --- |
| [`srv/`](srv/pyproject.toml) | Python 3.12 · Django 5.2 · Django REST Framework · Uvicorn | Serve the ASGI API, enforce workspace access and persist state through Django ORM. |
| [`web/`](web/package.json) · [`ui`](packages/ui/) | TypeScript 5.9 · React 18 · Vite 6 · React Router 7 · TanStack Query & Table · Radix UI · Recharts | Build the browser console, resource editors, reports and shared controls. |
| [`desktop/`](desktop/package.json) | Electron 45 · React · assistant-ui · SQLite | Open the Agent conversation after browser OAuth. The host manages recording, device access and local diagnostics through restricted IPC. |
| [`runtime/`](runtime/package.json) · [`compiler`](packages/compiler/) · [`runner-sdk`](packages/runner-sdk/) | Node.js 24 · Playwright 1.65 · Chromium | Compile tests and execute them with a pinned browser toolchain independent of Electron. |
| [`contracts`](packages/contracts/) · [OpenAPI](packages/contracts/openapi/platform.yaml) | JSON Schema · Pydantic · jsonschema · Ajv | Validate requests, resources and execution messages in Python and TypeScript. |
| [`ai`](srv/ai/) · [`agent`](srv/agent/) · [`mcp_api`](srv/mcp_api/) | OpenAI SDK · Anthropic SDK · MCP · SSE | Stream responses, authorize tools and record model usage on the server. |
| [`deploy/`](deploy/) · [`build.sh`](build.sh) | MySQL 8.4 LTS · S3 · Hatchling · systemd | Store platform data and job queues in MySQL. The production target uses shared S3 storage for artifacts. Local evaluation can use a file directory. |

The application uses Tailwind CSS 3. The isolated [component gallery](web/vendor/README.md) also builds examples with Tailwind CSS 4. Existing VeriQ controls take precedence. New TailAdmin controls target the browser and new assistant-ui components target desktop Agent mode.

<a id="quickstart"></a>

## Run the web console locally

Use a POSIX shell at the repository root with Python 3.12, uv, Node.js 24, pnpm 11.25.0 and MySQL 8.4. Prepare an empty **development** database with InnoDB and `utf8mb4`, a user allowed to run migrations and the native client headers needed by `mysqlclient`.

### 1. Install the locked dependencies

```sh
pnpm install --frozen-lockfile
uv sync --project srv --frozen --all-groups
```

### 2. Initialize a new instance

Run this once. At the private prompt, enter a connection URL in the form `mysql://USER:PASSWORD@HOST:3306/DATABASE`. The command applies migrations and writes the configuration and one-time setup secret outside the checkout.

```sh
veriq_dir="${XDG_DATA_HOME:-$HOME/.local/share}/veriq-dev"
install -d -m 0700 "$veriq_dir" "$veriq_dir/artifacts"
VERIQ_ARTIFACT_DIRECTORY="$veriq_dir/artifacts" \
  uv run --project srv --frozen --no-sync veriq_server \
  --config "$veriq_dir/veriq.json" \
  --public-url http://127.0.0.1:5173 --environment development init
```

### 3. Start the API and web console

In the same terminal, start the API on `127.0.0.1:8888`.

```sh
uv run --project srv --frozen --no-sync veriq_server --config "$veriq_dir/veriq.json" serve
```

In a second terminal at the repository root, start Vite.

```sh
pnpm --filter @veriq/web dev
```

Open [first-time setup](http://127.0.0.1:5173/setup) and use the secret in `$veriq_dir/veriq.installation-secret` to create the first administrator. Keep the configuration and keys private. On subsequent starts, set `veriq_dir` again and use [Sign in](http://127.0.0.1:5173/login). You can also explore the [component gallery](http://127.0.0.1:5173/component-preview) without signing in.

Publishing requires a configured compilation worker and an approved engine. Automated runs also require an enrolled Runtime with access to the service and the application under test. Desktop tools can open offline. Keep the Runtime connected during tests.

For a first end-to-end test, follow the [sample workspace walkthrough](https://github.com/baofengbaofeng/VeriQ-Knowledge/blob/master/开发使用与接入指南/示例工作区导入与执行入门指南.md) with the [demo application](fixtures/demo-app/). Importing the example creates the resources and plan. Start the run separately when the device is ready.

## Development checks

```sh
pnpm check
pnpm test
pnpm --filter @veriq/web check
pnpm --filter @veriq/web test:unit
```

The root commands check the workspace and test the contracts, compiler, Runner SDK and Runtime. The two web commands check the console and run its unit tests. Browser tests require a browser matching the pinned Playwright version. [Server tests](srv/tests/), [browser and desktop journeys](tests/e2e/) and native installation checks run separately.

## Guides and licensing

[Browser guides](guides/browser/) · [Desktop guides](guides/desktop/) · [CI client](scripts/veriq_ci.py) · [Contribution guide](AGENTS.md)

The [knowledge base](https://github.com/baofengbaofeng/VeriQ-Knowledge) requires separate access. It covers [local development](https://github.com/baofengbaofeng/VeriQ-Knowledge/blob/master/开发使用与接入指南/本地开发环境与项目验证指南.md), [server deployment](https://github.com/baofengbaofeng/VeriQ-Knowledge/blob/master/部署发布与运维恢复/服务端发行构建与安装手册.md) and [external scheduling and CI](https://github.com/baofengbaofeng/VeriQ-Knowledge/blob/master/对外接口与集成契约/外部调度与持续集成接入规范.md).

VeriQ is licensed under [AGPL-3.0-only](LICENSE). See [third-party notices](THIRD_PARTY_NOTICES.md) for bundled dependencies.
