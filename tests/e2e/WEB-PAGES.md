# Web 页面与 E2E 覆盖

路由以 `apps/web/src/main.tsx`、`apps/web/src/app/ConsoleApp.tsx` 和各资源的路由定义为准。下表按当前目录列出页面用例和跨页验证，路径相对于 `tests/e2e/browser`。参数化资源详情单独计为页面。设置页签、右推窗、报告详情和 Agent 窗口归属其所在页面或跨页流程。

需求文档页的用例关联覆盖 Markdown 原文行号、Excel 单元格和多附件编号。上传文件名包含另一个文件名与 `#` 的附件时，`journeys/rust-requirements.mjs` 对照导入响应、刷新后详情和关联预览中的行号与原文。`pages/requirements.spec.ts` 核对提交的行号及关联列表回显。

执行计划和 Agent 的测试设备按启动 Playwright 的系统和架构登记。在非 Linux x64 主机上，先从 `crates/contracts/worker/src/engine.rs` 核对对应引擎标识，将相同的 `VERIQ_EDITOR_ENGINE` 传给隔离后端各角色和测试进程。引擎不匹配时设备无法入选计划。

执行计划的并发修改用例复用创建请求的可写字段并提交当前修订号，验证旧修订保存失败后草稿仍在。报告页核对步骤来源和从激活到关闭的耗时。AI 页与 `components/management-consistency.spec.ts` 共用按钮尺寸检查，覆盖无可用模型及审核上下文后的状态。

用例详情还由 `journeys/case-publish.spec.ts` 跨页验证。更换命名数据集时暂停版本详情响应，确认不能提前保存，恢复后核对新版本和断言参数。

工作区附件管理由 `journeys/rust-workspaces.mjs` 上传两个版本，核对版本历史、取消清理、确认清理和刷新后的列表。

数据集详情的行编辑和删除由 `components/resource-operation-feedback.spec.ts` 核对筛选后的行标识与保存结果。`journeys/rust-resources.mjs` 使用真实服务取消并确认删除行和字段，保存后刷新，核对剩余字段、行标识和对应的值。签名认证由 `components/interactions.spec.ts` 在中英文下检查摘要入口、右推窗的 12 个选项、方向键切换、输入保留、无效输入、拼接项增删和排序、嵌套转换、底部预览、取消、Esc、应用后的焦点和回填结果。HTTP 数据集由 `journeys/case-publish.spec.ts` 在隔离服务上保存嵌套签名、刷新回读，再切换至 Bearer 预览、校验并发布。请求表格的组件用例核对共用查询、分组搜索和限流后的重试。真实服务用例在刷新前后读取同一查询，确认旧查询已释放。工作区设置的键盘路径包含成员、附件库和认证与凭证三个相邻页签。

桌面端内置的 Web 指南也由 `../desktop/renderer-startup.spec.ts` 检查打包内容、目录跳转、语言切换和窄窗排版。桌面工作台的面板切换、录制步骤编辑、草稿恢复和并发设置由 `../desktop/renderer-feedback.spec.ts` 通过受控主机响应验证。该用例还检查六个面板的分组、步骤标题和按钮对齐、键盘展开及复选框位置。展开已保存的步骤后，在对应阶段新增和移除断言、监听器和提取项，并检查查询和请求体匹配字段。

流程和用例详情的步骤抽屉由 `components/authoring-fields.spec.ts` 切换动作类型、打开监听器及断言等编辑器，逐个检查展开后的输入分组，并增删网络监听器的查询和请求体匹配属性。`polish/geometry.audit.ts` 覆盖折叠内容展开后的边框和控件圆角检查。

需求列表由 `components/admin-layout.spec.ts` 验证切换工作区后的键盘横向滚动。缺陷登记由 `components/quality-evidence.spec.ts` 检查附件预览关闭后，新的焦点不会被延迟恢复操作覆盖。

| 页面或入口 | 页面与跨页用例 |
| --- | --- |
| `/errors/404`、`/errors/500`、`/errors/503`、`/errors/maintenance`、`/errors/coming-soon` | `pages/status.spec.ts` 检查明暗主题下的字号与按钮样式。 |
| `/setup` | `pages/setup.spec.ts`、`journeys/00-auth.spec.ts` |
| `/login` | `pages/login.spec.ts` |
| `/reset` | `pages/password-reset.spec.ts` |
| `/reset/confirm` | `pages/password-reset-confirmation.spec.ts` |
| `/invitations/accept` | `pages/invitation-acceptance.spec.ts` |
| `/account` | `pages/account.spec.ts`、`journeys/skill-workspace.spec.ts`、`journeys/test-agent-workflow.spec.ts` |
| `/workspaces` | `pages/workspace-settings.spec.ts`、`journeys/rust-environment.mjs`、`journeys/skill-workspace.spec.ts`、`journeys/workspaces.spec.ts`、`journeys/rust-workspaces.mjs`、`journeys/rust-providers.mjs`、`journeys/rust-assistant.mjs` |
| `/resources/element-catalogs` | `pages/element-catalogs.spec.ts` |
| `/resources/element-catalogs/:catalogId` | `pages/element-catalog-details.spec.ts`、`journeys/rust-resources.mjs` |
| `/resources/datasets` | `pages/datasets.spec.ts`、`journeys/rust-copies.mjs` |
| `/resources/datasets/:datasetId` | `pages/dataset-details.spec.ts`、`journeys/case-publish.spec.ts`（HTTP 可选页数、环境直连与签名编辑）、`journeys/rust-http-preview.mjs`、`journeys/rust-tables.mjs`、`journeys/rust-resources.mjs` |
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
| `/resources/requirements` | `pages/requirements.spec.ts`、`journeys/rust-requirements.mjs`、`journeys/agent-domain-entry.spec.ts` |
| `/quality/dashboard` | `pages/quality-dashboard.spec.ts` |
| `/quality/manual-tests` | `pages/manual-tests.spec.ts`、`journeys/rust-manual.mjs` |
| `/quality/test-defects` | `pages/test-defects.spec.ts`、`journeys/rust-defects.mjs` |
| `/execution-plans` | `pages/execution-plans.spec.ts`、`journeys/conversational-agent.spec.ts`、`journeys/execution-plans.spec.ts`、`journeys/agent-ci-form.spec.ts`、`journeys/rust-plans.mjs` |
| `/runtimes` | `pages/execution-devices.spec.ts`、`journeys/bundles.spec.ts` |
| `/reports` | `pages/reports.spec.ts`、`journeys/reports.spec.ts`（跨页工作区链接、拒绝后的空选中状态与禁止回退请求）、`journeys/trace-viewer.spec.ts`、`journeys/rust-reports.mjs`、`journeys/rust-database-evidence.mjs`、`journeys/rust-live-dataset.mjs` |
| `/reports/audit` | `pages/workspace-audit.spec.ts` |
| `/ai/generation-analysis` | `pages/ai-generation-analysis.spec.ts`、`journeys/rust-generation.mjs` |
| `/ai/history` | `pages/ai-history.spec.ts` |
| `/admin/config` | `pages/runtime-configuration.spec.ts` 验证员工 OAuth 与共用 SMTP 两项、配置名称与键分列、移除项拒绝读写、表单校验、脱敏回显、连接测试、草稿、独立审批、发布、实例同步、重放和版本冲突。 |
| `/admin/users` | `pages/admin-users.spec.ts`、`pages/table-sorting.spec.ts`、`components/management-consistency.spec.ts`（状态和权限开关） |
| `/admin/audit` | `pages/system-audit.spec.ts` |
| `/notifications` | `pages/notifications.spec.ts` |
| `/integrations/mcp/review` | `pages/mcp-review.spec.ts`、`journeys/rust-mcp.mjs` |
| `/component-preview` | `pages/component-preview.spec.ts`（含 VQ-C035、130、140、162 的开关尺寸与交互） |
| `/`、未注册路径 | `pages/routing.spec.ts` |

## 页面行为与维护

标题回归由 `pages/login.spec.ts` 对照中英文登录标语并验证刷新，
`pages/workspace-settings.spec.ts` 使用两个真实工作区检查多标签页、深链接、切换与退出。证据来源页还验证测试数据敏感性的警告色外框、保存成功弹窗、默认关闭、勾选即保存、取消保护前确认、放弃和失败后保留状态、保存后刷新、无效请求与过期版本拒绝。
`journeys/page-guides.spec.ts` 覆盖帮助目录与原页面语言相互独立。
组件交互用例另测无工作区和浏览器语言回退。桌面端的 `desktop/renderer-feedback.spec.ts` 在浏览器中验证设置、清理和异步反馈，使用受控的 IPC 响应。原生登录、设备操作和窗口行为需另行验证。

1. 桌面渲染器用例使用 `apps/desktop/playwright.config.ts`，与 Web 的业务和组件测试分开运行。
2. Web 主业务的逐页用例放在 `browser/pages`，跨页操作及兼容边界放在 `browser/journeys`。可控拦截、共享交互和故障注入场景放在 `browser/components`。桌面测试和各自的 Playwright 配置独立运行。
3. 用真实浏览器、Rust 和隔离 MySQL 验证页面操作与持久化。组件配置单独运行，记录模拟数据的边界。
4. 变更页面功能、路由、表单校验或授权呈现时，同一个 PR 更新对应的页面用例和本表。跨页业务变化同步更新流程用例。

组件预览的弹窗样例核对单行尺寸、等待到结果的布局、四行文本和超长正文滚动，按钮保持可见。凭证和 HTTP 会话适配器的五行常规详情应同时可见，超长身份列表允许在正文滚动，关闭按钮保持可见。个人会话与两张认证版本表的「查看全部」由 `pages/account.spec.ts` 和 `components/account-tables.spec.ts` 验证。需求详情的关联用例及报告系统日志核对筛选后的跨页导出和授权范围。

`pages/component-preview.spec.ts` 在浏览器后退、前进并重新打开右推窗后，继续触发「清除草稿」。按 Escape 只退出确认框，保留多行备注，焦点回到清除按钮。按 Enter 再次打开并确认后，按钮禁用，焦点回到备注框。

资源编辑复验要切换读写类型、请求动作和断言预期值方式，检查动态必填状态与展开字段的说明。输入和输出 Schema 都要切到 JSON 类型，检查正常、校验失败与撤销后的说明。HTTP 数据集同时检查字段必需和允许空值的帮助。在 `components/interactions.spec.ts` 中切换认证方式、分页方式和请求体格式，检查表单、参数弹窗和搜索框的可见外框高 36px、圆角 8px。精修测试同时运行 HTTP 数据集交互用例，核对实际菜单选项、连接、环境、凭证引用和凭证版本的服务端搜索、分页与选择联动。更换或清空凭证引用要清空版本，重选同一引用要保留版本。检查签名表达式的字段增删、嵌套类型、对齐和预览，核对应用后的提示和刷新后的完整摘要。页面或弹窗覆盖率不代表动态表单已验收。

报告详情的系统日志按执行归属读取。诊断页证据抽屉展示各次执行的 Git 提交和日志采集结果。设备详情验证 Headless 切换、修订号以及没有可用显示环境时禁用窗口模式。服务端节点按服务账号注册，浏览器并行度与证据目录隔离需在真实运行时上单独验证。

页面帮助沿用本表的入口，在 `guides/browser/catalog.json` 注册双语文章。跨页用例 `browser/journeys/page-guides.spec.ts` 核对访客页不加载帮助和令牌隔离、独立文章、资源列表和详情、语言主题继承，以及独立目录的选中页。运行配置页另行核对中英文帮助抽屉、主题和关闭后焦点。

表单说明由 `browser/components/console-consistency.spec.ts`、`interactions.spec.ts` 和 `quality-evidence.spec.ts` 验证，覆盖资源编辑、夹具 Schema、持久化检查点和证据连接。成员表核对状态列与表头居中。执行计划的设备选择表按需加载更多设备，保留已选项。报告页在筛选弹窗选择归档状态，查看全部时清除条件。MCP 审阅链接缺参数时仍应显示审阅页的面包屑。

筛选、排序和下载按钮左右各留 12px。组件预览分别验证中英文和明暗主题，中文下三个按钮等宽。

按钮加载状态由 `pages/component-preview.spec.ts` 对比中英文、浅色和深色下的尺寸、位置和可访问名称。`components/interactions.spec.ts` 延迟返回会话历史和数据集来源的第二批数据，检查「加载更多」保持原位，数据返回后再更新列表与分页操作。

表格工具栏的 XLSX 下载覆盖个人技能、工作区技能、消息、系统与工作区审计、需求、人工测试、已登记设备、部署服务账号以及日志、Git 和数据库连接。系统审计和日志连接用例检查工作簿的授权列、跨页结果和隐藏字段。组件用例核对文件名的下载日期和时间、筛选与顺序、公式文本、跨批次缺行时放弃文件及导入预览的列分页。需求页用例检查空表和仅有查看权限时禁用下载。

系统审计页覆盖日期回填、清除日期与恢复全部。工作区审计页通过真实事件核对五档周期的表格行、总数及多选结果和来源。用户管理逐页用例覆盖创建普通用户与系统管理员、重开后的默认角色及工作区成员隔离。用户管理和调用历史的逐页用例核对组合筛选实际发出的查询。调用历史验证禁用成员搜索和精确 UUID，以及用途和状态多选。生成页用例核对空 Provider 时顶部文案及页内操作宽度，双语布局用例比较生成、查看结果与预览按钮。

首次页面加载使用 VQ-C020。人工测试页定向验证面包屑下方主内容区的居中位置和首屏渲染。组件预览验证编号、双主题和减少动态效果。

报告页用例覆盖组合筛选、时间边界、独立详情与页签、合并诊断分页、诊断新页跳过摘要读取、Vertical Tab、自动读取全部事件、事件字段独立列、严重程度徽章及等宽耗时胶囊、序号居中、缺值留空、长值单行横向滚动、请求关联列随表滚动、滚动时保留事件表外框、点击查看图标打开无边框请求关联浮窗、请求字段分组与长路径换行、只读 JSON 编辑器铺满且随高度变化、证据右推窗的编号提示、KB 单位、截图和弹窗联动放大、隔离 HTML、JSON/XML 缩进、只读源文件、原始日志和全屏 Trace、按日志源配置展示日志、无名称用例、报告与用例等待及完成时不显示提示、运行证据跨用例分页、按精确用例执行查看右推窗，以及关闭后保持原页签和页码。

人工测试页用例覆盖分派右推窗、步骤菜单布局、拖动排序、步骤记录、完成，以及多执行人和多状态的组合查询、右对齐筛选按钮及步骤字重。消息页用例覆盖通知类型纯文本、查看图标、单条已读与关联内容定位。验证首次静默、延迟投递、4 条和 25 条同批提醒、超时递补、26 条跨页读取时水位变动及重连去重。测试缺陷页用例覆盖已选附件列表、清空、附件登记与下载、三行筛选布局和 Context 标记。
缺陷和报告到 Agent 的新会话、草稿、附件与显式发送由 `browser/journeys/agent-domain-entry.spec.ts` 验证。报告 PNG 覆盖未配置模型时保留草稿、纯文本模型需先移除图片，以及图片模型显式发送和重试。
同一旅程覆盖 Agent 标题栏的模型状态、独立可搜索历史和归档过滤、切换后恢复草稿及附件、更多菜单、报告上下文、两条附件预览、键盘展开与收起，以及最小高度下附件可滚动且发送按钮可见。折叠仅影响展示，仍发送所有保留的文件。

Agent 消息操作的透明样式和右对齐由 `browser/components/interactions.spec.ts`、`browser/components/agent-workspace-forms.spec.ts` 和 `browser/journeys/agent-domain-entry.spec.ts` 覆盖。核对运行状态、提议确认、工作区表单入口及完整报告链接。报告与缺陷上下文展开后，字段值使用常规字重。
`components/interactions.spec.ts` 核对附件上传说明仅通过悬停和键盘聚焦显示，并验证中英文提示、文件选择、双方消息的头像边界和运行状态的「VeriQ 系统」署名。

## 认证与会话

网络拦截和直接请求遵循 [HTTP 契约](../../contracts/openapi/v1/openapi.yaml)。使用 `GET /api/v1/setup` 判断是否需要初始化，使用 `POST /api/v1/login` 登录，通过 `GET /api/v1/me` 确认身份，使用 `POST /api/v1/logout` 退出。写操作通过同源 Cookie 和请求头校验 CSRF。[会话工具](browser/support/control-session.ts) 读取对应测试上下文的令牌。

## 跨页面精修

[本机巡检和截图审核](../visual/README.md) 使用独立的 `playwright.polish.config.ts`。清单首列为业务巡检的路由来源。
`browser/polish/console.audit.ts` 检查管理列表的工具栏高度、当前导航与展开组的区别、新建弹窗和工作区导航，`gallery.audit.ts` 检查固定样例和键盘操作，
`public.audit.ts` 检查登录、恢复、无效链接和状态页。`workspace.ts` 从列表按权限打开详情，不代替上表的业务用例。
`coverage.audit.ts` 检查汇总是否标记漏测、重复采样、HTTP 失败和布局异常。
`drill-down.ts` 通过筛选、排序、步骤编辑、监听器、字段类型菜单、前后置断言和变量提取核对各层状态与焦点返回。
夹具详情单独打开输入和输出 Schema 弹窗，等待编辑器可见，比较标题和说明文字的首行起点，并检查两个操作按钮都在可视区内。
清单首列同一行的多个地址逐个核对。首页和未注册路径由公开页用例验证。业务详情统一使用参数占位符。
资源编辑、移除确认、筛选窗口和附件预览分别取证。单角色环境保留移除限制，多角色的取消和焦点返回用隔离数据验证。
`browser/polish/surface-inventory.mjs` 按源码调用位置核对窗口，未打开的入口逐项列出。角色、数据和主题的覆盖需另行核实。
`geometry.audit.ts` 识别容器对齐但文字居中的情况，并区分同排错位与正常换行。`components/authoring-fields.spec.ts` 在隔离样例中核对夹具、流程和用例的嵌套编辑器、数据集行与无写入关闭。

## 执行入口

先为 Rust 服务准备独立的测试数据库，在本机启动测试 API，并确认 `/ready` 返回 200。通过 `VERIQ_TEST_API_PORT` 指定端口，默认 8888。服务端 `VERIQ_ORIGIN` 应匹配浏览器地址，默认测试地址为 `http://127.0.0.1:5173`。完整业务配置先验证安装，再执行页面、跨页流程和相应的界面交互。组件交互配置可单独运行。

```sh
pnpm --filter @veriq/web exec playwright test --config playwright.config.ts
pnpm --filter @veriq/web exec playwright test --config playwright.interactions.config.ts
pnpm --filter @veriq/desktop test:renderer
```

### 浏览器回归使用的隔离环境

1. 准备空的本地 MySQL 测试库，名称匹配 `veriq_<标识>_test`。API 和测试进程使用同一个 `VERIQ_DATABASE_URL` 和隔离的 `VERIQ_STORE`。使用当前源码构建的服务端工具迁移。不要在验收库或生产库上运行安装测试。
2. 使用同一份一次性安装密钥分别配置服务器的 `VERIQ_INSTALLATION_SECRET_FILE` 和测试进程的 `VERIQ_TEST_INSTALLATION_SECRET`。为测试进程设置 `VERIQ_TEST_CLI`、`VERIQ_TEST_SERVER` 和 `VERIQ_TEST_COMPILER`，值分别为本次构建的 `veriq`、`veriq-server` 和 `veriq-compiler` 的绝对路径。API、调度和工作进程共用同一套配置。编译由用例按任务启动一次性编译器，避免另一个常驻编译器竞争队列。
3. 模拟模型仅监听回环端口，可通过 `VERIQ_TEST_MODEL_PORT` 指定。直接在隔离工作区配置模拟端点，无需创建部署目标文件。
4. 使用当前锁文件匹配的 Chromium 和 Node.js 24。若浏览器安装在自定义目录，设置 `PLAYWRIGHT_BROWSERS_PATH`。主套件保持单个 worker，另外运行组件交互配置及桌面渲染器用例。

### 真实服务补充验证

- 工作区设置由 `browser/components/resource-operation-feedback.spec.ts` 验证归档、修订冲突及归档后只读。`browser/journeys/conversational-agent.spec.ts` 同时验证设置权限撤销、私有会话隔离、计划审批和重复提交。切换工作区后，延迟回复的隔离和恢复在 Agent 对话框内核对。账号级新回复提醒由 `browser/pages/notifications.spec.ts` 单独验证。
- 执行设备由 `browser/pages/execution-devices.spec.ts` 验证 CLI 登录、设备授权码校验、一次性兑换、部署令牌和撤销。
- 资源编辑器由 `browser/journeys/case-publish.spec.ts` 验证 HTTP 数据集的授权预览、编译、发布、跨工作区复制及参数绑定。详情仅读取当前工作区选定的版本。
- `browser/journeys/zz-ai.spec.ts` 在隔离工作区直接使用本地 HTTP 模型端点。实际连通性、上下文预览、生成和历史均经过服务端。
