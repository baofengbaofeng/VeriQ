# Web 与桌面渲染器回归

在源码仓根目录运行。Linux 环境需要 Chromium、Fontconfig、中文字体、锁定的 Node 与 pnpm 依赖。默认使用 `/usr/bin/chromium`，可通过 `VERIQ_TEST_BROWSER` 指定浏览器路径。每次检查使用新目录，保留差异以便定位问题。

## 日常精修与跨版本回归

使用仓库的 [veriq-ui-polish](../../.agents/skills/veriq-ui-polish/SKILL.md)。以下命令从源码根目录运行，使用锁定的 Node 和 Chromium。日常检查与下方的 Linux 同版本重复渲染检查分别运行。

```sh
pnpm check:ui
node scripts/check_ui_consistency.mjs --review
pnpm --filter @veriq/web test:polish
pnpm --filter @veriq/desktop test:renderer
```

根目录的 `pnpm check` 包含 `check:ui`。扫描范围为 Web 的 app 和 features 及桌面 renderer 下的 TSX 与 CSS，排除独立组件预览。
原生 dialog、普通 HTML 元素上用作提示的 title、直接套用标准组件类名、过渡范围为 all 会使检查失败。
`--review` 展示需要结合上下文核对的位置，例如原生选择器、Markdown 表格、专用操作和尺寸覆盖。
逐条核对用途，保留具备专门交互的控件。静态规则不能识别所有动态样式，继续检查渲染与键盘交互。

在浅色和深色主题中，普通表格、固定列、可排序列、可编辑列和下拉表格的表头文字都使用
`--vq-muted`（浅色 `#667085`，深色 `#98A2B3`）。精修检查会比对实际显示文字的元素，颜色不一致时报告 `header-color`。
复核时分别检查表头单元格和内部按钮、版本号、字段类型。排序箭头和输入控件保留各自的交互颜色。

对比改动前后的相同样例和视口。先核对当前导航、工具栏、内容首行、主操作，再检查
中英文标签和相邻按钮的文字起点。真实工作区默认只记录测量结果。确需截图时仅使用获授权的本机演示样例，
遮罩账号和敏感信息，在忽略目录中本地查看。不可将此类图片作为公开基线。

Web 使用独立的 5198 端口，可通过 `VERIQ_POLISH_PORT` 调整。查看 `apps/web/test-results/polish/report/index.html`。中英文主题矩阵比较按钮、输入、选择、复选框和表格，检查滚动、键盘、焦点与抽屉。页面检查使用固定 HTTP 样例和本地 axe-core。无障碍检查只覆盖自动规则可判定的内容。

### 核对操作后才出现的内容

运行 `pnpm --filter @veriq/web test:polish` 会先生成 `apps/web/test-results/polish/form-inventory.md`，列出 Web、桌面和共享组件中可识别的控件及外层条件行。将需要核对的条目复制到本次验收记录中，关联操作步骤和证据。不要直接编辑会被覆盖的生成文件。动态选项和服务端权限需另外枚举。

每轮从路由、表单的条件分支和实际菜单选项生成待查项，再与用例逐条对照。每项记录“页面与数据形态、触发操作、展开结果、可编辑状态、退出结果、截图或断言”。同一路由下的静态数据集和 HTTP 数据集分别记录。只有首屏、只有控件尺寸或只有弹窗覆盖记录时，保留展开状态为待验收。缺少权限、数据或环境也要保留待验收项。

`test:polish` 的 `http-dataset` 项目通过真实控件切换认证、分页、请求体和嵌套值类型，核对菜单选项与已测范围，检查组合框搜索、键盘选择、重试及版本联动。检查各行填充、按钮位置和受限宽度下的换行。新增选项时同步补充操作和结果断言。使用隔离数据库运行 `case-publish.spec.ts` 的 HTTP 数据集用例，另验授权、保存、预览、发布和复制后的绑定状态。其他页面沿用同样的核对方式，工作区覆盖报告只统计其实际采集的状态。

PNG 基线在 `tests/e2e/browser/polish/snapshots/<platform>`。本轮提供 macOS 基线。新平台初次运行缺图应标为未验证。先查看报告中的实际图和差异，确认系统、浏览器、字体和视口匹配，检查固定栏遮挡及异常空白。经人工复核后，用 `pnpm --filter @veriq/web test:polish gallery.audit.ts --update-snapshots=missing` 建立缺少的基线。确认设计变化后才用 `--update-snapshots=changed`，检查每份 PNG 变更，再不带更新参数运行完整命令。不要用真实账号截图作基线。

## 本机演示工作区

先启动本机 Web 和 API。对已经授权的演示工作区设置 `VERIQ_POLISH_WORKSPACE` 为工作区 UUID，执行 `pnpm --filter @veriq/web test:polish:workspace`。默认使用 `http://127.0.0.1:5173`。可用 `VERIQ_POLISH_ORIGIN` 指定回环地址。登录只在浏览器中完成，也可通过 `VERIQ_POLISH_STATE` 指向仓库外受保护的 Playwright 演示会话文件。请勿提交会话文件或将凭据写入命令。

工具从 [页面清单](../e2e/WEB-PAGES.md) 读取已有业务路由，按顺序检查 1280×800 中文浅色和英文浅色、1440×900 英文深色、1920×1080 中文深色。选取首条可访问资源详情、执行计划、矩阵、设备和运行报告。仅在巡检上下文覆盖语言、主题和通知流，允许常规界面审计、编辑器临时查询及当前工作区的运行报告事件订阅（POST），阻止其他业务写入。原生 IPC、真实通知流、多角色授权与保存行为另行验证。

资源目录、执行计划、设备和通知页的筛选与排序菜单分别采样。流程和用例详情继续进入首个步骤、监听器、字段类型菜单、前置及后置断言和变量提取。逐层按 Esc 核对焦点返回。演示工作区需有可编辑的流程与用例，且首个步骤支持这些入口。缺少某层时保留缺测记录。

`geometry.ts` 在实际渲染后检查可比的单行控件和编辑表格。同行比较顶边、中线和底边，同列比较左右边，容差 1 CSS px。检查声明与对象成员行的操作中线、标签及提示起点、4px 提示间距和过宽操作列。窄提示换行且邻列宽裕时提示人工复核。报告中 table、row 和 col 均从 0 计数，表头计入行号。嵌套表格分开测量。对象和数组的成员行跨行比较首末输入框与上方类型选择器的可见边框，组合框取实际输入区域外框。使用遮罩截图核对长文本、必要换行、可读性与相邻留白。无告警不能证明所有控件和交互均已检查。

夹具详情分别进入输入和输出 Schema 弹窗，等待 Monaco 显示。表单弹窗用 DOM Range 比较标题和说明首行文字的实际起点，偏差超过 1 CSS px 时记录 `dialog-intro-start`。容器边框对齐时，居中的短句仍会触发告警。操作、确认和反馈消息保留单行居中、多行靠左的规则。

先看 `apps/web/test-results/polish/workspace/summary.md`，再按需查看同目录的各组 JSON。汇总按页面和配置交叉列出结果，漏测、超时、缺数据、权限不足、重定向和接口错误都需复核。不要并发遍历同一账号的多个编辑器，遇到查询配额限制时检查临时查询释放，保留失败记录。不得清理其他会话的查询或更改服务端配额。

### 逐项核对弹窗和推窗

在同一源码版本完成四组工作区巡检后，运行 `pnpm --filter @veriq/web test:polish:coverage`。脚本用 TypeScript 语法树列出 Web、桌面渲染器和共享 UI 中的对话框、推窗和预览入口。组件与调用方分别计数。每条运行记录只从已显示窗口读取开发构建提供的源码相对路径和行号。生产构建缺少源码位置时，该项保留为未观测。源码行号变化后须重新采集。

有未观测入口时命令返回非零。工作区只读巡检无法打开的授权确认、异常状态、桌面专属窗口等，需使用隔离数据或桌面测试补充。运行 `node tests/e2e/browser/polish/surface-inventory.mjs <报告文件...>` 可合并同版的多份记录。输入为含 `rows` 的 JSON，每个观测项应有 `state: "measured"` 和 `result.origins`。只接受可见窗口的实际调用链。使用 `node --test tests/e2e/browser/polish/surface-inventory.test.mjs` 验证别名、同组件不同入口、缺失元数据和开发构建的行号偏移。

检查弹窗内边距、标题和正文首行起点、编辑器底部操作区，以及推窗标题分割线、说明与正文边距。带图标的说明单独比较说明框和内部文字。实际截图、业务交互和键盘焦点验证仍需保留。

## Web

```sh
pnpm --filter @veriq/web build
mkdir -p work
tests/visual/check.sh web "$(mktemp -d work/ui.XXXXXX)/web"
```

脚本用同一份生产构建和独立浏览器进程采集两轮，核对 52 个状态。场景取自[页面清单](../e2e/WEB-PAGES.md)，使用模拟的 Rust API 响应、固定时钟、UTC 和软件渲染。检查包括中英文、深浅主题、键盘焦点、设备操作和缩放。两轮一致表明当前构建可重复渲染。跨版本界面变化仍需审查。

## Tauri 并发面板

```sh
pnpm --filter @veriq/desktop build:renderer
mkdir -p work
tests/visual/check.sh panel "$(mktemp -d work/ui.XXXXXX)/panel"
```

[面板场景](desktop/scenarios/panel.mjs)在 Chromium 中模拟 Tauri 命令，检查槽位复用、取消、降额、只读权限和焦点返回。两次独立采集应覆盖相同的 17 个状态。原生 WebView、IPC 权限及真实执行结果另行验收。

## 定位差异

先比较两边 `inventory.json` 的浏览器、字体、时区和场景名，再检查对应的 PNG 和包含元素位置、焦点与可访问性树的 TXT。核对相应的交互步骤，保留失败记录。运行输出放在忽略目录。
