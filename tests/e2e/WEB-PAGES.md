# Web 页面与 E2E 覆盖

路由以 `web/src/main.tsx`、`web/src/app/ConsoleApp.tsx` 和各资源的路由定义为准。下表的旧文件名记录迁移前的对应关系。参数化资源详情单独计为页面。设置页签、右推窗、报告详情和 Agent 窗口归属其所在页面或跨页流程。

| 页面或入口                               | 迁移前主要用例（相对于 `web/tests`）                                                              | 迁移后的页面文件（相对于 `browser/pages`） |
| ---------------------------------------- | ------------------------------------------------------------------------------------------------- | ------------------------------------------ |
| `/setup`                                 | `00-auth.spec.ts` 跨页安装和登录                                                                  | `setup.spec.ts`                            |
| `/login`                                 | `00-auth.spec.ts`、`console/auth-layout.spec.ts`                                                  | `login.spec.ts`                            |
| `/reset`                                 | `00-auth.spec.ts`                                                                                 | `password-reset.spec.ts`                   |
| `/reset/confirm`                         | `00-auth.spec.ts`、`console/breadcrumbs.spec.ts`                                                  | `password-reset-confirmation.spec.ts`      |
| `/invitations/accept`                    | `workspaces.spec.ts`、`console/workspace-tabs.spec.ts`                                            | `invitation-acceptance.spec.ts`            |
| `/account`                               | `00-auth.spec.ts`、`console/account-session-details.spec.ts`、`console/account-tables.spec.ts`    | `account.spec.ts`                          |
| `/workspaces`                            | `workspaces.spec.ts`、`console/workspace-*.spec.ts`、`quality-evidence.spec.ts`                   | `workspace-settings.spec.ts`               |
| `/resources/element-catalogs`            | `console/resource-menus.spec.ts`、`management-consistency.spec.ts`                                | `element-catalogs.spec.ts`                 |
| `/resources/element-catalogs/:catalogId` | `case-publish.spec.ts`、`interactions.spec.ts`                                                    | `element-catalog-details.spec.ts`          |
| `/resources/datasets`                    | `console/resource-menus.spec.ts`、`console/dataset-list-summary.spec.ts`                          | `datasets.spec.ts`                         |
| `/resources/datasets/:datasetId`         | `console/dataset-details-page.spec.ts`、`console/dataset-excel.spec.ts`、`case-publish.spec.ts`   | `dataset-details.spec.ts`                  |
| `/resources/fixtures`                    | `console/resource-menus.spec.ts`                                                                  | `fixtures.spec.ts`                         |
| `/resources/fixtures/:resourceId`        | `console/resource-menus.spec.ts`、`case-publish.spec.ts`                                          | `fixture-details.spec.ts`                  |
| `/resources/assertion`                   | `console/resource-menus.spec.ts`                                                                  | `assertions.spec.ts`                       |
| `/resources/assertion/:resourceId`       | `console/resource-menus.spec.ts`、`case-publish.spec.ts`                                          | `assertion-details.spec.ts`                |
| `/resources/environments`                | `console/resource-menus.spec.ts`、`console/workspace-tabs.spec.ts`                                | `environments.spec.ts`                     |
| `/resources/environments/:resourceId`    | `console/resource-menus.spec.ts`、`case-publish.spec.ts`                                          | `environment-details.spec.ts`              |
| `/resources/flows`                       | `console/resource-menus.spec.ts`                                                                  | `flows.spec.ts`                            |
| `/resources/flows/:resourceId`           | `case-publish.spec.ts`                                                                            | `flow-details.spec.ts`                     |
| `/resources/cases`                       | `console/resource-menus.spec.ts`、`case-publish.spec.ts`                                          | `cases.spec.ts`                            |
| `/resources/cases/:resourceId`           | `case-publish.spec.ts`、`resource-editor-effects.spec.ts`                                         | `case-details.spec.ts`                     |
| `/resources/suites`                      | `console/resource-menus.spec.ts`                                                                  | `suites.spec.ts`                           |
| `/resources/suites/:resourceId`          | `case-publish.spec.ts`                                                                            | `suite-details.spec.ts`                    |
| `/resources/requirements`                | `requirement-documents.spec.ts`、`agent-domain-entry.spec.ts`                                     | `requirements.spec.ts`                     |
| `/quality/dashboard`                     | `quality-dashboard.spec.ts` 模拟统计 API                                                          | `quality-dashboard.spec.ts`                |
| `/quality/manual-tests`                  | 服务端人工测试用例及跨页缺陷入口，缺独立 Web 页面用例                                             | `manual-tests.spec.ts`                     |
| `/quality/test-defects`                  | `quality-evidence.spec.ts` 模拟数据和证据 API                                                     | `test-defects.spec.ts`                     |
| `/execution-plans`                       | `execution-plans.spec.ts`、`console/execution-plan-token-result.spec.ts`                          | `execution-plans.spec.ts`                  |
| `/runtimes`                              | `z-runtimes.spec.ts`、`execution-device-consistency.spec.ts`                                      | `execution-devices.spec.ts`                |
| `/reports`                               | `reports.spec.ts`、`report-diagnostics.spec.ts`、`trace-viewer.spec.ts`                           | `reports.spec.ts`                          |
| `/reports/audit`                         | `reports.spec.ts`、`console/role-policy-audit.spec.ts`                                            | `workspace-audit.spec.ts`                  |
| `/ai/generation-analysis`                | `zz-ai.spec.ts`、`management-consistency.spec.ts`                                                 | `ai-generation-analysis.spec.ts`           |
| `/ai/history`                            | `zz-ai.spec.ts`、`management-consistency.spec.ts`                                                 | `ai-history.spec.ts`                       |
| `/admin/users`                           | `00-auth.spec.ts`、`management-consistency.spec.ts`、`console/table-empty.spec.ts`                | `admin-users.spec.ts`                      |
| `/admin/audit`                           | `console/role-policy-audit.spec.ts`、`management-consistency.spec.ts`                             | `system-audit.spec.ts`                     |
| `/notifications`                         | `console/notifications.spec.ts`、`management-consistency.spec.ts`                                 | `notifications.spec.ts`                    |
| `/integrations/mcp/review`               | `mcp-review.spec.ts`                                                                              | `mcp-review.spec.ts`                       |
| `/component-preview`                     | `component-preview.spec.ts`                                                                       | `component-preview.spec.ts`                |
| `/`、未注册路径                          | `console/breadcrumbs.spec.ts`、`00-auth.spec.ts`；旧功能路径在 `bundles.spec.ts` 中做退役边界验证 | `routing.spec.ts`                          |

## 迁移与维护

1. 保留迁移前业务配置、组件配置、桌面配置和桌面 OAuth 配置发现的用例标题及用途。
2. Web 主业务的逐页用例放在 `browser/pages`，跨页操作及兼容边界放在 `browser/journeys`。可控拦截、共享交互和故障注入场景放在 `browser/components`。桌面测试和各自的 Playwright 配置独立运行。
3. 用真实浏览器、Django 和隔离 MySQL 验证页面操作与持久化。组件配置单独运行，记录模拟数据的边界。
4. 变更页面功能、路由、表单校验或授权呈现时，同一个 PR 更新对应的页面用例和本表。跨页业务变化同步更新流程用例。

页面帮助沿用本表的入口，在 `guides/browser/catalog.json` 注册双语文章。跨页用例 `browser/journeys/page-guides.spec.ts` 核对访客入口、资源列表和详情、语言主题继承，以及独立目录的选中页。

## 执行入口

先设置 `VERIQ_TEST_ENV_PATH`，使 `mysql_dsn` 指向专用 MySQL socket 或者映射到非 3306 端口的测试实例。完整业务配置先验证安装，再执行页面、跨页流程和相应的界面交互。组件交互配置可单独运行。

```sh
pnpm --filter @veriq/web exec playwright test --config playwright.config.ts
pnpm --filter @veriq/web exec playwright test --config playwright.interactions.config.ts
pnpm --filter @veriq/desktop exec playwright test --config playwright.config.ts --list
pnpm --filter @veriq/desktop exec playwright test --config playwright.oauth.config.ts --list
```
