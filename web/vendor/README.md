# 组件目录的第三方来源

优先使用 VeriQ 的组件和样式。引用相同用途的控件前，先查 [本地目录](../src/app/component-preview/preview-catalog.tsx) 及 [补充目录](../src/app/component-preview/library-catalog.tsx)。目录按可独立使用的 React 界面组件登记。框架适配、SDK、内部辅助函数、整页仪表盘、文档站和其他平台的实现不单列。

| 来源 | 新增业务组件的使用范围 | 样例 |
| --- | --- | --- |
| [TailAdmin React 486ed74](https://github.com/TailAdmin/free-react-tailwind-admin-dashboard/tree/486ed74/src/components/ui) · [MIT](catalog/LICENSE-tailadmin.md) | 浏览器端。禁止通过共享组件或桌面导出转入 Electron。 | 网页端 VQ-C072–092 |
| [assistant-ui b4097e788](https://github.com/assistant-ui/assistant-ui/tree/b4097e788/apps/registry/src/registry.ts) · [MIT](catalog/LICENSE-assistant-ui.md) | 桌面端 Agent 模式。普通桌面页面和 Web 页面不新增依赖。已有网页端无样式会话适配保留。 | 桌面端 VQ-C093–194 |

`/component-preview` 可以演示两者。示例使用本地回调，不接入模型、私有会话或 Electron 宿主。业务入口不能导入预览目录、演示数据和示例主题。组件和数据由各自的调用方装配，第三方展示代码不引用业务模块。用 `pnpm check:boundaries` 检查直接依赖及桌面入口的间接依赖。

## 上游控件与本地实现

TailAdmin 的 40 个 React UI 模块中，布局、输入组合、按钮组、浮层、提示、进度和媒体等补充示例见 VQ-C072–092。视频播放使用本地片段。其余控件按下表复用。

| TailAdmin | VeriQ |
| --- | --- |
| avatar, badge, button | VQ-C015、009、026–029、010–011、022–025 |
| breadcrumb, tabs, sidebar, dropdown | VQ-C047、014、038、048–051、195、196 |
| checkbox, radio-group, switch, combobox, select | VQ-C033–035、013、012 |
| field, label, input, textarea, file-input | VQ-C200、030–032、054 |
| dialog, sheet, table, pagination | VQ-C001–008、198–199 |
| spinner, tooltip | VQ-C021、016 |

assistant-ui 的 React Elements 注册表有 106 个不同的 slug。91 个对应补充示例，另有 4 个输入扩展及按交互拆分的变体。以下 15 个使用已有等价展示或对应的组合示例。

| assistant-ui | VeriQ |
| --- | --- |
| data-table, chart, code-diff, icon-button | VQ-C008、019、018、011 |
| loading-state, error-state, empty-state | VQ-C021、052、068 的空会话 |
| chat-panel, message-pair, composer, message-attachment | VQ-C068、057–058、069、061 |
| tool-call, tool-fallback, approval-card, reasoning | VQ-C065、143–145、066、121 |

## 维护

保留上游许可。同步源码时核对 React 18 的 ref、Portal 容器和本地资源路径。样例 CSS 仅在 Shadow DOM 中加载。地图使用离线网格，失败场景有意使用无效媒体数据。语言适配只转换显示文本，保留选项值、代码、URL 和样例标识。通用控件译文和示例正文分别维护在 `catalog/locale/zh.ts` 与 `catalog/locale/examples.zh.ts`。动态内容、搜索和提及通过 `catalog/locale/localize.ts` 按预览语言处理。更新状态时按上游 states 的顺序核对中英文标签，在四个独立预览中验证默认交互与静态状态。
