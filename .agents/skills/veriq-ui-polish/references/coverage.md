# 全量核对步骤

## 建立可复验的清单

在 VeriQ 根目录运行，使用锁定的 Node 和依赖。每轮使用新的本机忽略目录，保留上一轮结果。

```sh
tool=.agents/skills/veriq-ui-polish/scripts/coverage.mjs
mkdir -p apps/web/test-results/full-review
run=$(mktemp -d apps/web/test-results/full-review/run.XXXXXXXX)
node "$tool" list > "$run/plan.json"
git ls-files --cached --others --exclude-standard -z > "$run/files.z"
```

1. 核对当前提交、未提交和新增文件、构建入口、工作区包、迁移、配置、生成物和发布清单。与 `files.z` 逐项求差，
   另查运行时加载、打包和忽略目录中实际参与产品的代码。按文件登记用途、调用关系和功能归属。
   对测试、构建、第三方及非运行文件记录审查依据。无法确认用途、疑似不可达或失效注册的条目须查明原因。
2. `ids` 是自动发现的下限。包含仓库源码扫描器及补充格式、应用与包 src 下的 JSX 组件和显式事件、
   OpenAPI 方法与路径、Tauri 操作表。手动补查路由、菜单、快捷键、事件委托、属性展开、动态组件、
   字符串模板、原生菜单、功能开关、服务端下发选项、后台任务和跨端回调。
   核对 `tests/e2e/WEB-PAGES.md`、组件预览全部变体、桌面窗口、帮助与知识库、服务端注册表和契约。
   每个遗漏功能或自动清单外源码均补入 `scenarios`，关联其调用方或注册文件，在步骤中写明缺失位置。
3. 仅编辑 `plan.json` 的 `scenarios` 数组。每种前提、动作和结果各一项。每项包含唯一的 `id`、
   `scope`（web、desktop、native、server）、`steps`（入口、角色、数据、状态、操作序列）、
   `outcome`（可验证结果）及 `targets`（从 `ids` 复制本路径实际覆盖的标识）。
   每个运行目标须关联对应端的用例。同一共享组件在 Web 与桌面使用时，两端分别建项。
   同一流程的真实请求、原生调用与界面结果通过相同业务编号关联，各端独立验收。
4. 例如数据集 HTTP 请求需分别切换每种认证、方法、分页和请求体格式。实际组合签名认证、POST、游标，
   添加对象字段、切换数组、增删布尔值、改回 GET，检查隐藏值、布局、提交内容和重新打开后的值。
   对照每个条件分支检查“进入 → 改变 → 退出 → 再进入”。不能用父控件可见代替子项验收。

## 分端验证

- **Web**。从公开入口、登录、工作区、各菜单和深链进入，覆盖只读与可编辑状态、跨页流程、弹层堆叠、
  上传下载、空值与长内容、分页边界、异步通知和错误恢复。按 `tests/visual/README.md` 运行四组工作区巡检，
  再运行 `pnpm --filter @veriq/web test:polish:coverage`，对照 `form-inventory.md` 和窗口来源补测。
  执行 `pnpm --filter @veriq/web test:e2e` 及 `pnpm --filter @veriq/web exec playwright test --config playwright.interactions.config.ts`。
  分开标明模拟接口、真实浏览器与隔离服务联调。
- **服务端**。逐项比对 `contracts/openapi/v1/openapi.yaml`、真实路由、处理器、领域操作、数据存储与事件。
  包括无界面入口、CLI、MCP、Agent、Supervisor、Worker、任务调度和恢复。按契约用合法及非法输入直接调用，
  验证身份、工作区和权限、边界、分页、冲突、重复请求、取消和重试。核对持久化、回执和前端回显，
  拒绝请求须验证业务状态和成功回执未改变。在隔离环境按 `.github/workflows/rust-control.yml` 核对
  Cargo 工作区、特性组合、数据库、迁移及需单独执行的测试。逐条核对跳过项和平台限制。
- **桌面**。构建渲染器，运行 `pnpm --filter @veriq/desktop test:renderer`、`pnpm desktop:test` 与
  `node apps/desktop/scripts/generate-operations.mjs --check`。逐个触发桌面专有与复用视图、登录回调、
  多窗口、托盘、原生菜单、文件选择、录制、本机工具、Agent 模式、断连、重连、退出和恢复。
  从真实 WebView 经 IPC 到宿主、设备和云端，核对权限、事件顺序、取消与失败恢复。按支持的平台分别记录。
  模拟 IPC、Rust 单测和浏览器预览均不能代替真实宿主。使用已有设备服务，避免重复启动。
- **跨端**。运行根目录规定的构建、边界、格式、检查和回归命令。核对实际发现与执行的用例 ID、失败和跳过。
  构建 Web 和桌面渲染器后执行 `node tools/verify-guides.mjs`，按实际操作核对 Guide 和知识库，
  执行知识库双仓检查。精修时同步变更的操作说明、测试和页面清单。

## 证据与收尾

确定计划后执行 `node "$tool" seal "$run/plan.json"`，将返回摘要记为 `results.json` 的 `plan`。
`rows` 数组为每个自动 ID 和每个 `<scope>:case:<id>` 各保留一条本轮结果。每条填写
`id`、`status`（pass、fail、blocked、pending）、`mode`、`actual`（实测结论及报告内的精确定位）
和 `evidence`（相对结果文件的本地非空证据文件路径）。仅源码审阅使用 source，组件按实际运行端填写，
场景按 scope 填写。server 必须是真实服务，native 必须是真实宿主。留存脱敏的具体断言、前后状态、
请求结果、截图或录屏。禁止用空白报告、同一全局结论或脚本批量填充通过状态。

```sh
node "$tool" check "$run/plan.json" "$run/results.json" > "$run/gaps.json"
```

非零退出时先看错误，再看 `unlinked`（缺场景关联）、`pending`（缺有效结果）。源文件或清单改变时，
新建一轮并对照旧版复核差异，重验受影响的路径，禁止只替换摘要。核对原始证据中的版本、平台、环境与执行时间。
零退出仅说明已登记条目和证据文件通过结构检查，无法确定未知分支或证明证据内容。必须再用实际请求、事件、
可见控件和业务结果反查计划，将每个未匹配项加入下一轮。按主技能的完成条件出结论。
