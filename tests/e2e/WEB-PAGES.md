# Web 页面与 E2E 覆盖

路由以 `apps/web/src/main.tsx`、`apps/web/src/app/ConsoleApp.tsx` 和各资源的路由定义为准。下表按当前目录列出页面用例和跨页验证，路径相对于 `tests/e2e/browser`。参数化资源详情单独计为页面。设置页签、右推窗、报告详情和 Agent 窗口归属其所在页面或跨页流程。

用例详情还由 `journeys/case-publish.spec.ts` 跨页验证。更换命名数据集时暂停版本详情响应，确认不能提前保存，恢复后核对新版本和断言参数。

| 页面或入口 | 页面与跨页用例 |
| --- | --- |
| `/setup` | `pages/setup.spec.ts` |
| `/login` | `pages/login.spec.ts` |
| `/reset` | `pages/password-reset.spec.ts` |
| `/reset/confirm` | `pages/password-reset-confirmation.spec.ts` |
| `/invitations/accept` | `pages/invitation-acceptance.spec.ts` |
| `/account` | `pages/account.spec.ts` |
| `/workspaces` | `pages/workspace-settings.spec.ts`、`journeys/rust-environment.mjs` |
| `/resources/element-catalogs` | `pages/element-catalogs.spec.ts` |
| `/resources/element-catalogs/:catalogId` | `pages/element-catalog-details.spec.ts`、`journeys/rust-resources.mjs` |
| `/resources/datasets` | `pages/datasets.spec.ts` |
| `/resources/datasets/:datasetId` | `pages/dataset-details.spec.ts` |
| `/resources/fixtures` | `pages/fixtures.spec.ts` |
| `/resources/fixtures/:resourceId` | `pages/fixture-details.spec.ts` |
| `/resources/assertion` | `pages/assertions.spec.ts` |
| `/resources/assertion/:resourceId` | `pages/assertion-details.spec.ts` |
| `/resources/environments` | `pages/environments.spec.ts` |
| `/resources/environments/:resourceId` | `pages/environment-details.spec.ts` |
| `/resources/flows` | `pages/flows.spec.ts` |
| `/resources/flows/:resourceId` | `pages/flow-details.spec.ts` |
| `/resources/cases` | `pages/cases.spec.ts`、`journeys/rust-resources.mjs` |
| `/resources/cases/:resourceId` | `pages/case-details.spec.ts` |
| `/resources/suites` | `pages/suites.spec.ts` |
| `/resources/suites/:resourceId` | `pages/suite-details.spec.ts` |
| `/resources/requirements` | `pages/requirements.spec.ts`、`journeys/rust-requirements.mjs` |
| `/quality/dashboard` | `pages/quality-dashboard.spec.ts` |
| `/quality/manual-tests` | `pages/manual-tests.spec.ts` |
| `/quality/test-defects` | `pages/test-defects.spec.ts` |
| `/execution-plans` | `pages/execution-plans.spec.ts`、`journeys/conversational-agent.spec.ts` |
| `/runtimes` | `pages/execution-devices.spec.ts` |
| `/reports` | `pages/reports.spec.ts` |
| `/reports/audit` | `pages/workspace-audit.spec.ts` |
| `/ai/generation-analysis` | `pages/ai-generation-analysis.spec.ts` |
| `/ai/history` | `pages/ai-history.spec.ts` |
| `/admin/users` | `pages/admin-users.spec.ts` |
| `/admin/audit` | `pages/system-audit.spec.ts` |
| `/notifications` | `pages/notifications.spec.ts` |
| `/integrations/mcp/review` | `pages/mcp-review.spec.ts` |
| `/component-preview` | `pages/component-preview.spec.ts` |
| `/`、未注册路径 | `pages/routing.spec.ts` |

## 迁移与维护

标题回归由 `pages/login.spec.ts` 对照中英文登录标语并验证刷新，
`pages/workspace-settings.spec.ts` 使用两个真实工作区检查多标签页、深链接、切换与退出。
`journeys/page-guides.spec.ts` 覆盖帮助目录与原页面语言相互独立。
组件交互用例另测无工作区和浏览器语言回退。桌面端的 `desktop/renderer-feedback.spec.ts` 在浏览器中验证设置、清理和异步反馈，使用受控的 IPC 响应。原生登录、设备操作和窗口行为需另行验证。

1. 桌面渲染器用例使用 `apps/desktop/playwright.config.ts`，与 Web 的业务和组件测试分开运行。
2. Web 主业务的逐页用例放在 `browser/pages`，跨页操作及兼容边界放在 `browser/journeys`。可控拦截、共享交互和故障注入场景放在 `browser/components`。桌面测试和各自的 Playwright 配置独立运行。
3. 用真实浏览器、Rust 和隔离 MySQL 验证页面操作与持久化。组件配置单独运行，记录模拟数据的边界。
4. 变更页面功能、路由、表单校验或授权呈现时，同一个 PR 更新对应的页面用例和本表。跨页业务变化同步更新流程用例。

页面帮助沿用本表的入口，在 `guides/browser/catalog.json` 注册双语文章。跨页用例 `browser/journeys/page-guides.spec.ts` 核对访客入口、资源列表和详情、语言主题继承，以及独立目录的选中页。

系统审计页覆盖日期回填、清除日期与恢复全部。工作区审计页通过真实事件核对五档周期的表格行、总数及多选结果和来源。用户管理逐页用例覆盖创建普通用户与系统管理员、重开后的默认角色及工作区成员隔离。用户管理和调用历史的逐页用例核对组合筛选实际发出的查询。调用历史验证禁用成员搜索和精确 UUID，以及用途和状态多选。生成页用例核对空 Provider 时顶部文案及页内操作宽度，双语布局用例比较生成、查看结果与预览按钮。

首次页面加载使用 VQ-C020。人工测试页定向验证面包屑下方主内容区的居中位置和首屏渲染。组件预览验证编号、双主题和减少动态效果。

报告页用例覆盖组合筛选、时间边界、独立详情与页签、合并诊断分页、诊断新页跳过摘要读取、Vertical Tab、自动读取全部事件、事件字段独立列、严重程度徽章及等宽耗时胶囊、序号居中、缺值留空、长值单行横向滚动、请求关联列随表滚动、滚动时保留事件表外框、点击查看图标打开无边框请求关联浮窗、请求字段分组与长路径换行、只读 JSON 编辑器铺满且随高度变化、证据右推窗的编号提示、KB 单位、截图和弹窗联动放大、隔离 HTML、JSON/XML 缩进、只读源文件、原始日志和全屏 Trace、按日志源配置展示日志、无名称用例、报告与用例等待及完成时不显示提示、运行证据跨用例分页、按精确用例执行查看右推窗，以及关闭后保持原页签和页码。

人工测试页用例覆盖分派右推窗、步骤菜单布局、拖动排序、步骤记录、完成，以及多执行人和多状态的组合查询、右对齐筛选按钮及步骤字重。消息页用例覆盖通知类型纯文本、查看图标、单条已读与关联内容定位。验证首次静默、延迟投递、4 条和 25 条同批提醒、超时递补、26 条跨页读取时水位变动及重连去重。测试缺陷页用例覆盖已选附件列表、清空、附件登记与下载、三行筛选布局和 Context 标记。
缺陷和报告到 Agent 的新会话、草稿、附件与显式发送由 `browser/journeys/agent-domain-entry.spec.ts` 验证。报告 PNG 覆盖未配置模型时保留草稿、纯文本模型需先移除图片，以及图片模型显式发送和重试。
同一旅程覆盖 Agent 标题栏的模型状态、独立可搜索历史和归档过滤、切换后恢复草稿及附件、更多菜单、报告上下文、两条附件预览、键盘展开与收起，以及最小高度下附件可滚动且发送按钮可见。折叠仅影响展示，仍发送所有保留的文件。

Agent 消息操作的透明样式和右对齐由 `browser/components/interactions.spec.ts`、`browser/components/agent-workspace-forms.spec.ts` 和 `browser/journeys/agent-domain-entry.spec.ts` 覆盖。核对运行状态、提议确认、工作区表单入口及完整报告链接。报告与缺陷上下文展开后，字段值使用常规字重。
`components/interactions.spec.ts` 核对附件上传说明仅通过悬停和键盘聚焦显示，并验证中英文提示、文件选择、双方消息的头像边界和运行状态的「VeriQ 系统」署名。

## 核对认证请求

页面清单列出用例归属。发现用例只能确认入口有效。当前仍有测试直接请求旧认证地址、拦截旧响应，或按旧格式读取返回值。完整业务回归尚待逐项复验。

浏览器向 Rust 服务发出的请求以 [HTTP 契约](../../contracts/openapi/v1/openapi.yaml) 和 [服务端路由](../../crates/server/control/src/routes.rs) 为准。
[界面适配器](../../apps/web/src/transport/control.ts) 在发出请求前转换操作名。直接使用 Playwright 请求、网络拦截或响应监听时，需要匹配转换后的地址。

| 核对位置 | 当前行为 | 检查重点 |
| --- | --- | --- |
| [登录和退出](browser/journeys/00-auth.spec.ts) | `POST /api/v1/login`、`POST /api/v1/logout` | 直接请求、等待响应和暂停请求应命中同一地址 |
| [编辑器准备](browser/support/editor-fixture.ts) | `GET /api/v1/me` | 从响应顶层读取 `accountId`。写请求按当前会话取得 CSRF，避免复用旧会话信息 |
| [共享模拟服务](browser/support/mock-console.ts) | 身份和工作区列表直接返回对象 | 成员关系使用 `workspaceId`，不要额外包一层 `data` |
| [管理员恢复](browser/support/restore-test-admin.ts) | 独立客户端建立新会话 | 同时核对 [单元测试夹具](../../apps/web/tests/unit/support/restore-test-admin.ts)、重定向拒绝和清理逻辑 |

在仓库根目录列出仍需复核的旧路径。每个匹配行可能对应多条用例，也可能只是监听条件。

```sh
git grep -nE '/auth/(session|login|logout)\b' -- tests/e2e/browser apps/web/tests/unit/support
```

## 执行入口

先为 Rust 服务准备独立的测试数据库，在本机启动测试 API，并确认 `/ready` 返回 200。通过 `VERIQ_TEST_API_PORT` 指定端口，默认 8888。服务端 `VERIQ_ORIGIN` 应匹配浏览器地址，默认测试地址为 `http://127.0.0.1:5173`。完整业务配置先验证安装，再执行页面、跨页流程和相应的界面交互。组件交互配置可单独运行。

```sh
pnpm --filter @veriq/web exec playwright test --config playwright.config.ts
pnpm --filter @veriq/web exec playwright test --config playwright.interactions.config.ts
pnpm --filter @veriq/desktop test:renderer
```
