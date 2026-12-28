# Web 页面与 E2E 覆盖

路由以 `apps/web/src/main.tsx`、`apps/web/src/app/ConsoleApp.tsx`、`apps/web/src/app/StatusPage.tsx` 和各资源的路由定义为准。下表按当前目录列出页面用例和跨页验证，路径相对于 `tests/e2e/browser`。参数化资源详情单独计为页面。设置页签、右推窗、报告详情和 Agent 窗口归属其所在页面或跨页流程。页面归属说明该去哪里检查，执行结果和未验证分支需在每次回归中单独记录。

需求文档页的用例关联覆盖 Markdown 原文行号、Excel 单元格和多附件编号。上传文件名包含另一个文件名与 `#` 的附件时，`journeys/rust-requirements.mjs` 对照导入响应、刷新后详情和关联预览中的行号与原文。`pages/requirements.spec.ts` 核对提交的行号及关联列表回显。

执行计划和 Agent 的测试设备按启动 Playwright 的系统和架构登记。在非 Linux x64 主机上，先从 `crates/contracts/worker/src/engine.rs` 核对对应引擎标识，将相同的 `VERIQ_EDITOR_ENGINE` 传给隔离后端各角色和测试进程。引擎不匹配时设备无法入选计划。

执行计划的并发修改用例复用创建请求的可写字段并提交当前修订号，验证旧修订保存失败后草稿仍在。报告页核对步骤来源和从激活到关闭的耗时。AI 页与 `components/management-consistency.spec.ts` 共用按钮尺寸检查，覆盖无可用模型及审核上下文后的状态。

`pages/execution-plans.spec.ts` 在受控响应下打开步骤文件，检查版本冲突、原文件预览失败后重试、本地上传与附件库版本之间的替换、撤销、取消重开及焦点恢复，并核对取消时没有写入。`pages/reports.spec.ts` 的 `report file drilldown` 用例在浏览器中复现摘要校验失败、预览截断、切换未完成的请求、归档重试和首次生成报告。分别检查预览返回路径、实际下载的文件名和字节、打印事件及 PDF 内容。真实服务文件上传、引用数变化、重新加载与下载由 `journeys/rust-resources.mjs` 和 `components/workspace-tabs.spec.ts` 独立核对。

用例详情还由 `journeys/case-publish.spec.ts` 跨页验证。更换命名数据集时暂停版本详情响应，确认不能提前保存，恢复后核对新版本和断言参数。

工作区附件管理由 `journeys/rust-workspaces.mjs` 上传两个版本，核对版本历史、取消清理、确认清理和刷新后的列表。

设备审批由 `journeys/rust-device-authorization.mjs` 在隔离工作区联通两个真实 API 实例。合成客户端通过 HTTP 申请审批码并轮询，审批人在 Web 上检查设备、修改共享范围并取消。旅程核对取消后尚未创建登记记录，再次检查时恢复私有设置。批准后排除并恢复待处理设备，核实只能领取一次凭据，注销后验证原凭据失效和列表回显。另测审批后撤权、审批人自选、跨页成员回显、共享与信任未变化时不提交、浏览器切换与审计、吊销以及归档后的拒绝。该旅程不启动设备服务，不写入系统凭据，也不验证物理设备在线或任务执行。

数据集详情的行编辑和删除由 `components/resource-operation-feedback.spec.ts` 核对筛选后的行标识与保存结果。`journeys/rust-resources.mjs` 使用真实服务取消并确认删除行和字段，保存后刷新，核对剩余字段、行标识和对应的值。签名认证由 `components/interactions.spec.ts` 在中英文下检查摘要入口、右推窗的 12 个选项、方向键切换、输入保留、无效输入、拼接项增删和排序、嵌套转换、底部预览、取消、Esc、应用后的焦点和回填结果。HTTP 数据集由 `journeys/case-publish.spec.ts` 在隔离服务上保存嵌套签名、刷新回读，再切换至 Bearer 预览、校验并发布。请求表格的组件用例核对共用查询、分组搜索和限流后的重试。真实服务用例在刷新前后读取同一查询，确认旧查询已释放。工作区设置的键盘路径包含成员、附件库和认证与凭证三个相邻页签。

桌面端内置的 Web 指南也由 `../desktop/renderer-startup.spec.ts` 检查打包内容、目录跳转、语言切换和窄窗排版。桌面工作台的面板切换、录制步骤编辑、草稿恢复和并发设置由 `../desktop/renderer-feedback.spec.ts` 通过受控主机响应验证。该用例还检查六个面板的分组、步骤标题和按钮对齐、键盘展开及复选框位置。展开已保存的步骤后，在对应阶段新增和移除断言、监听器和提取项，并检查查询和请求体匹配字段。

流程和用例详情的步骤抽屉由 `components/authoring-fields.spec.ts` 切换动作类型、打开监听器及断言等编辑器，逐个检查展开后的输入分组，并增删网络监听器的查询和请求体匹配属性。`polish/geometry.audit.ts` 覆盖折叠内容展开后的边框和控件圆角检查。

需求列表由 `components/admin-layout.spec.ts` 验证切换工作区后的键盘横向滚动。缺陷登记由 `components/quality-evidence.spec.ts` 检查附件预览关闭后，新的焦点不会被延迟恢复操作覆盖。

跨页表格回归从 `pages/component-preview.spec.ts` 的宽表开始。在受限容器内滚动到左端、中间和右端，测量加载与空态的实际中心。用 `polish/gallery.audit.ts` 检查巡检能否识别操作列遮挡、搜索控件换行及提示偏移。在 `pages/test-defects.spec.ts` 用长标题验证固定列和键盘提示，在 `components/management-consistency.spec.ts` 核对新建计划的设备表可见宽度和跨页选择。

`components/account-tables.spec.ts` 和 `components/workspace-table-views.spec.ts` 在用户与成员列表中分别限制容器宽度，测量姓名和邮箱的比例、表头对齐、固定列位置与横滚范围。`components/execution-device-consistency.spec.ts` 覆盖设备共享列表以及执行矩阵读取失败后的行高。`components/administration.spec.ts` 与 `pages/runtime-configuration.spec.ts` 分别验证审批和历史对比的错误行、重试与焦点。

`components/interactions.spec.ts` 核对八类资源只有一行时的标识、徽标和列宽。树形数据导入保留可滚动的非固定列，核对父子标识、同级顺序和应用后的数据。CSV 重命名时，从输入框和保存按钮连续提交相同的重复名称，核对焦点回到输入框、原值保留且没有新增预检，再验证预检拒绝和修正后应用。Agent 用例另查删除附件、更新后台任务及 Markdown 链接提示的焦点。

`pages/reports.spec.ts` 在数据证据首读挂起和失败时保留表头。在运行和单次尝试的文件证据表里模拟首读失败，按 Enter 重试，检查查询不变且焦点回到筛选。再用方向键切换用例，核对完整执行标识、名称、关闭后焦点、分页及筛选。`components/workspace-tabs.spec.ts` 和 `components/workspace-table-views.spec.ts` 分别覆盖工作区概览的键盘顺序和重命名后重读失败的恢复。

| 页面或入口 | 页面与跨页用例 |
| --- | --- |
| `/errors/404`、`/errors/500`、`/errors/503`、`/errors/maintenance`、`/errors/coming-soon` | `pages/status.spec.ts` 检查明暗主题下的字号与按钮样式。 |
| `/setup` | `pages/setup.spec.ts`、`journeys/00-auth.spec.ts` |
| `/login` | `pages/login.spec.ts`、`journeys/00-auth.spec.ts`、`components/desktop-authorization.spec.ts`（桌面授权、重试和取消）、`pages/routing.spec.ts`（启动失败后恢复） |
| `/reset` | `pages/password-reset.spec.ts` |
| `/reset/confirm` | `pages/password-reset-confirmation.spec.ts`、`journeys/00-auth.spec.ts`、`journeys/page-guides.spec.ts` |
| `/invitations/accept` | `pages/invitation-acceptance.spec.ts` 检查缺少令牌，`journeys/workspaces.spec.ts` 检查实际邀请和成员授权。`journeys/rust-workspaces.mjs` 验证新会话接受邀请以及令牌片段清除。 |
| `/account` | `pages/account.spec.ts` 覆盖折叠侧栏中关闭帮助后点击头像、键盘返回时区搜索与空结果，另见 `journeys/skill-workspace.spec.ts`、`journeys/test-agent-workflow.spec.ts`、`journeys/00-auth.spec.ts` |
| `/workspaces` | `pages/workspace-settings.spec.ts`、`journeys/rust-environment.mjs`、`journeys/skill-workspace.spec.ts`、`journeys/workspaces.spec.ts`、`journeys/rust-workspaces.mjs`、`journeys/rust-providers.mjs`、`journeys/rust-assistant.mjs`、`journeys/case-publish.spec.ts`、`journeys/conversational-agent.spec.ts`、`journeys/rust-database-evidence.mjs` |
| `/resources/element-catalogs` | `pages/element-catalogs.spec.ts`、`journeys/case-publish.spec.ts`、`journeys/rust-resources.mjs` |
| `/resources/element-catalogs/:catalogId` | `pages/element-catalog-details.spec.ts`、`journeys/rust-resources.mjs` |
| `/resources/datasets` | `pages/datasets.spec.ts`、`journeys/rust-copies.mjs`、`journeys/case-publish.spec.ts` |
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
| `/resources/cases/:resourceId` | `pages/case-details.spec.ts`、`journeys/case-publish.spec.ts`、`journeys/page-guides.spec.ts` |
| `/resources/suites` | `pages/suites.spec.ts` |
| `/resources/suites/:resourceId` | `pages/suite-details.spec.ts` |
| `/resources/requirements` | `pages/requirements.spec.ts`、`journeys/rust-requirements.mjs`、`journeys/agent-domain-entry.spec.ts` |
| `/quality/dashboard` | `pages/quality-dashboard.spec.ts`、`journeys/rust-defects.mjs` |
| `/quality/manual-tests` | `pages/manual-tests.spec.ts`、`journeys/rust-manual.mjs`、`journeys/rust-defects.mjs` |
| `/quality/test-defects` | `pages/test-defects.spec.ts`、`journeys/rust-defects.mjs`、`journeys/agent-domain-entry.spec.ts` |
| `/execution-plans` | `pages/execution-plans.spec.ts`（同时核对服务账号、令牌和部署账号的下载权限与途中撤权）、`journeys/conversational-agent.spec.ts`、`journeys/execution-plans.spec.ts`、`journeys/agent-ci-form.spec.ts`、`journeys/rust-plans.mjs`、`journeys/agent-domain-entry.spec.ts` |
| `/runtimes` | `pages/execution-devices.spec.ts`、`journeys/bundles.spec.ts`、`journeys/rust-workspaces.mjs`、`journeys/rust-device-authorization.mjs` |
| `/reports` | `pages/reports.spec.ts`、`journeys/reports.spec.ts`（跨页工作区链接、拒绝后的空选中状态与禁止回退请求）、`journeys/trace-viewer.spec.ts`、`journeys/rust-reports.mjs`、`journeys/rust-database-evidence.mjs`、`journeys/rust-live-dataset.mjs`、`journeys/agent-domain-entry.spec.ts` |
| `/reports/audit` | `pages/workspace-audit.spec.ts` |
| `/ai/generation-analysis` | `pages/ai-generation-analysis.spec.ts`、`journeys/rust-generation.mjs`、`journeys/zz-ai.spec.ts` |
| `/ai/history` | `pages/ai-history.spec.ts`、`journeys/zz-ai.spec.ts`、`journeys/agent-domain-entry.spec.ts`、`journeys/conversational-agent.spec.ts`、`journeys/rust-generation.mjs` |
| `/admin/config` | `pages/runtime-configuration.spec.ts` 验证 OAuth（`OAUTH`）与共用 SMTP 两项、配置名称与键分列、仅从数据库读取配置、拒绝来源筛选和迁移动作、移除项拒绝读写、逐项输入说明、多行原因、提交前自动校验、失败不写入、脱敏回显、连接测试、草稿、提交和撤回、审批与发布的差异预览、独立审批、发布、实例同步、重放和版本冲突。 |
| `/admin/users` | `pages/admin-users.spec.ts`（员工、工作区成员两处导出核对授权范围、分页摘要与 XLSX 数据）、`pages/table-sorting.spec.ts`、`components/management-consistency.spec.ts`（状态和权限开关）、`journeys/00-auth.spec.ts`、`journeys/rust-workspaces.mjs` |
| `/admin/audit` | `pages/system-audit.spec.ts`、`journeys/rust-workspaces.mjs` |
| `/notifications` | `pages/notifications.spec.ts`、`journeys/rust-workspaces.mjs`。受控桌面视图的轮询与操作范围另见 `components/desktop-notifications.spec.ts`。 |
| `/integrations/mcp/review` | `pages/mcp-review.spec.ts` 核对缺少或重复参数、批准、拒绝失败后重读、拒绝结果与过期链接。`journeys/rust-mcp.mjs` 在真实服务上分别批准和拒绝两个提案，刷新前后核对终态。 |
| `/component-preview` | `pages/component-preview.spec.ts` 核对 VQ-C003 保存后重开、取消编辑后复原各字段，VQ-C035、130、140、162 的开关尺寸与交互，以及 VQ-C172 四组样例的引用卡片边界、指针命中与键盘回焦。VQ-C094、115、116 逐项核对中文无结果时保留搜索原文。VQ-C095 切换三个、零个和一个匹配项，检查前后跳转与循环。VQ-C100 在长对话中用 Home 和 End 定位，接收新消息时保留阅读位置。VQ-C107 更换模型后重开，核对当前项、Esc 回焦与相邻面板隔离。VQ-C115 核对插入提示词和退出草稿，VQ-C116 核对键盘选择及清空，VQ-C131 检查两个面板各自结束模拟通话。VQ-C096 用键盘改变当前节点。VQ-C147、168、185 分别验证收取任务、移除记忆与关闭画布只影响当前样例。 |
| `/`、未注册路径 | `pages/routing.spec.ts`、`journeys/00-auth.spec.ts`、`journeys/bundles.spec.ts` |

## 页面行为与维护

`pages/routing.spec.ts` 分别从 `/error-404`、`/error-500`、`/error-503`、`/maintenance` 和 `/coming-soon` 打开旧链接。检查规范地址保留重复查询参数和片段，后退一次回到来源，状态页无需读取安装与身份。登录页启动时依次对安装状态请求返回 500、502、503 和 504，逐次按回车重试，检查错误分类、上游响应隐藏和真实服务恢复后的登录入口。

独立静态入口另行检查。`journeys/page-guides.spec.ts` 验证 `/guides/index.html`、`/guides/browser/<id>.html`、目录外文章与访客重置链接。`journeys/trace-viewer.spec.ts` 验证 `/trace-viewer/index.html` 的真实 ZIP 回放，以及报告中不同权限的显示边界。桌面客户端返回授权页的用例不能证明原生窗口交接完成。

标题回归由 `pages/login.spec.ts` 对照中英文登录标语并验证刷新，
`pages/workspace-settings.spec.ts` 使用两个真实工作区检查多标签页、深链接、切换与退出。证据来源页还验证测试数据敏感性的警告色外框、保存成功弹窗、默认关闭、勾选即保存、取消保护前确认、放弃和失败后保留状态、保存后刷新、无效请求与过期版本拒绝。
`journeys/page-guides.spec.ts` 覆盖帮助目录与原页面语言相互独立。
组件交互用例另测无工作区和浏览器语言回退。桌面端的 `desktop/renderer-feedback.spec.ts` 在浏览器中验证设置、清理和异步反馈，使用受控的 IPC 响应。原生登录、设备操作和窗口行为需另行验证。

1. 桌面渲染器用例使用 `apps/desktop/playwright.config.ts`，与 Web 的业务和组件测试分开运行。
2. Web 主业务的逐页用例放在 `browser/pages`，跨页操作及兼容边界放在 `browser/journeys`。可控拦截、共享交互和故障注入场景放在 `browser/components`。桌面测试和各自的 Playwright 配置独立运行。
3. 用真实浏览器、Rust 和隔离 MySQL 验证页面操作与持久化。组件配置单独运行，记录模拟数据的边界。
4. 变更页面功能、路由、表单校验或授权呈现时，同一个 PR 更新对应的页面用例和本表。跨页业务变化同步更新流程用例。

组件预览的弹窗样例核对单行尺寸、等待到结果的布局、四行文本和超长正文滚动，按钮保持可见。凭证和 HTTP 会话适配器的五行常规详情应同时可见，超长身份列表允许在正文滚动，关闭按钮保持可见。个人会话与两张认证版本表的「查看全部」由 `pages/account.spec.ts` 和 `components/account-tables.spec.ts` 验证。需求详情的关联用例及报告系统日志核对筛选后的跨页导出和授权范围。

在 `pages/component-preview.spec.ts` 中验证 VQ-C004、050、052 操作后原按钮被移除或禁用时的焦点，核对 VQ-C020 四份加载预览的高度、VQ-C085 至 089 的提示边框，以及 VQ-C090、091 的进度显示与减少动态效果。展开 VQ-C121 后逐步核对中文说明。VQ-C150、151 检查终端复制文本与可见输出一致，排除控制码和提示行。

`pages/notifications.spec.ts` 先悬停阅读完整回复，再按 Esc 关闭，用回车重新打开。挂起第二次详情请求，核对加载期间不显示旧正文。返回后用 PageDown 和 Home 阅读全篇，关闭后检查焦点及未读标记。

另从通知列表按回车返回首页，投递发生时间更早、投递序号更大的回复。使用超过 JavaScript 安全整数上限的相邻序号，确认只提示一次。关闭后从账户菜单回到列表，全部已读只提交最新快照一次，再点首页并等待未读概览刷新，确认提示没有重现。

离线包的共享视图由 `components/interactions.spec.ts` 在独立组件入口检查用例和环境版本的搜索、清空、选择及导出参数。Web 仍不开放 `/bundles` 路由。

`journeys/case-publish.spec.ts` 在实际发布后直接请求版本历史，验证版本号、完整及末段 UUID、字面搜索、越界页和非法参数拒绝后的列表。在基础版本选择器中输入无结果的 `v2` 和已发布的 `V1`，验证请求限定当前资源，选中后显示正确的版本和短 ID。

`pages/component-preview.spec.ts` 在浏览器后退、前进并重新打开右推窗后，继续触发「清除草稿」。按 Escape 只退出确认框，保留多行备注，焦点回到清除按钮。按 Enter 再次打开并确认后，按钮禁用，焦点回到备注框。

资源编辑复验要切换读写类型、请求动作和断言预期值方式，检查动态必填状态与展开字段的说明。输入和输出 Schema 都要切到 JSON 类型，检查正常、校验失败与撤销后的说明。HTTP 数据集同时检查字段必需和允许空值的帮助。在 `components/interactions.spec.ts` 中切换认证方式、分页方式和请求体格式，检查表单、参数弹窗和搜索框的可见外框高 36px、圆角 8px。精修测试同时运行 HTTP 数据集交互用例，核对实际菜单选项、连接、环境、凭证引用和凭证版本的服务端搜索、分页与选择联动。更换或清空凭证引用要清空版本，重选同一引用要保留版本。检查签名表达式的字段增删、嵌套类型、对齐和预览，核对应用后的提示和刷新后的完整摘要。页面或弹窗覆盖率不代表动态表单已验收。

报告详情的系统日志按执行归属读取。诊断页证据抽屉展示各次执行的 Git 提交和日志采集结果。设备详情验证 Headless 切换、修订号以及没有可用显示环境时禁用窗口模式。服务端节点按服务账号注册，浏览器并行度与证据目录隔离需在真实运行时上单独验证。

页面帮助沿用本表的入口，在 `guides/browser/catalog.json` 注册双语文章。跨页用例 `browser/journeys/page-guides.spec.ts` 核对访客页不加载帮助和令牌隔离、独立文章、资源列表和详情、语言主题继承，以及独立目录的选中页。运行配置页另行核对中英文帮助抽屉、主题和关闭后焦点。

表单说明由 `browser/components/console-consistency.spec.ts`、`interactions.spec.ts` 和 `quality-evidence.spec.ts` 验证，覆盖资源编辑、夹具 Schema、持久化检查点和证据连接。成员表核对状态列与表头居中。执行计划的设备选择表按需加载更多设备，保留已选项。报告页在筛选弹窗选择归档状态，查看全部时清除条件。MCP 审阅链接缺参数时仍应显示审阅页的面包屑。

筛选、排序和下载按钮左右各留 12px。组件预览分别验证中英文和明暗主题，中文下三个按钮等宽。

按钮加载状态由 `pages/component-preview.spec.ts` 对比中英文、浅色和深色下的尺寸、位置和可访问名称。`components/interactions.spec.ts` 延迟返回会话历史和数据集来源的第二批数据，检查「加载更多」保持原位，数据返回后再更新列表与分页操作。

表格工具栏的 XLSX 下载覆盖个人技能、工作区技能、消息、系统与工作区审计、需求、人工测试、已登记设备、部署服务账号以及日志、Git 和数据库连接。系统审计和日志连接用例检查工作簿的授权列、跨页结果和隐藏字段。组件用例核对文件名的下载日期和时间、筛选与顺序、公式文本、跨批次缺行时放弃文件及导入预览的列分页。需求页用例检查空表和仅有查看权限时禁用下载。

在 `components/interactions.spec.ts` 用 101 行复验等量重排、等量替换、撤权和取消。失败时不应下载，恢复后复查 XLSX 全部行。用 `components/shared-surfaces.spec.ts` 分别核对认证适配器和凭证版本的编辑、下载权限及只读提示。用 `pages/reports.spec.ts` 检查环境管理与下载权限的四种组合，只有双权限且原件可用时才能预览和下载。

系统审计页覆盖首次加载和刷新默认最近 7 天、搜索保持时间范围、日期回填、清除日期与恢复全部。系统审计核对三种来源，选定工作区后移除桌面本地选项和已选值，保留其他选择。工作区审计页通过真实事件核对五档周期的表格行、总数及多选结果和来源。用户管理逐页用例覆盖创建普通用户与系统管理员、重开后的默认角色及工作区成员隔离。用户管理和调用历史的逐页用例核对组合筛选实际发出的查询。调用历史验证禁用成员搜索和精确 UUID，以及用途和状态多选。生成页用例核对空 Provider 时顶部文案及页内操作宽度，双语布局用例比较生成、查看结果与预览按钮。

`pages/workspace-audit.spec.ts` 同时选中成功、拒绝、投递中和投递结果未确认，检查 API 收到的多选参数及来源。
`pages/notifications.spec.ts` 分别使用滚轮和键盘阅读长回复，检查标题位置、退出后的焦点及未读状态。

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

复验按用户操作记载入口、触发条件、实际结果和焦点去向。单独记录原生宿主、隔离组件与历史组件的证据。一个弹窗的显示只说明它已打开，取消、确认、失败恢复和回调分别核对。

- `pages/execution-plans.spec.ts` 在第 2 页归档后中断列表读取。检查成功回执、48px 错误行、旧操作消失和搜索框焦点。重试应恢复同一查询的第 2 页，归档只提交一次。
- `components/interactions.spec.ts` 为同一资源号切换数据集和元素库详情。分别检查元数据挂起和类型不符时的编辑器、错误信息与草稿读取次数。账户偏好独立响应。
- `components/execution-device-consistency.spec.ts` 在设备、部署服务账号和共享成员的第 2 页中断刷新。检查旧操作不可用、重试保留页码和检索条件、未提交的共享选择没有意外写入。
- `pages/reports.spec.ts` 在运行和单次尝试的文件证据第 2 页中断刷新。核对中英文错误行、总数和分页，再确认重试仍请求第 2 页。在运行历史中让第 2 页恢复时只剩 9 条匹配记录，核对页脚显示真实总数且可回到第 1 页。
- `components/quality-evidence.spec.ts` 删除和跨对象移动数据库核验规则。检查焦点落在可用操作上。满额时检查有名称的规则区域及后续键盘导航。
- `components/authoring-fields.spec.ts` 与 `components/interactions.spec.ts` 在版本选择、离线包版本搜索和元素目录中输入补充平面字符。逐一对照输入框和请求中的 `q`，确保 254 个码点完整保留。
- `pages/account.spec.ts` 会话列表出错时省略未知总数。先运行 `components/admin-layout.spec.ts` 的深色退出登录用例，再运行 `components/breadcrumbs.spec.ts`，检查同一测试账号恢复英文浅色起点后各路由、深色切换和中文导航仍正常。
- `components/interactions.spec.ts` 提交其他员工的成员角色和状态，在不可取消的等待层连续按 Esc。核对底层表单保留、只发一次写请求，失败后关闭反馈，确认回到保存按钮，原选择仍可重试。
- `journeys/00-auth.spec.ts` 从空白安装开始，检查无效输入的焦点与更正后的错误清除。`pages/password-reset-confirmation.spec.ts` 核对重置成功后旧表单退出及登录入口。
- `pages/component-preview.spec.ts` 与 `components/attachment-preview.ts` 检查抽屉反向拖经内嵌文档、查看器加载失败和超时、恢复原版，以及连续两次 Esc 分别退出放映和关闭预览。
- `components/interactions.spec.ts` 核对数据集只读模式、导入列翻页、HTTP 请求行编辑和菜单提示层。`pages/reports.spec.ts` 核对起止时间倒置时的提示与纠正后的提交。
- 从元素目录和桌面 Agent 的夹具、执行环境入口打开新建资源。空表提交后应聚焦名称，更正后再次提交应聚焦标识。验证直接键入可解除当前错误，取消和关闭分别回到原操作入口。
- 桌面录制恢复已有提取项后，将网络来源翻至末页，使用键盘选中再返回首页。另用超过 100 个相近标识复验页外值与未声明值，分别记录渲染器、宿主查询和原生窗口的证据。
- `components/workspace-table-views.spec.ts` 在改名写入成功后中断缓存刷新。确认成功反馈，重读工作区信息，核对名称和复制按钮的焦点，确保仅一次写入。普通查询错误另在目录和详情里重试。
- `pages/manual-tests.spec.ts` 与 `pages/test-defects.spec.ts` 分别复验必填项、纠错、重试和返回。`pages/ai-generation-analysis.spec.ts` 与 `pages/ai-history.spec.ts` 检查生成请求、历史记录和取消后的焦点。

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

复查入口和退出后的状态时，按以下路径补查。

- 在系统审计筛选中用键盘打开起止日历，逐月切换并按 Esc 返回原日期。用 `components/interactions.spec.ts` 打开 Agent 历史附件，从预览返回会话。用 `journeys/case-publish.spec.ts` 取消远端覆盖并按远端修订保留本地草稿。
- 从账号菜单打开个人资料、会话和修改密码，比较当前密码与新密码的自动填充用途。工作区选择器加载更多、收起和重试后仍可用键盘继续选择。预览 Agent 回复后重试临时错误，核对未读状态和拒绝访问后的内容清除。
- 从测试设计列表创建资源，在步骤弹窗制造重复 ID 后修正并保存，检查焦点返回。中英文分别新建断言，检查预期依据。需求关联用例、凭证与会话适配器分别验证详情、返回及重试。
- 在流程、用例的上传步骤中搜索附件，进入第二页。版本历史和引用复用当前选择窗口。对照 `components/authoring-fields.spec.ts` 核对返回后的搜索词、页码、焦点和选择旧版本后的草稿状态。
- 从执行计划打开矩阵，核对重试的版本。设备设置重读浏览器模式时保留并发配置。进入报告后逐个切换九个章节，再打开证据和诊断详情。
- 对照 `components/execution-device-consistency.spec.ts` 和 `pages/reports.spec.ts`，分别以有下载权限、仅可执行和只读身份检查输入文件预览。关闭文件选择窗口回到原计划，确认未触发运行。
- 从质量管理编辑手工用例，删除中间和最后一步，检查下一焦点和空状态。缺陷附件选择、校验、取消与无附件提交分别核对。
- 在 AI 生成分析与调用历史中分别检查用途切换、费用范围错误、用量重试、详情迟到和审核。系统管理核对会话吊销的具名确认、取消与失败重试，配置对比保留待发布内容，审计标识支持悬停和键盘查看。

## 执行入口

先在仓库根目录运行 `pnpm test:e2e:inventory`，检查 Web 与桌面端测试脚本和运行配置的 TypeScript 类型，再对照 Playwright 实际发现的用例、磁盘脚本、所属项目与各配置的输出目录。此检查不执行浏览器操作。Web 主配置的结果放在 `apps/web/test-results/browser`，独立组件和视觉检查分别使用 `components` 和 `polish` 子目录。

先为 Rust 服务准备独立的测试数据库，在本机启动测试 API，并确认 `/ready` 返回 200。通过 `VERIQ_TEST_API_PORT` 指定端口，默认 8888。服务端 `VERIQ_ORIGIN` 应匹配浏览器地址，默认测试地址为 `http://127.0.0.1:5173`。完整业务配置先验证安装，再执行页面、跨页流程和相应的界面交互。组件交互配置可单独运行。

```sh
pnpm --filter @veriq/web exec playwright test --config playwright.config.ts
pnpm --filter @veriq/web exec playwright test --config playwright.interactions.config.ts
pnpm --filter @veriq/web test:polish
pnpm --filter @veriq/desktop test:renderer
```

主配置中的 `installation` 项目运行 `journeys/00-auth.spec.ts`，`browser` 依赖安装成功。`components/interactions.spec.ts` 由独立配置完整执行。视觉配置重跑其 HTTP 子集，汇总时注明重复。`test:polish` 先用 Node 单独执行 `polish/surface-inventory.test.mjs`，随后检查表单清单并运行视觉用例。工作区巡检还须按 [视觉验证说明](../visual/README.md) 设置本机演示工作区和受限会话，运行 `pnpm --filter @veriq/web test:polish:workspace` 与 `pnpm --filter @veriq/web test:polish:coverage`。

### 浏览器回归使用的隔离环境

1. 准备空的本地 MySQL 测试库，使用 `127.0.0.1`，库名匹配 `veriq_[a-z0-9_]+_test`。API 和测试进程使用同一个 `VERIQ_DATABASE_URL`、`VERIQ_ORIGIN` 和隔离的 `VERIQ_STORE`。使用当前源码构建的服务端工具迁移。不要在验收库或生产库上运行安装测试。
2. 使用同一份一次性安装密钥分别配置服务器的 `VERIQ_INSTALLATION_SECRET_FILE` 和测试进程的 `VERIQ_TEST_INSTALLATION_SECRET`。为测试进程设置 `VERIQ_TEST_CLI`、`VERIQ_TEST_SERVER` 和 `VERIQ_TEST_COMPILER`，值分别为本次构建的 `veriq`、`veriq-server` 和 `veriq-compiler` 的绝对路径。API、调度和工作进程共用同一套配置。编译由用例按任务启动一次性编译器，避免另一个常驻编译器竞争队列。
3. 模拟模型仅监听回环端口，可通过 `VERIQ_TEST_MODEL_PORT` 指定。直接在隔离工作区配置模拟端点，无需创建部署目标文件。
4. 使用当前锁文件匹配的 Chromium 和 Node.js 24。若浏览器安装在自定义目录，设置 `PLAYWRIGHT_BROWSERS_PATH`。主套件保持单个 worker，另外运行组件交互配置及桌面渲染器用例。

### 真实服务补充验证

`journeys/rust-*.mjs` 由集成测试准备数据并启动浏览器。运行 [分布式验证脚本](../integration/distributed/verify.sh) 时使用另一份空的隔离测试库及独立存储，按 [CI 工作流](../../.github/workflows/rust-control.yml) 构建 Web 并将 `VERIQ_WEB` 设为其输出目录的绝对路径，启用 `VERIQ_TEST_WORKSPACE_UI=1`。以下调用路径相对于 `tests/integration`。未运行父脚本、未满足前置条件或父脚本提前中断时，要逐个记录哪些旅程没有执行。

本地文件存储下，如果同时设置 `VERIQ_TEST_RETENTION_DEFAULTS` 执行数据库证据、编辑器计划和清理测试，使用全新且可销毁的 `veriq_ci_test` 或 `veriq_retention_<数字>_test` 库。子脚本的库名检查比主入口严格。仅在隔离的本机实例运行，客户端配置文件放在仓库外。启用 `VERIQ_TEST_LARGE_ATTACHMENTS=1` 检查三份最大规格附件在两个节点间的完整性。首次安装竞争和界面安装分别由 `server/setup.mjs` 在另外两个空库中运行。

| 调用入口 | `journeys` 下的浏览器脚本 |
| --- | --- |
| `distributed/verify.sh` 直接启动 | `rust-workspaces.mjs`、`rust-device-authorization.mjs`、`rust-requirements.mjs`、`rust-resources.mjs`、`rust-environment.mjs` |
| `server/manual.mjs` | `rust-manual.mjs` 调用 `rust-defects.mjs` |
| `server/mcp.mjs` | `rust-mcp.mjs` 在浏览器中点击批准、按回车拒绝，分别核对提案摘要、回执、刷新后的只读状态与命令行状态。父脚本确认重复拒绝和改为批准均返回 409，拒绝后无法执行，缺陷列表、手工测试和已批准操作的原回执保持不变。 |
| `server/dataset-copies.mjs`、`server/tables.mjs` | 分别调用 `rust-copies.mjs`、`rust-tables.mjs` |
| `server/providers.mjs` 及其调用的 `server/assistant.mjs` | `rust-providers.mjs` 调用 `rust-generation.mjs`，另有 `rust-assistant.mjs` |
| `server/resources.mjs` 调用 `runtime/managed-case.mjs` 及 `runtime/dynamic-http.mjs` | `rust-plans.mjs`、`rust-reports.mjs`、`rust-live-dataset.mjs` |
| `assets/http-preview.mjs` | `rust-http-preview.mjs` |
| `assets/database-evidence.mjs` | `rust-database-evidence.mjs`，分布式脚本还需设置 `VERIQ_TEST_RETENTION_DEFAULTS` 指向隔离 MySQL 的本地连接配置 |

- 工作区设置由 `browser/components/resource-operation-feedback.spec.ts` 验证归档、修订冲突及归档后只读。`browser/journeys/conversational-agent.spec.ts` 同时验证设置权限撤销、私有会话隔离、计划审批和重复提交。切换工作区后，延迟回复的隔离和恢复在 Agent 对话框内核对。账号级新回复提醒由 `browser/pages/notifications.spec.ts` 单独验证。
- 执行设备由 `browser/pages/execution-devices.spec.ts` 验证 CLI 登录、设备授权码校验、一次性兑换、部署令牌和撤销。
- 资源编辑器由 `browser/journeys/case-publish.spec.ts` 验证 HTTP 数据集的授权预览、编译、发布、跨工作区复制及参数绑定。详情仅读取当前工作区选定的版本。
- `browser/journeys/zz-ai.spec.ts` 在隔离工作区直接使用本地 HTTP 模型端点。实际连通性、上下文预览、生成和历史均经过服务端。

### 深层交互回归

- `pages/table-sorting.spec.ts` 分开验证偏好读取失败、写入失败、同表新排序替代旧请求和不可用时区。部分保存成功后只重试未同步的值，等待时禁用重试，成功后主区域接收焦点，顶栏保持在视口顶部。对应的桌面用例在 `../desktop/renderer-feedback.spec.ts`，分别经过控制台、本机工具、Agent 对话和放大后的业务页。
- `components/interactions.spec.ts` 用 End、Home 和鼠标切换长选项的完整提示。连续按两次 Esc，第一次保留菜单，第二次回到触发控件。`components/authoring-fields.spec.ts` 验证版本检索临时失败只在选单内显示一处重试，点击后恢复输入焦点。
- `pages/component-preview.spec.ts` 核对空头像没有提示、长消息滚动、移除任务和记忆、关闭画布、切换会话节点、选择重新生成的模型、结束语音示例和从命令面板返回草稿。检查中英文检索和四个预览面板的状态隔离。`components/attachment-preview.ts` 测量长分支标题的文本高度、点击区域和换行。
- `journeys/agent-domain-entry.spec.ts` 挂起新会话创建，检查旧会话不能编辑、上传、选择技能或发送，服务拒绝后原草稿恢复。`journeys/rust-assistant.mjs` 从实际创建响应取会话 ID，核对标题、发送目标和下载原件。
- `pages/runtime-configuration.spec.ts` 检查历史版本搜索、同版本拦截、自动显示字段差异、冲突重试、切换版本、只读权限和逐层回焦。`pages/reports.spec.ts` 核对数据库证据只读内容和空结果。
- 附件预览分别在 Agent 草稿与历史、需求及缺陷的新建和详情页、执行计划、步骤文件、工作区版本历史中操作。确认各自的原件、重试、最大化、还原及焦点去向。夹具 Schema、环境角色和套件用例的取消、校验或移除需在编辑表单内验证，再检查是否产生意外写入。

- `components/provider-connection-feedback.spec.ts` 用键盘删除模型提供方。取消或失败后焦点回到删除按钮，失败时保留草稿，可直接按 Enter 重试。成功后焦点进入空白名称框，按 Esc 退出后返回新建按钮。若已开始编辑其他字段，延迟执行的焦点恢复不能打断输入。
- `components/interactions.spec.ts` 从复制数据集选择已发布版本，用键盘提交并触发标识冲突。关闭错误提示后焦点回到创建草稿按钮，选择和输入保留，仍可换源或取消。
- `components/administration.spec.ts` 从运行配置第二行打开草稿并按 Esc，检查焦点恢复后仍能直接点击上一行操作。
- `journeys/case-publish.spec.ts` 检查无效 JSON 的提示和草稿保留。`components/resource-operation-feedback.spec.ts` 检查名称未变化时禁用提交，以及写入确认后的归档与恢复。
- `journeys/agent-domain-entry.spec.ts` 从缺陷进入 Agent，检查按 Esc 暂时收起、重新打开并继续编辑、显式关闭后清除草稿的区别。
- `pages/notifications.spec.ts` 分开检查悬停与键盘打开的回复预览。临时故障后点击重试，加载与正文切换时浮层保持打开，按 Esc 回到消息，拒绝访问时不显示旧正文。
- `components/interactions.spec.ts` 覆盖数据行新增校验、空值与缺失切换、导入预览异常后重选文件，以及 HTTP 参数删除确认与取消后的焦点。
- `pages/component-preview.spec.ts` 检查 VQ-C080 的滑块数量、键盘步进、中英文读屏名称和禁用状态。
- `pages/reports.spec.ts` 分别让普通报告和诊断报告连续读取失败，再恢复读取。核对重试按钮、恢复后的报告区域和请求期间主动移动的焦点。时间线中途缺号时只保留已呈现的连续记录，重试应从已呈现的游标续读并补齐后续事件。
- `../desktop/renderer-feedback.spec.ts` 复验桌面工作台、录制、云端资源、报告、Agent 和 AI 辅助。在尝试详情中用 Esc 依次关闭请求关联、图标提示与抽屉，长按同一个键只关闭当前层。小窗口中从诊断反馈返回后，核对原按钮和下一个按钮下方的留白。桌面宿主验证单独记录。
- 在 `pages/component-preview.spec.ts` 的 VQ-C109、VQ-C110、VQ-C111 和 VQ-C113 里尝试附加和移除 sample.txt。确认草稿与选项保留，焦点回到添加按钮，另一个面板没有附件。切换语言后用快捷操作填入同语种的草稿，提交后清除本地附件。示例不调用文件选择器或上传接口。
- VQ-C101、VQ-C150、VQ-C151 和 VQ-C185 用隔离剪贴板比对正文与复制结果。检查拒绝、立即重试与迟到失败，分别核对提示语言、命令和控制符的排除、文档行顺序。真实剪贴板权限的验证由复制组件编号用例负责。
