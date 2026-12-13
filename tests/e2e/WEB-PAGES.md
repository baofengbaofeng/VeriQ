# Web 页面与 E2E 覆盖

路由以 `web/src/main.tsx`、`web/src/app/ConsoleApp.tsx` 和各资源的路由定义为准。下表的旧文件名记录迁移前的对应关系。参数化资源详情单独计为页面。设置页签、右推窗、报告详情和 Agent 窗口归属其所在页面或跨页流程。

用例详情还由 `journeys/case-publish.spec.ts` 跨页验证。更换命名数据集时暂停版本详情响应，确认不能提前保存，恢复后核对新版本和断言参数。

| 页面或入口                               | 迁移前主要用例（相对于 `web/tests`）                                                                                                                    | 迁移后的页面文件（相对于 `browser/pages`）                |
| ---------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------- |
| `/setup`                                 | `00-auth.spec.ts` 跨页安装和登录                                                                                                                        | `setup.spec.ts`                                           |
| `/login`                                 | `00-auth.spec.ts`、`console/auth-layout.spec.ts`                                                                                                        | `login.spec.ts`                                           |
| `/reset`                                 | `00-auth.spec.ts`                                                                                                                                       | `password-reset.spec.ts`                                  |
| `/reset/confirm`                         | `00-auth.spec.ts`、`console/breadcrumbs.spec.ts`                                                                                                        | `password-reset-confirmation.spec.ts`                     |
| `/invitations/accept`                    | `workspaces.spec.ts`、`console/workspace-tabs.spec.ts`                                                                                                  | `invitation-acceptance.spec.ts`                           |
| `/account`                               | `00-auth.spec.ts`、`console/account-session-details.spec.ts`、`console/account-tables.spec.ts`                                                          | `account.spec.ts`                                         |
| `/workspaces`                            | `workspaces.spec.ts`、`console/workspace-*.spec.ts`、`quality-evidence.spec.ts`                                                                         | `workspace-settings.spec.ts`                              |
| `/resources/element-catalogs`            | `console/resource-menus.spec.ts`、`management-consistency.spec.ts`                                                                                      | `element-catalogs.spec.ts`                                |
| `/resources/element-catalogs/:catalogId` | `case-publish.spec.ts`、`interactions.spec.ts`                                                                                                          | `element-catalog-details.spec.ts`                         |
| `/resources/datasets`                    | `console/resource-menus.spec.ts`、`console/dataset-list-summary.spec.ts`                                                                                | `datasets.spec.ts`                                        |
| `/resources/datasets/:datasetId`         | `console/dataset-details-page.spec.ts`、`console/dataset-excel.spec.ts`、`case-publish.spec.ts`                                                         | `dataset-details.spec.ts`                                 |
| `/resources/fixtures`                    | `console/resource-menus.spec.ts`                                                                                                                        | `fixtures.spec.ts`                                        |
| `/resources/fixtures/:resourceId`        | `console/resource-menus.spec.ts`、`case-publish.spec.ts`                                                                                                | `fixture-details.spec.ts`                                 |
| `/resources/assertion`                   | `console/resource-menus.spec.ts`                                                                                                                        | `assertions.spec.ts`                                      |
| `/resources/assertion/:resourceId`       | `console/resource-menus.spec.ts`、`case-publish.spec.ts`                                                                                                | `assertion-details.spec.ts`                               |
| `/resources/environments`                | `console/resource-menus.spec.ts`、`console/workspace-tabs.spec.ts`                                                                                      | `environments.spec.ts`                                    |
| `/resources/environments/:resourceId`    | `console/resource-menus.spec.ts`、`case-publish.spec.ts`                                                                                                | `environment-details.spec.ts`                             |
| `/resources/flows`                       | `console/resource-menus.spec.ts`                                                                                                                        | `flows.spec.ts`                                           |
| `/resources/flows/:resourceId`           | `case-publish.spec.ts`                                                                                                                                  | `flow-details.spec.ts`                                    |
| `/resources/cases`                       | `console/resource-menus.spec.ts`、`case-publish.spec.ts`                                                                                                | `cases.spec.ts`                                           |
| `/resources/cases/:resourceId`           | `case-publish.spec.ts`、`resource-editor-effects.spec.ts`                                                                                               | `case-details.spec.ts`                                    |
| `/resources/suites`                      | `console/resource-menus.spec.ts`                                                                                                                        | `suites.spec.ts`                                          |
| `/resources/suites/:resourceId`          | `case-publish.spec.ts`                                                                                                                                  | `suite-details.spec.ts`                                   |
| `/resources/requirements`                | `requirement-documents.spec.ts`、`agent-domain-entry.spec.ts`                                                                                           | `requirements.spec.ts`                                    |
| `/quality/dashboard`                     | `quality-dashboard.spec.ts` 五档周期、250px 单点与空态、双列饼图及右侧指标、真实统计 API                                                                | `quality-dashboard.spec.ts`                               |
| `/quality/manual-tests`                  | `manual-tests.spec.ts` 分派、步骤、筛选、标题字重与跨页缺陷入口                                                                                         | `manual-tests.spec.ts`                                    |
| `/quality/test-defects`                  | `test-defects.spec.ts` 登记、附件、筛选及 `quality-evidence.spec.ts`                                                                                    | `test-defects.spec.ts`                                    |
| `/execution-plans`                       | `execution-plans.spec.ts`、`console/execution-plan-token-result.spec.ts`                                                                                | `execution-plans.spec.ts`、`conversational-agent.spec.ts` |
| `/runtimes`                              | `execution-device-consistency.spec.ts`、`workspace-effects.spec.ts`（工作区切换与审批草稿）                                                             | `execution-devices.spec.ts`                               |
| `/reports`                               | `pages/reports.spec.ts`（执行尝试、门禁、日志和证据）、`journeys/reports.spec.ts`、`agent-domain-entry.spec.ts`（报告分析草稿）、`trace-viewer.spec.ts` | `reports.spec.ts`                                         |
| `/reports/audit`                         | `reports.spec.ts`、`console/role-policy-audit.spec.ts`                                                                                                  | `workspace-audit.spec.ts`                                 |
| `/ai/generation-analysis`                | `zz-ai.spec.ts`、`management-consistency.spec.ts`                                                                                                       | `ai-generation-analysis.spec.ts`                          |
| `/ai/history`                            | `zz-ai.spec.ts`、`management-consistency.spec.ts`                                                                                                       | `ai-history.spec.ts`                                      |
| `/admin/users`                           | `00-auth.spec.ts`、`management-consistency.spec.ts`、`console/table-empty.spec.ts`                                                                      | `admin-users.spec.ts`                                     |
| `/admin/audit`                           | `console/role-policy-audit.spec.ts`、`management-consistency.spec.ts`                                                                                   | `system-audit.spec.ts`                                    |
| `/notifications`                         | `pages/notifications.spec.ts`、`management-consistency.spec.ts`                                                                                         | `notifications.spec.ts`                                   |
| `/integrations/mcp/review`               | `mcp-review.spec.ts`                                                                                                                                    | `mcp-review.spec.ts`                                      |
| `/component-preview`                     | `component-preview.spec.ts`（含筛选菜单完整文字及箭头布局）、`page-guides.spec.ts`                                                                      | `component-preview.spec.ts`                               |
| `/`、未注册路径                          | `console/breadcrumbs.spec.ts`、`00-auth.spec.ts`；旧功能路径在 `bundles.spec.ts` 中做退役边界验证                                                       | `routing.spec.ts`                                         |

## 迁移与维护

标题回归由 `pages/login.spec.ts` 对照中英文登录标语并验证刷新，
`pages/workspace-settings.spec.ts` 使用两个真实工作区检查多标签页、深链接、切换与退出。
`journeys/page-guides.spec.ts` 覆盖帮助目录与原页面语言相互独立。
组件交互用例另测无工作区和浏览器语言回退。桌面端由 `oauth.e2e.ts` 和
`desktop-agent-panel.spec.ts` 核对登录、Agent、网页模式及切换语言时省略工作区的标题。

1. 保留迁移前业务配置、组件配置、桌面配置和桌面 OAuth 配置发现的用例标题及用途。
2. Web 主业务的逐页用例放在 `browser/pages`，跨页操作及兼容边界放在 `browser/journeys`。可控拦截、共享交互和故障注入场景放在 `browser/components`。桌面测试和各自的 Playwright 配置独立运行。
3. 用真实浏览器、Django 和隔离 MySQL 验证页面操作与持久化。组件配置单独运行，记录模拟数据的边界。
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

## 执行入口

先设置 `VERIQ_TEST_ENV_PATH`，使 `mysql_dsn` 指向专用 MySQL socket 或者映射到非 3306 端口的测试实例。完整业务配置先验证安装，再执行页面、跨页流程和相应的界面交互。组件交互配置可单独运行。

```sh
pnpm --filter @veriq/web exec playwright test --config playwright.config.ts
pnpm --filter @veriq/web exec playwright test --config playwright.interactions.config.ts
pnpm --filter @veriq/desktop exec playwright test --config playwright.config.ts --list
pnpm --filter @veriq/desktop exec playwright test --config playwright.oauth.config.ts --list
```
