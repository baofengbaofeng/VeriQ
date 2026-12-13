<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/branding/verifyquality-logo-dark.svg">
    <img src="assets/branding/verifyquality-logo-light.svg" alt="VerifyQuality" width="320">
  </picture>
</p>

<p align="center">
  <a href="README.md">English</a> · <strong><a href="README.zh.md">简体中文</a></strong> · <a href="README.jp.md">日本語</a> · <a href="README.pt.md">Português</a> · <a href="README.es.md">Español</a>
</p>

# VeriQ

VeriQ 是面向 Web 应用的冒烟与回归测试平台。团队可以从需求原文追溯到已发布的用例，安排人工测试或在 Chromium 中执行自动化测试。出现失败时，可以查看当次执行使用的确切版本和每一步的证据。

**项目状态** · 项目仍在开发中。浏览器管理台和桌面工作台支持简体中文与英文。

## 质量看板

下面两张截图来自同一个示例工作区。点击图片可查看大图。

| 浅色主题 | 深色主题 |
| :---: | :---: |
| [![浅色质量看板，展示近 30 天的执行趋势、自动化执行、人工测试、缺陷和需求覆盖](assets/screenshots/dashboard-zh-light.svg)](assets/screenshots/dashboard-zh-light.svg) | [![深色质量看板，展示相同时间段的执行趋势与质量指标](assets/screenshots/dashboard-zh-dark.svg)](assets/screenshots/dashboard-zh-dark.svg) |

示例中，150 份需求文档的最新修订里有 132 份关联了用例。**88%** 表示需求关联覆盖率。“自动化运行”卡片则显示 1,695 次运行中有 1,452 次通过。

## 功能模块

| 模块 | 可以完成的工作 |
| --- | --- |
| 账号与工作区 | 邀请成员、分配工作区权限和撤销会话。员工登录身份与被测系统的业务凭据分开管理。 |
| 需求管理 | 导入 Markdown、Excel、Word 或 XMind，核对解析结果，将指定修订中的原文位置关联到已发布的用例版本。 |
| 测试设计 | 通过稳定标识、无障碍角色或定位器定义页面元素。将可复用的流程和断言组合成用例，再把用例编排为套件。 |
| 数据与环境 | 为测试准备数据集、临时表、初始化和清理夹具，配置被测环境的业务角色与凭据引用。 |
| 校验与发布 | 检查资源依赖，用获准的引擎编译草稿。校验通过后发布不可变版本。 |
| 执行计划与设备 | 选择执行计划和获准使用的本机或云端设备，跟踪排队、执行尝试和清理进度。再次鉴权后可沿用原始输入重跑。 |
| 人工测试 | 分派用例，逐步记录实际观察和结果。在同一用例版本下分别查看人工结果与浏览器执行证据。 |
| 缺陷与复测 | 从失败记录登记缺陷，上传附件、跟踪修复进度，将复测结果关联到原始失败。 |
| 报告与诊断 | 查看断言差异、截图和 Playwright 追踪记录。结合请求标识，核对权限范围内的系统日志、源码片段及只读数据库证据。 |
| 质量看板 | 按时间范围对比自动化执行趋势、人工测试结果、缺陷状态和最新需求修订的用例覆盖率。 |
| AI 助手 | 让测试 Agent 起草用例或分析失败原因，核对变更提议后再确认。工作区可以配置模型权限和预算，查看用量和调用历史。 |
| 桌面工具与集成 | 录制浏览器操作、查看本机报告并诊断设备。通过 CLI 或 MCP 执行授权操作。外部调度器和 CI 可触发计划，获取质量门禁结论与 JUnit 结果。 |
| 通知与审计 | 筛选收件箱、打开相关记录，查阅工作区或系统操作审计。个人可设置语言、主题和显示时区。 |

## 架构与技术栈

以商城结算回归为例，控制服务先固定已发布的用例、数据集和环境版本。Runtime 领取带租约的任务，驱动 Chromium 访问商城。报告保留每一步的输入与证据。经授权重跑时，系统创建独立的执行记录，原始证据仍可查阅。

| 源码 | 主要技术 | 职责 |
| --- | --- | --- |
| [`srv/`](srv/pyproject.toml) | Python 3.12 · Django 5.2 · Django REST Framework · Uvicorn | 提供 ASGI 接口，校验工作区权限，通过 Django ORM 读写业务数据。 |
| [`web/`](web/package.json) · [`ui`](packages/ui/) | TypeScript 5.9 · React 18 · Vite 6 · React Router 7 · TanStack Query & Table · Radix UI · Recharts | 构建浏览器管理台、资源编辑器、报告和共享控件。 |
| [`desktop/`](desktop/package.json) | Electron 45 · React · assistant-ui · SQLite | 通过浏览器完成 OAuth 登录后进入 Agent 对话。宿主通过受限 IPC 管理录制、设备访问和本机诊断。 |
| [`runtime/`](runtime/package.json) · [`compiler`](packages/compiler/) · [`runner-sdk`](packages/runner-sdk/) | Node.js 24 · Playwright 1.65 · Chromium | 编译并执行测试。执行引擎使用独立于 Electron 的固定版本浏览器工具链。 |
| [`contracts`](packages/contracts/) · [OpenAPI](packages/contracts/openapi/platform.yaml) | JSON Schema · Pydantic · jsonschema · Ajv | 在 Python 和 TypeScript 两端校验请求、资源定义与执行消息。 |
| [`ai`](srv/ai/) · [`agent`](srv/agent/) · [`mcp_api`](srv/mcp_api/) | OpenAI SDK · Anthropic SDK · MCP · SSE | 由服务端推送流式回复、校验工具调用权限并记录模型用量。 |
| [`deploy/`](deploy/) · [`build.sh`](build.sh) | MySQL 8.4 LTS · S3 · Hatchling · systemd | MySQL 保存业务数据和任务队列。生产部署目标使用共享 S3 存储制品，单机评估可使用本地文件目录。 |

主应用使用 Tailwind CSS 3，独立的[组件预览](web/vendor/README.md)还使用 Tailwind CSS 4 构建示例。优先复用 VeriQ 本地组件。新增 TailAdmin 控件限浏览器端，新增 assistant-ui 组件限桌面端 Agent 模式。

<a id="quickstart"></a>

## 本地启动浏览器管理台

在仓库根目录使用 POSIX Shell。准备 Python 3.12、uv、Node.js 24、pnpm 11.25.0 和 MySQL 8.4。新建独立的**开发数据库**，使用 InnoDB 和 `utf8mb4`，为开发账号授予迁移权限，并安装编译 `mysqlclient` 所需的原生客户端头文件。

### 1. 安装锁定版本的依赖

```sh
pnpm install --frozen-lockfile
uv sync --project srv --frozen --all-groups
```

### 2. 首次初始化

仅新实例需要执行此步骤。在隐藏输入的提示中填写 `mysql://USER:PASSWORD@HOST:3306/DATABASE` 格式的连接地址。命令会执行数据库迁移，并将配置和一次性安装密钥写入仓库外的私有目录。

```sh
veriq_dir="${XDG_DATA_HOME:-$HOME/.local/share}/veriq-dev"
install -d -m 0700 "$veriq_dir" "$veriq_dir/artifacts"
VERIQ_ARTIFACT_DIRECTORY="$veriq_dir/artifacts" \
  uv run --project srv --frozen --no-sync veriq_server \
  --config "$veriq_dir/veriq.json" \
  --public-url http://127.0.0.1:5173 --environment development init
```

### 3. 启动接口服务和管理台

在同一终端中启动接口服务，默认监听 `127.0.0.1:8888`。

```sh
uv run --project srv --frozen --no-sync veriq_server --config "$veriq_dir/veriq.json" serve
```

另开一个终端，在仓库根目录启动 Vite。

```sh
pnpm --filter @veriq/web dev
```

打开[首次设置](http://127.0.0.1:5173/setup)，使用 `$veriq_dir/veriq.installation-secret` 中的一次性密钥创建首个管理员。请妥善保管配置和密钥。以后启动时，重新设置 `veriq_dir`，启动两项服务后直接[登录](http://127.0.0.1:5173/login)。无需登录即可查看[组件预览](http://127.0.0.1:5173/component-preview)。

发布资源需要配置编译 Worker 和获准使用的引擎。自动化执行还需要已注册的 Runtime，并确保它能访问控制服务与被测应用。离线时可打开桌面工具，联网测试需要保持连接。

首次体验完整流程时，可按照[示例工作区指南](https://github.com/baofengbaofeng/VeriQ-Knowledge/blob/master/开发使用与接入指南/示例工作区导入与执行入门指南.md)启动[示例应用](fixtures/demo-app/)。导入示例会创建资源和计划，设备就绪后再单独触发执行。

## 开发验证

```sh
pnpm check
pnpm test
pnpm --filter @veriq/web check
pnpm --filter @veriq/web test:unit
```

上述命令覆盖工作区检查、契约、编译器、Runner SDK 和 Runtime 测试，以及浏览器端检查和单元测试。运行浏览器测试前，需安装与锁定的 Playwright 版本匹配的浏览器。[服务端测试](srv/tests/)、[浏览器与桌面端到端测试](tests/e2e/)和原生安装验证需单独运行。

## 指南与许可

[浏览器指南](guides/browser/) · [桌面指南](guides/desktop/) · [CI 客户端](scripts/veriq_ci.py) · [协作规范](AGENTS.md)

[项目知识库](https://github.com/baofengbaofeng/VeriQ-Knowledge)需要单独的访问权限，提供[本地开发](https://github.com/baofengbaofeng/VeriQ-Knowledge/blob/master/开发使用与接入指南/本地开发环境与项目验证指南.md)、[服务端部署](https://github.com/baofengbaofeng/VeriQ-Knowledge/blob/master/部署发布与运维恢复/服务端发行构建与安装手册.md)与[外部调度和持续集成](https://github.com/baofengbaofeng/VeriQ-Knowledge/blob/master/对外接口与集成契约/外部调度与持续集成接入规范.md)说明。

VeriQ 使用 [AGPL-3.0-only](LICENSE) 许可证。随项目分发的依赖参见[第三方声明](THIRD_PARTY_NOTICES.md)。
