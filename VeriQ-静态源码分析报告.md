# VeriQ 静态源码分析、架构重构方案与执行清单

审查日期为 2026-12-16。基线是 `dev` 分支的 `873c3440ab51fa39d2c0fa9be661b97c14c8cf24`，分析对象包含审查时工作区的修改和新增源码。部分证据来自尚未提交的 0041–0047 迁移及配套实现。下文行号对应这份工作区，复核时也可按函数名定位。已移动文件或超出当前文件范围的链接指向现有文件，标注的原行号供追溯。

## 先做什么

**本轮复核**　逐条对照了 [38–54](#expanded) 的入口、分支、写入点和反例，并与 01–37 的改造范围、任务依赖及回退条件交叉核对。17 条核心判断均有源码支撑，保留原编号和优先级，共 3 条 P1、14 条 P2。全篇 54 条问题对应 54 个主责任务，另有一次基线登记。先处理 [38 原件校验](#issue-38)、[49 录制尾部事件](#issue-49)和 [52 离线导出退避](#issue-52)。三项均可在登记基线后独立启动。

**影响实施顺序的修正**　录制器生成的小写资源键会先被创建入口拒绝，键生成只在 [T43](#t43) 修一次，再联验桌面发布、计划和数据集。脚本回执由 [T48](#t48) 独立写回，[T09](#t09) 只接管停机等待。撤销按记录年龄自动改终态的方案。录制草稿冲突时，[T49](#t49) 允许直接另存，避免把原稿保存成功设为先决条件。其余逐项判定见[复核索引](#review)和[交接表](#coverage)。本次只改报告，未运行项目代码、构建、测试或生成器，目标目录与待办均未实施。

建议先处理三件事。**让已完成的执行记录保持可信，确保敏感信息按预期脱敏，让失败或中断后的重试有明确边界。** 其中最值得一起修改的是手动重试、归档和通知。它们围绕同一次运行作决定，目前分别依据不同的状态。

**重构主张**　保留当前进程、工作区和数据库边界。优先修复已有行为分歧，把同一决定交给一个模块，再迁移调用者。建议只新增一个供多个服务端 crate 共用的审计写入库，其余改造在现有包内完成。所有新路径和接口都是提案，本次只更新报告。

| 想解决的问题 | 阅读入口 |
| --- | --- |
| 为什么需要改，现有证据在哪里 | 第一至十章的 01–54，每条均有文件和行号。直接看[新增证据](#expanded)或[新增迁移对照](#expanded-migration) |
| 重构后文件放哪，哪些保留 | [十一、目标目录树](#target-tree) |
| 模块如何依赖，谁有权作决定 | [十二、模块职责和技术架构](#architecture) |
| 从哪个文件、哪个函数开始拆 | [十三、服务端与数据库](#server-migration) · [十四、Web 与桌面](#ui-migration) · [十五、执行链与交付](#runtime-migration) |
| 先做什么，何时能切换，失败如何处理 | [十六、实施阶段与验收](#rollout) |
| 直接领取任务，查看前置、文件、风险、验收和回退 | [十七、按依赖排序的执行清单](#tasks) · [任务交接与覆盖核对](#coverage) |

| 改进目标 | 优先阅读 | 可以据此验收的结果 |
| --- | --- | --- |
| 证据能安全保存，也能按期清理 | 01、02、03 | 受保护内容不能进入待上传的 Trace。已清理的快照不妨碍元数据过期。凭据文件在两类系统上都有权限检查 |
| 一次执行的状态能收敛 | 04、05、06、07 | 没有因重试而永远排队的后继任务。归档后无法重新打开原运行。执行中不报通过 |
| 发布和停机可恢复 | 08、09 | 迁移中断后可识别准确进度。标准停止信号能让请求和后台作业有序退出 |
| 测试结论和诊断可复核 | 10、11、12 | 清理不改写耗时。准备步骤失败不会归到主步骤。观察结果不随读取时机翻转 |
| 提交行为和权限可预期 | 13、14 | 丢失回执后可以安全重试。表单只提供当前身份有权执行的操作 |
| 降低与历史数据量相关的开销 | 15、16、17 | 活动任务查询使用匹配索引。空闲通知流减少重复聚合。打开选择器只读必要数据 |
| 让目录、包依赖与检查入口吻合 | 18、19、20 | 安装依赖能覆盖真实运行入口。测试按所属模块被发现。无关目录不影响源码检查 |
| 让构建和交付内容可预测 | 21、22、36 | 共享入口来源一致，运行包不包含无关测试，迁移与灾备测试建库采用同一份有序清单 |
| 限定服务端模块的职责 | 23、24、25、26 | 迁移只初始化数据库，事务归属清楚，授权标识独立于日志，审计记录语义不丢失 |
| 让跨端约定与实际行为一致 | 27、28、29、30 | 可保存的排序能查询，桌面类型能反映通道限制，回执和引擎标识在各端可核对 |
| 对齐需求原件、定位与缺陷显示 | 38、39、40、41、42 | 原件在三个入口校验一致，位置能反查，摘录保留解析顺序，同页历史可复用，改工单号不丢复测 |
| 避免资源发布和数据集校验的无效工作 | 43、44、45 | 已发布的同一候选不重复入队，字段限制一致，托管编辑器只收集所需的首批 V1 数据集诊断 |
| 让预览位置与真实附件请求能被接口表达 | 53、54 | 稀疏原文可按行号关联，内联与分块引用都有明确声明，文件名可往返 |
| 让 Skill 版本、默认选择和回执可管理 | 46、47、48 | 用户能区分整项和版本操作，失效的默认值可移除，执行记录可独立收尾 |
| 保留桌面编辑结果和离线执行状态 | 49、50、51、52 | 正常关闭等草稿确认，失效数据源可重建，取消资格随阶段变化，导出遇容量错误按尝试退避 |
| 降低共享视图和业务实现的耦合 | 31、32、33、34、35、37 | 证据操作不依赖浏览顺序，报告能跟踪重试，结算、统计、控件和诊断各有明确边界 |

**证据范围**　只使用实现文件、可执行构建配置、数据库迁移和测试源码。不借用产品需求、知识库、项目规范、工作流或外部资料。本报告所有结论均按静态证据给出。文中的例子是从分支条件推导的场景，验收项是修复后的检查目标。没有用运行输出、真实用户数据或性能测量作论据。

**优先级**　P1 涉及错误结论、敏感数据处置、重复执行、任务阻塞或数据生命周期失效。P2 涉及特定条件下的可用性、性能、操作反馈和维护风险。P3 涉及工程检查覆盖。排序是本次审查的建议，未估算线上发生概率或损失。

## 从源码看系统边界

| 路径 | 实际承担的职责 | 这次审查关注的连接点 |
| --- | --- | --- |
| [apps/server](apps/server/src/lib.rs#L8)、[crates/server/control](crates/server/control/src/lib.rs#L256)、[crates/server/plans](crates/server/plans/src/lib.rs#L294) | HTTP 入口、后台角色、数据库事务、计划入队和串行推进 | 同一运行的写入和读取跨越多个模块 |
| [apps/cli](apps/cli/src/main.rs#L307)、[apps/mcp](apps/mcp/src/main.rs#L38) | CLI 调用服务和本地进程，MCP 调用领域操作 | Web 页面之外还有独立入口，状态校验必须放在共用操作内 |
| [crates/runtime/agent](crates/runtime/agent/src/lib.rs#L319)、[apps/supervisor](apps/supervisor/src/supervisor.rs)、[packages/runner-worker](packages/runner-worker/src/execution.ts#L92) | Agent 管理任务与本地日志，Supervisor 管理执行进程，Worker 驱动浏览器 | 任务身份、终止、结果和证据跨进程传递 |
| [packages/compiler](packages/compiler/src/validate.ts#L964)、[packages/runner-sdk](packages/runner-sdk/src/register-case.ts#L418) | 编译用例，执行准备、主流程和清理 | 执行摘要要能准确对应原始步骤 |
| [apps/web](apps/web/src/app/ConsoleApp.tsx#L317)、[apps/desktop](apps/desktop/package.json#L30)、[packages/ui](packages/ui/package.json) | Web 页面、桌面宿主及渲染层、共享组件 | Web 同时向桌面导出业务视图，两端构建入口覆盖范围不同 |

**本轮复核范围**　从[资产命令分派](crates/server/assets/src/lib.rs#L232)回查需求、复测和不同下载入口，从[资源发布](crates/server/control/src/resources/publication.rs#L15)追到编辑器和托管编译，从[工作区 Skill](crates/server/control/src/skills.rs#L327)追到默认配置、会话和脚本回执。桌面侧分别追踪[录制子进程](apps/desktop/recorder/main.mjs#L8)、[临时表](apps/desktop/src-tauri/src/recording/choices.rs#L73)和[离线协调器](crates/runtime/agent/src/lib.rs#L246)。这几条链上的复用与职责分配见 [15.5](#expanded-migration)。同一入口在不同分支出现时，按导致差异的判断或写入点归并。

下文用 **运行** 表示一条 `runs` 记录，**任务** 表示其中一条 `jobs` 记录，**尝试** 表示一次 `attempts` 执行。`fence` 是任务的尝试代次，重试被领取后递增。理解这三层关系有助于区分历史结果和当前状态。

## 一、安全与证据保留

<a id="issue-01"></a>

### 01 · P1　归档完成的 Git 快照会挡住过期清理

**证据**　[0043_analysis/up.sql 第 1–15 行](database/mysql/migrations/0043_analysis/up.sql#L1) 中，`repository_snapshots.source_id` 外键引用 `attempt_sources.id`，没有级联删除。[归档逻辑](crates/server/control/src/reports/document.rs#L220) 删除目录后只更新 `cleaned_at`。而 [expire](crates/server/control/src/evidence/observations.rs#L18) 只排除仍有 **未清理** 快照的来源，随后直接删除来源行。

**为什么要改**　目录已删并不解除外键引用。某条 Git 来源达到保留期限、符合关闭及证据状态条件、快照已有清理时间时，它会进入待删集合，仍被子行引用。删除会触发外键拒绝。[tables::cleanup](crates/server/control/src/tables.rs#L213) 又把证据、数据读取记录、预览样本和编辑器查询的清理放在同一事务中。遇错提前返回会跳过后续清理，同一行还可能再次进入下一批。

**怎么改**　先隔离清理失败，再决定元数据策略。[0042](database/mysql/migrations/0042_attempt_sources/up.sql#L9) 允许 evidence 为空，[文档评分](crates/server/control/src/reports/document.rs#L43) 用来源数和有效载荷分别计算 expected、found。保留空壳与删除整行会改变新文档的评分口径，不能默认两者等价。允许删除时，按稳定顺序小批锁定来源并复核尝试、保留期和快照状态，在同一事务内先删已清理的子行，再删对应父行。需要长期保留审计时，将审计所需的最少信息独立保存，或保留父子记录并清空允许过期的载荷。将来源清理、dataset_reads 与 database_observations 的过期清理、预览与编辑器清理分成三个独立提交和报错的步骤。保持外键和未清理快照的保护。

**验收**　同时放入无快照、已清理、未清理、尚未关闭四类来源。重复清理后，只有合格对象过期。模拟单批失败，编辑器过期记录仍能清理，未清理快照与关联记录完整。

<a id="issue-02"></a>

### 02 · P1　SDK 和 Worker 对动态 JSON 键的脱敏不一致

**证据**　[register-case.ts 第 194–199、231–234 行](packages/runner-sdk/src/register-case.ts#L194) 将所示路径的保护值同时登记给两端。[pin](packages/runner-sdk/src/register-case.ts#L305)另有只在 SDK 登记的路径，以下反例只讨论两端都已登记的值。[SDK 的 EvidencePolicy](packages/runner-sdk/src/evidence.ts#L51) 检查键名是否包含保护值，命中后遮蔽整个动态对象。[Worker 的 Capture.clean](packages/runner-worker/src/capture.ts#L63) 对字符串值做替换，键名却只调用 `this.values.has(k)`。[publish](packages/runner-worker/src/capture.ts#L83) 将结果写入可交付的 Trace 包。

**为什么要改**　设已登记的合成值为 `sample-42`。普通字段值中的这段文字会被替换，键名 `marker-sample-42-revision` 却不等于该值，仍可保留在 JSON 资源里。多个键被统一替换成相同占位符时也可能覆盖彼此。这个问题仅针对[允许录制的执行路径](packages/runner-worker/src/execution.ts#L65)，无法据此推断已经发生真实泄露。

**怎么改**　提取不依赖浏览器的动态 JSON 脱敏函数，统一已登记字符串及其编码变体的匹配，重叠值按长串优先。保留两端各自的值提取和 [storageState 处理](packages/runner-worker/src/capture.ts#L22)。动态对象的键命中时遮蔽整个对象或省略该资源。协议固定字段按白名单保留，避免损坏事件结构。[解析与清洗](packages/runner-worker/src/capture.ts#L98)分开处理异常，清洗失败不能回退为普通文本继续发出。无法保证 Trace 安全完整时按[已有整包缺失分支](packages/runner-worker/src/execution.ts#L114)处理。

**验收**　在[现有录制测试](packages/runner-worker/tests/capture.test.ts#L10)中增加嵌套键、复合键、编码值、重叠值及多个命中键。检查实际交付包内所有有关文本条目，同时确认普通业务值和固定协议字段仍可读。

<a id="issue-03"></a>

### 03 · P2　CLI 在 Windows 读取员工凭据时缺少与设备凭据对等的文件检查

**证据**　[员工凭据读取](apps/cli/src/main.rs)（原第 440 行） 把所有者和权限校验放在 `cfg(unix)` 内，之后直接读取文件构造请求。[设备凭据读取](apps/cli/src/enroll.rs#L155) 在 Windows 还调用 [private_path](crates/platform/native/src/windows/account.rs#L94)，检查文件类型、重解析点、所有者和访问控制列表。

**为什么要改**　同一 CLI 对两种凭据文件采用不同的本地保护标准。Windows 用户误将员工凭据放到权限过宽的位置时，该入口不会像设备入口一样拒绝。服务端仍会校验令牌，源码也不能证明现有文件权限已经配置错误。

**怎么改**　统一私有凭据文件读取入口。Windows [已有函数](crates/platform/native/src/windows/account.rs#L94)通过路径读取安全信息，只复用其判定规则，补齐句柄上的所有者、访问控制及重解析点检查。Unix 保留所有者及权限限制。对已打开的同一文件句柄校验并读取，限制大小，分别保留员工和设备令牌的格式规则。失败时明确提示修复文件访问权限，不打印令牌。

**验收**　在各目标平台使用合成文件覆盖私有文件、非本人所有、权限过宽及链接路径。首次校验失败时不发请求。登出时若远端已撤销，单独报告本地清理结果。正常员工令牌和设备令牌仍可使用。

## 二、技术架构与状态一致性

<a id="issue-04"></a>

### 04 · P1　串行计划重试已通过的前驱后，后继任务可能一直排队

**证据**　[计划创建与串行标志](crates/server/plans/src/lib.rs#L224)、[任务初始化](crates/server/plans/src/lib.rs#L329)、[调度推进](crates/server/plans/src/lib.rs#L410)、[手动重试](crates/server/control/src/jobs.rs#L125)、[领取条件](crates/server/control/src/runtime.rs#L396)。这里限定为 `plan_runs.sequential=1`。[控制台新建计划](crates/server/control/src/console_plans.rs#L205) 当前写入 0，另一个[计划入口](crates/server/control/src/auth.rs)（原第 522 行）支持串行计划。

**为什么要改**　下列单线程操作顺序就能产生矛盾，无需依赖并发时机。

| 时点 | 前驱 A | 后继 B | 调度结果 |
| --- | --- | --- | --- |
| 首次完成后 | 通过且已释放 | WAITING | 调度器把 B 推进到 QUEUED |
| B 尚未领取 | 手动重试 A | QUEUED | 重试校验没有检查后继进度 |
| A 的新尝试最终失败 | CLOSED，最新代次失败 | QUEUED | 领取要求前驱最新代次通过，推进逻辑只处理 WAITING |

这时 B 既不满足领取条件，也不在正常跳过逻辑的候选集中。除非再有人工操作，运行无法按上述路径自行结束。

**怎么改**　将重试判断和串行推进放在同一个计划领域模块。按统一顺序锁定运行及相关任务，重新读取代次和后继状态。任一后继已离开 WAITING 时拒绝原地重试，提示有权限者按当前配置重新提交，沿用已有触发入口。对已有卡住记录单独核对，从未开始且前驱失败的后继才可按明确策略跳过，保留全部尝试与证据。

**验收**　扩展[串行计划测试](crates/server/plans/tests/mysql.rs#L66)，覆盖推进前后重试、推进与重试并发、后继已启动三种顺序。最终不存在因前驱已失败而永久不可领取的 QUEUED 任务。

<a id="issue-05"></a>

### 05 · P1　已归档运行仍可原地重试，新快照无法再次进入常规清理

**证据**　[重试入口](crates/server/control/src/jobs.rs#L148) 检查已关闭、已释放、未取消及发布版本，没有检查 `run_archives`。[激活路径](crates/server/control/src/runtime.rs#L138) 可继续[保存 Git 快照](crates/server/control/src/evidence/attempts.rs#L79)。[手动归档](crates/server/control/src/reports/document.rs#L119) 只将 FAILED 重置成 QUEUED。[清理与自动归档](crates/server/control/src/reports/document.rs#L220) 分别只接收排队或超时清理项、从未建立归档记录的运行。

**为什么要改**　一个已归档的已发布任务仍满足其他重试条件时，原运行可同时处于 ARCHIVED 和任务 QUEUED。若新尝试启用了 Git 采集，新增快照可以保留下来。再次提交归档即使[返回 accepted](crates/server/control/src/reports/document.rs#L161)，旧记录仍为 ARCHIVED，常规清理不会重新领取。

**怎么改**　利用现有运行锁封闭缺口。[手动分析](crates/server/control/src/providers/assistant/tasks.rs#L83)已有运行共享锁、请求键复查和归档排除。[自动生成文档后建分析任务](crates/server/control/src/reports/document.rs#L268)还会检查失败结果、配置、权限和提供方，但缺少归档排除。手动归档也不要求先有文档。应当允许生成缺失的文档，在插入会话前另查归档，拒绝新增分析。先锁同一运行，再检查归档及任务状态。进入归档流程后禁止原地重试，允许从原配置创建新运行。清理前再次检查是否仍有活动任务。对历史异常记录先盘点，再逐条验证无活动执行、分析或保留要求后修复。

**验收**　覆盖归档后重试、归档与重试同时提交、清理失败重入和重复归档。重复归档不重复建行，POST 沿用 accepted，实际状态从 [GET document 的 archive 字段](crates/server/control/src/reports/document.rs#L205)读取。新运行与旧运行的证据独立。

<a id="issue-06"></a>

### 06 · P2　一个暂不可归档的运行会阻挡同轮其他报告生成

**证据**　[document::poll](crates/server/control/src/reports/document.rs#L245) 在首版文档超过期限的候选中按运行 ID 升序取一条，候选 SQL 检查 SETTLED，却未排除活动的分析任务。[queue_archive](crates/server/control/src/reports/document.rs#L120) 又排除 QUEUED、ANALYZING、FOLLOWING，判断失败经 `?` 提前返回。[自动报告查询](crates/server/control/src/reports/document.rs#L264) 位于之后。[外层 Worker](crates/server/control/src/maintenance.rs#L504) 记录告警后继续其他工作。

**为什么要改**　启用自动归档时，符合期限且 ID 最小的可锁运行只要仍有活动分析，就可能每轮都被选中再拒绝。后续可归档运行以及本轮本来可以生成的其他报告都被延后。阻塞范围是该轮报告处理，不能推断整个 Worker 停止。

**怎么改**　抽取候选查询和事务复核共用的可归档条件。将归档和报告生成分成独立短事务。遇到候选刚变为忙碌时跳过或有限退避，继续处理报告。保留写入前的最终复核与真正数据库错误的告警。

**验收**　准备三条运行，第一条到期但正在分析，第二条符合归档条件，第三条待生成报告。后两条均能推进，首条在分析结束后再归档。

<a id="issue-07"></a>

### 07 · P1　已投递的完成通知会在重试期间显示通过

**证据**　[通知入箱](crates/server/control/src/notifications.rs#L23) 只在任务结束后投递 RUN_FINISHED，并按运行去重。[读取通知](crates/server/control/src/notifications.rs#L96) 时重新计算最新尝试结果。[结果表达式](crates/server/control/src/console_plans.rs#L595) 的兜底分支为 PASSED。[报告接口](crates/server/control/src/reports.rs#L45) 则只在 FINISHED 时返回结果。

**为什么要改**　单任务计划先失败并产生完成通知。手动重试[被领取](crates/server/control/src/runtime.rs#L499)后，任务已指向新的尝试，结果字段[允许为空](database/mysql/migrations/0001_initial/up.sql#L195)。在未取消、未跳过的情况下，新的尝试尚无结果，却能落入 PASSED。此时报告仍为 RUNNING。[通知修订标记](crates/server/control/src/notifications.rs#L135) 也没有包含运行状态和结果，读取者不一定及时收到纠正。

**怎么改**　沿用当前动态读取的做法，统一运行状态和最终结果计算。对未结束的运行暂时隐藏完成通知，在列表、详情、计数和批量已读中使用同一范围。再次结束时恢复同一通知，并把终态及结果变化纳入修订标记。这是与现有去重方式相容的展示选择。复用原 sequence_no 不会形成一次新投递，不能承诺再次弹窗。首次投递时间仍为 occurredAt。

**验收**　沿用[自动重试结束后检查通知的场景](tests/integration/runtime/managed-case.mjs#L585)，新增关闭自动重试的手动场景。[自动重试](crates/server/control/src/runtime.rs#L1062)直接排队，单靠原场景不能构造已投递后重新打开。先读取失败通知，再手动重试，分别在排队、领取、执行、结束时核对通知和报告。重试成功且此前失败时，终态应按现有规则显示 UNSTABLE。

<a id="issue-08"></a>

### 08 · P2　迁移结构已经生效、版本还没登记时，重启可能无法继续

**证据**　[迁移器](crates/server/control/src/maintenance.rs#L162) 使用数据库锁，并对已登记的版本校验摘要。[第 194–207 行](crates/server/control/src/maintenance.rs#L194) 先执行整版 SQL，后单独插入版本记录。[0047](database/mysql/migrations/0047_assistant_notifications/up.sql#L2) 删除旧 CHECK 并新增字段、唯一键和约束。[0035](database/mysql/migrations/0035_worker_isolation/up.sql#L1) 包含针对两张表的两条 ALTER。

**为什么要改**　数据库锁能防止两个迁移器同时执行，但不能把 MySQL 的 DDL 和之后的版本登记变成同一个原子操作。若 0047 的结构变更成功后连接中断，下一次仍会执行删除已不存在的旧约束、添加已存在的字段。0035 还可能停在两张表之间。

**怎么改**　保留既有迁移文件和摘要。在迁移器中为非幂等步骤增加明确的前置、完成和异常状态识别，核对列类型、位置、默认值、索引、约束及需要迁移的数据。只有账本为连续且摘要正确的前缀、下一版完整匹配预期完成状态时才能补登记。0047 是单条复合 ALTER，不分拆或猜测子句进度。部分完成时仅执行可证明安全的剩余步骤，未知差异停止并给出具体诊断。新迁移按可恢复步骤设计。

**验收**　在隔离库分别模拟第一条 ALTER 完成后中断、整版 DDL 完成但未登记，以及同名异构字段。前两种恢复后的结构和版本记录应与全新安装一致，第三种必须明确拒绝。禁止通过忽略所有重复字段错误来恢复。

<a id="issue-09"></a>

### 09 · P2　独立部署的停止信号与服务端优雅退出路径不匹配

**证据**　[启动脚本](deploy/standalone/start.sh#L34) 的 shutdown 对四个角色发送 SIGTERM。[HTTP 服务](crates/server/control/src/lib.rs#L316) 的优雅退出只等待 `ctrl_c()`。[其他三个角色](apps/server/src/lib.rs#L8) 在常驻循环中没有停止分支。[通知流](crates/server/control/src/notifications.rs#L357) 也没有停机条件。清点时须包括 jobs、reports 的流、[助手响应](crates/server/control/src/providers/assistant/turns.rs#L301)、[独立分析任务](crates/server/control/src/providers/assistant/tasks.rs#L309)、[员工任务](crates/server/control/src/employees.rs#L434)和[遥测导出](crates/server/control/src/otlp.rs#L73)。

**为什么要改**　走这条 Unix 停止路径时，应用不能依靠当前 Ctrl+C 分支停止接单并等待在途请求完成。即便接上 SIGTERM，持续推送的长连接也需要主动收尾。中断后的操作可能需要回执重放或等待租约到期，源码不足以认定已经发生数据丢失。

**怎么改**　在服务进程入口统一监听适用平台的退出信号。先退出就绪状态，停止领取新任务，通知长连接结束，再给在途请求和后台任务有限的完成时间。超时后保留可恢复状态，避免把未确认完成的工作标成成功。保存业务任务的完成句柄，响应流结束不等于模型结算结束。对照 [独立调用](crates/server/intelligence/src/lib.rs#L123)及[沙箱清理](crates/server/control/src/skills/sandbox.rs#L101)分别收尾，遥测仅在剩余时间内清空。

**验收**　分别在空闲、长连接、数据库写入、编译及模型调用时发出正常停止信号。检查新任务停止进入、进程按时退出、重启后回执不重复且未完成工作可恢复。

## 三、代码实现与结果正确性

<a id="issue-10"></a>

### 10 · P1　证据清理改变了历史执行的结束时间和耗时

**证据**　[attempts 表定义](database/mysql/migrations/0001_initial/up.sql#L181) 的 `updated_at` 随行更新自动改变。[清理逻辑](crates/server/control/src/retention.rs#L151) 先将证据改为 RETIRING，再[改为 RETIRED](crates/server/control/src/retention.rs#L180)。[报告接口](crates/server/control/src/reports.rs#L308) 将关闭尝试的 `updated_at` 作为 `finishedAt`。[Web](apps/web/src/features/reports/ReportPage.tsx#L1677) 用它减去激活时间，[报告文档](crates/server/control/src/reports/document.rs#L38) 用它减去创建时间。

**为什么要改**　一次几秒钟的执行若在数天后清理，动态报告可能计算出数天的耗时。清理后重新生成的报告也会受到影响，之前已经保存的文档内容不会因此自动改写。两处耗时的起点也不同，读者无法直接比较。

**怎么改**　新增允许为空的 `closed_at`，在首次进入 CLOSED 的事务中写入一次。覆盖[正常完成](crates/server/control/src/runtime.rs#L1052)、[停止与异常关闭](crates/server/control/src/runtime.rs#L915)、[人工确认](crates/server/control/src/runtime.rs#L1197)和[调度超时](crates/server/control/src/maintenance.rs#L405)。旧数据只从可验证的关闭事件或对应回执回填，无法还原时标为未知。将执行耗时和含排队或准备的总耗时按各自起点明确命名。

**验收**　扩展[现有保留期测试](tests/integration/distributed/retention.mjs#L18)，由 [retention.sh](tests/integration/distributed/retention.sh#L30) 传入工作区与运行标识，额外读报告用例及文档版本。原脚本只查单次尝试的回执与证据，不能断言 finishedAt。记录合格尝试清理前、清理中、清理后和重复提交后的结束时间与耗时。清理可以改变证据状态、行更新时间与新生成文档的证据评分，不应改变关闭时间。旧记录的未知耗时不能被展示成零。

<a id="issue-11"></a>

### 11 · P1　执行时间线可能把准备步骤的失败标到主步骤上

**证据**　[编译器](packages/compiler/src/validate.ts#L964) 分别构造准备、主步骤和清理分支。[SDK](packages/runner-sdk/src/register-case.ts#L259) 把执行结果追加到同一数组，先执行[准备阶段](packages/runner-sdk/src/register-case.ts#L417)，最后可能执行[条件清理](packages/runner-sdk/src/register-case.ts#L453)。[托管运行摘要](packages/runner-sdk/src/managed.mjs#L77) 只保留执行顺序、状态、耗时和断言结果。

**为什么要改**　[时间线](crates/server/control/src/reports/timeline.rs#L20) 按实际执行顺序生成 `step_1` 等序号，而[展示信息](crates/server/control/src/reports/timeline.rs#L87) 只遍历原文 `document.steps` 生成同名序号。[Web](apps/web/src/features/reports/DiagnosticAttemptEvents.tsx#L199) 据此关联动作。若准备阶段先执行 goto 并失败，原文第一个主步骤是 click，第一条失败事件就可能被标为 click。断言也有类似缺口，展示代码读取 `step.assertions`，编译器读取[前置](packages/compiler/src/validate.ts#L687)和[后置](packages/compiler/src/validate.ts#L763)断言。

**怎么改**　先停止按原文位置猜配。[编译器](packages/compiler/src/validate.ts#L636)已给断言及[步骤](packages/compiler/src/validate.ts#L816)写入 wireId。[发布](crates/server/control/src/resources/execution.rs#L34)和[试跑](crates/server/control/src/resources/trials.rs#L58)已冻结计划。从这一版本的树派生有界数字引用，保留原摘要，服务端校验后再从计划解析阶段、分支、嵌套和断言位置。不加映射表、不重编历史发布。不要把原始变量、断言内容或自由文本带入公共事件。旧事件无法唯一定位时只显示序号。

**验收**　用[生命周期测试已有的准备失败及清理场景](packages/runner-sdk/tests/lifecycle.test.ts#L319)核对每条事件的阶段、动作和断言。覆盖主步骤跳过、多个清理分支和嵌套步骤，并核对脱敏后的内容。

<a id="issue-12"></a>

### 12 · P1　网络观察窗口的判定会随读取结果的时机变化

**证据**　[armObserver](packages/runner-sdk/src/observers/network.ts#L200) 分别计算超时截止点与固定窗口结束点。[finalize](packages/runner-sdk/src/observers/network.ts#L317) 在有 `expectedCount` 时跳过首请求等待，然后先判断窗口是否结束，再检查是否超时。[调用方](packages/runner-sdk/src/execute-step.ts#L286) 在动作和部分断言完成后才依次读取结果。

**为什么要改**　静态反例是期望 0 次请求、观察超时 50 毫秒、固定窗口 200 毫秒，且期间没有匹配请求、外层时限更长。在第 60 毫秒读取，窗口未结束而超时已到，会返回 NETWORK_TIMEOUT。在第 220 毫秒读取，先命中窗口已结束，随后计数相等，可以通过。被观察的网络行为完全相同。

**怎么改**　用绝对时间比较完成条件和截止点。若固定窗口晚于有效截止点，不能证明整段窗口均符合条件，应一致失败。若窗口按时完成，允许稍后读取结果。配置阶段可提前提示明显冲突，运行时仍须考虑外层剩余时限。明确恰好相等时的规则，并保留取消优先级。

**验收**　在[网络观察测试](packages/runner-sdk/tests/network.test.ts#L140)中用可控时钟覆盖窗口早于、等于、晚于截止点三组配置，分别提前和延迟读取。加入零次、一次、边界请求、取消及多个观察器顺序读取。

<a id="issue-13"></a>

### 13 · P1　请求已提交但响应丢失后，Web 会丢失原操作的幂等键

**证据**　两条写入路径存在同一类问题。

| 路径 | 客户端保存方式 | 服务端行为 |
| --- | --- | --- |
| 计划触发 | [单个 triggerKey](apps/web/src/features/runs/ExecutionPlansPage.tsx#L603) 在[切换计划时被替换，成功时清空](apps/web/src/features/runs/ExecutionPlansPage.tsx#L671) | [按键复用运行](crates/server/control/src/console_plans.rs#L305)，QUEUE 策略允许不同键再次入队 |
| 工作区创建、改名 | [创建表单](apps/web/src/features/workspaces/WorkspaceControls.tsx#L37)和[改名适配器](apps/web/src/features/workspaces/adapters.ts#L35) 没有保存请求标识。[转换函数](apps/web/src/transport/control.ts#L12) 每次给缺少 requestId 的输入创建新对象 | [组织服务](crates/server/control/src/organization.rs#L106) 按用户和请求键复用回执，换键后重新检查目录键或版本 |

**为什么要改**　计划 A 已入队但响应丢失，用户成功触发 B，再重试 A，A 就会使用新键，可能产生第二个运行。工作区创建或改名已成功但回执丢失时，直接重交原表单可能得到重复目录键或版本冲突。用户无法分辨第一次是否生效。[现有服务端测试](tests/integration/server/workspaces.mjs#L34) 已明确区分同键重试和换键提交。

**怎么改**　由发起操作的界面创建并持有标识。[计划触发](crates/server/control/src/console_plans.rs#L269)发送空对象和 Idempotency-Key，摘要不含 revision。回放仍要通过计划启用、当前权限及原设备资格检查。版本改变时要先核对并重新确认，不能自动换键或自动补发。失败原因不确定时保留原键，点击“重试本次”复用。修改内容或明确“再次执行”才创建新键。跨刷新恢复只保存有期限的必要标识，不保存敏感正文。已有服务端权限复核及请求摘要检查应保留。

**验收**　分别模拟服务已提交、响应丢失、切换其他计划、返回重试和刷新恢复。A 只对应一个 runId。工作区改名只增加一次版本。显式再次执行产生新运行，换账号不会继承未决操作。

<a id="issue-14"></a>

### 14 · P2　计划页面允许部分用户打开必然无法提交的表单

**证据**　[权限配置](crates/server/control/src/policy.rs#L72) 允许将 edit 和 execute 分开配置。[页面](apps/web/src/features/runs/ExecutionPlansPage.tsx#L576) 分别取值，但[编辑与归档](apps/web/src/features/runs/ExecutionPlansPage.tsx#L766)、[创建及只读提示](apps/web/src/features/runs/ExecutionPlansPage.tsx)（原第 872 行） 只看 canEdit。[服务端保存](crates/server/control/src/console_plans.rs#L143)和[归档](crates/server/control/src/console_plans.rs#L575)要求两项同时成立，预览和触发只要求 execute。

**为什么要改**　具备 view、edit 而缺少 execute 的用户可以填写计划，提交时会被拒绝。反过来，[默认 EXECUTOR](database/mysql/migrations/0044_workspace_archives/up.sql#L19) 具有 execute 却没有 edit，可以看到触发操作和只读提示。服务端仍在拒绝未授权写入。同页另有两处无效输入。[浏览器选择](apps/web/src/features/runs/ExecutionPlansPage.tsx#L67)提供三种浏览器，[服务端计划展开](crates/server/assets/src/execution/suite.rs#L87)只接受单项 chromium。[令牌签发](apps/web/src/features/runs/ExecutionPlansPage.tsx)（原第 2012 行）允许 MAINTENANCE，[服务端](crates/server/control/src/service_accounts.rs#L203)只接收 EXECUTION 或 RUNTIME_ENROLLMENT。

**怎么改**　按操作定义能力。创建、编辑和归档要求未归档工作区且同时具备 edit、execute。预览和触发使用 execute，并按目标计划状态继续收紧。按钮、表单入口、深链接和提示复用相同的能力判断。服务账号管理与计划编辑分开，按 [manage_workspace](crates/server/control/src/service_accounts.rs#L127) 展示管理能力，执行令牌另需 [execute](crates/server/control/src/plan_tokens.rs#L29)。服务端仍以提交时的有效权限为准。

**验收**　覆盖两项权限的四种组合、归档工作区及表单打开后被撤权。无权限者不会被引导填写不可交的表单，直接提交仍被拒绝且业务记录不变。

## 四、性能与资源使用

<a id="issue-15"></a>

### 15 · P2　Agent 高频查询活动任务，现有索引无法覆盖完整活动集合

**证据**　[Agent 定时器](crates/runtime/agent/src/lib.rs#L430) 的间隔为 200 毫秒。在没有走[空日志退避分支](crates/runtime/agent/src/lib.rs#L319)的正常轮次里，[supervise](crates/runtime/agent/src/lib.rs#L271) 和容量统计各读取一次 [Journal::active](crates/runtime/agent/src/journal.rs#L203)。查询条件是 `phase != 'CLOSED'`，按 slot 排序。[关闭操作](crates/runtime/agent/src/journal.rs#L256) 更新状态并保留历史行。

**为什么要改**　[现有唯一索引](database/sqlite/runtime/migrations/0003_slot_release/state.sql#L3) 还要求 `released=0`，无法覆盖已释放槽位但仍在 SETTLING 的记录。[清理索引](database/sqlite/runtime/migrations/0005_local_cleanup/state.sql#L6) 又只包含 CLOSED。查询缺少一个与过滤、排序同时匹配的索引。历史记录会积累，活动数量不变时仍有扫描大量无关记录的风险。具体执行计划和耗时不能靠静态分析确定。

**怎么改**　先用 [active 的完整关联查询](crates/runtime/agent/src/journal.rs#L203) 做基线，在隔离副本确认可解释的净收益后才新增一版 SQLite 迁移，在 `attempt_journal(slot)` 上建立条件为 `phase != 'CLOSED'` 的非唯一部分索引，保留已有槽位唯一约束。同步更新[迁移版本上限及加载入口](crates/runtime/agent/src/journal.rs#L86)。[supervise](crates/runtime/agent/src/lib.rs#L271)与[后续容量读取](crates/runtime/agent/src/lib.rs#L333)之间可能改变状态，保留两次读取。

**验收**　使用同一槽位上一个 RUNNING 和一个已释放的 SETTLING 记录，逐步增加 CLOSED 历史。核对返回集合、排序与升级结果，并在实际打包的 SQLite 上比较查询计划、读页数和写入成本。不得通过遗漏 SETTLING 来提速。

<a id="issue-16"></a>

### 16 · P2　空闲通知长连接也会持续执行投递查询和全范围聚合

**证据**　[通知流循环](crates/server/control/src/notifications.rs#L351) 每次等待两秒，再调用 [revision](crates/server/control/src/notifications.rs#L343)。它每轮开启事务、重新确认身份，执行 [deliver](crates/server/control/src/notifications.rs#L36) 和 [stats](crates/server/control/src/notifications.rs#L135)。前者锁定账号游标并从多个业务表查找待投递项，后者对可见通知进行计数和校验值聚合。

**为什么要改**　即使没有变化，比较修订标记之前也已经完成以上工作。N 条连接在持续消费且查询足够快时，大约每两秒会启动 N 轮检查，实际周期还包括查询耗时。候选投递的 LIMIT 100 并不限制统计查询的范围。同账号不同设备还会竞争同一游标。这里能确认重复工作，不能直接断定数据库已饱和。

**怎么改**　先记录每轮查询耗时、扫描行数和游标锁等待。用按账号合并的变更信号唤醒读取，配合低频、有抖动的兜底核对。把权限撤销、邀请到期、标题变化、重试结果和已读变化纳入失效来源。每个连接独立验证会话有效性，共享的只有失效信号，不缓存跨会话的授权内容。当前[浏览器](apps/web/src/features/notifications/InboxProvider.tsx#L151)已经通过 Web Locks 协调标签页。T16 不再增加第二层浏览器协调。若无法保证现有会话检查频率和跨实例更新时限，保留原轮询。

**验收**　对比相同连接数、不同历史规模下的空闲查询频率、锁等待和新消息延迟。确认撤权能及时断流，邀请到期可更新，同账号多端、重连和丢失信号后均能恢复，未读数保持一致。

<a id="issue-17"></a>

### 17 · P2　计划选择器逐页拉完整个目录，还允许勾选服务端会拒绝的设备

**证据**　[计划表单](apps/web/src/features/runs/ExecutionPlansPage.tsx#L608) 打开后调用 [runtimeApi.listAll](apps/web/src/features/runtimes/adapters.ts#L49)，按每页 100 条串行读至最后一页。[设备接口](crates/server/control/src/device_access.rs#L180) 每页分别查询总数和当页数据。[设备表](apps/web/src/features/runs/ExecutionPlansPage.tsx#L389) 主要按忙碌状态和数量限制禁用选择，而[服务端资格判断](crates/server/control/src/console_plans.rs#L124) 还要求已注册、受管理、允许凭据下发、引擎匹配且有访问权。

**为什么要改**　[计划只允许选 1–20 台设备](crates/server/control/src/console_plans.rs#L167)。假设有 1,001 个可见候选，数据稳定、无缓存且无重试，代码需要串行请求 11 页，至少产生 11 次计数和 11 次分页读取，最后才返回整个数组。通用目录中可见但不合格的设备仍可能选中，保存时才失败。相似问题也出现在[令牌的计划选择](apps/web/src/features/runs/ExecutionPlansPage.tsx)（原第 1488 行）和[已选名称回填](apps/web/src/features/runs/ExecutionPlansPage.tsx)（原第 1410 行）。

**怎么改**　提供按当前身份和计划用途筛选的轻量分页查询，服务端先应用资格条件，再搜索、稳定排序和分页。界面按需加载，跨页只持有已选 ID。用有数量上限的批量精确查询补齐已选名称，已失效项可移除且不返回已无权查看的详情。提交时仍在事务内重新核对资格。

**验收**　大目录冷启动只获取首屏。单份设备选择至多额外一次有界回填，令牌页按去重后的关联 ID 分批，不能假设整页只有 50 个。覆盖跨页选择、取消、搜索、超过上限及打开后撤权。候选数增大时，首屏请求数不应线性增加。

## 五、目录结构、依赖和工程规范

<a id="issue-18"></a>

### 18 · P2　Worker 运行时依赖 SDK 的物理目录，包声明和静态分析都看不到这条依赖

**证据**　[Worker 的托管执行分支](packages/runner-worker/src/execution.ts#L92) 通过 `new URL("../../runner-sdk/src/managed.mjs", import.meta.url).href` 加载相邻目录中的源码。[Worker 清单](packages/runner-worker/package.json#L7) 未声明 SDK，[SDK 导出](packages/runner-sdk/package.json#L19) 只公开主入口。[依赖检查器](scripts/check_ts_boundaries.mjs#L31) 只收集字符串字面量，无法解析该表达式。

**为什么要改**　按 Worker 声明的依赖安装、裁剪或重排目录，包管理器无法推导出托管执行需要 SDK 及其依赖。移动 SDK 内部文件也会影响另一个包。[当前打包清单](distribution/products.json#L15) 显式列出两包，[发布代码](distribution/release.mjs#L292) 还会加载托管入口，这能保护当前组合，不能由此认定现有正式包一定启动失败。

**怎么改**　把托管入口作为 SDK 的明确子路径导出，Worker 声明工作区依赖，继续只在托管分支延迟加载。同步处理[发布时目录铺设和去重](distribution/release.mjs#L239)以及[托管模块的 TypeScript 加载逻辑](packages/runner-sdk/src/managed.mjs#L1)。按 15.3 与 T22 一次切换布局，避免临时路径映射和二次迁移。

**验收**　从只安装 Worker 及其声明依赖的目录加载托管入口。再从独立发行目录通过真实 Worker 入口分别进入托管和普通模式。两者均不依赖开发仓库的相对位置，边界检查能识别这条依赖。

<a id="issue-19"></a>

### 19 · P3　Web 转换测试未被本包的分组单测入口发现

**证据**　[Web 单测入口](apps/web/package.json#L69) 使用 `tests/unit/*/*.ts`，因此匹配分组目录里的文件，却遗漏顶层的 [control.test.ts](apps/web/tests/unit/transport/control.test.ts)（原第 5 行）。后者由[桌面 test:tauri](apps/desktop/package.json#L35) 显式引入。[根 test 和 check](package.json#L13) 没有直接选 Web。桌面 check 调用的 [Web 桌面类型配置](apps/web/tsconfig.desktop.json#L9) 从 `src/desktop.ts` 开始，覆盖范围与[完整 Web 配置](apps/web/tsconfig.json#L15)不同。

**为什么要改**　改动 Web 请求转换后，只执行 Web 自己的单测或根默认测试，可能遗漏与改动最相关的断言。完整 Web 类型检查也不能由桌面导出检查替代。此处指出的是入口覆盖缺口，现有测试仍有其他运行入口。

**怎么改**　将 control.test.ts 移到已有的 unit/transport 分组，保留旧的分组发现方式，让根入口显式组合 Web 类型检查与可独立运行的单测。需要浏览器、监听端口或原生宿主的用例单列。桌面只保留需要跨端验证的契约，不再依赖手写跨目录路径来弥补遗漏。具体路径与过渡期安排见 15.4。

**验收**　对比改动前后的测试名称及所属入口。Web 单测应直接发现 control.test.ts，已有分组用例不减少，夹具不被当作独立测试。只在 Web 主入口引入的类型问题也应能被标准类型检查发现。

<a id="issue-20"></a>

### 20 · P3　TypeScript 边界检查先缓存整个仓库的文件名，再过滤源码目录

**证据**　[check_ts_boundaries.mjs 第 11–29 行](scripts/check_ts_boundaries.mjs#L11) 已定义源码目录，调用 Git 时却枚举全仓库已跟踪和未忽略的未跟踪文件，通过同步子进程一次性接收输出。构造集合和检查文件存在性之后才筛选源码。

**为什么要改**　与源码无关的大量文件名也消耗缓冲区和文件系统访问。输出超过同步子进程缓冲上限时，检查会在解析第一条 import 之前失败。只增大固定上限会把问题推迟。若只枚举源码目录，又会误判真正引用的外部资源，例如[品牌 SVG](apps/web/src/app/layout.tsx#L36)及[帮助目录 JSON](apps/desktop/src/shared/help-guides.ts#L1)。

**怎么改**　流式消费以 NUL 分隔的全量路径，仅保留名称索引和待解析源码。避免对无关项逐个查存在性。继续校验目标在工作区存在且属于候选清单。已跟踪文件即使命中忽略规则仍按跟踪处理。避免把所有未跟踪源文件一概排除。

**验收**　覆盖大量无关路径、含空格和非 ASCII 字符的文件名、真实外部资源、被忽略的依赖、刚新增的源码和已删除的文件。前两类不改变检查结论，缺失或被忽略的依赖仍准确报错。

## 六、目录结构与构建边界

<a id="issue-21"></a>

### 21 · P2　桌面端从 Web 应用同时消费业务组件构建产物和适配器源码

**证据**　[Web 包导出](apps/web/package.json#L67)把 `./desktop` 及样式指向 `dist-desktop`，把 `./control` 指向 `src/transport/control.ts`。[桌面构建](apps/desktop/package.json#L31)先构建 Web 的桌面库。[本地查询](apps/desktop/src/renderer/ipc/local-query.ts#L3)需要的 `LocalResourceAdapter` 来自[同一桌面入口](apps/web/src/desktop.ts#L6)，该入口还注册语言、导出按钮、业务页面和宿主传输接口。[Web 请求](apps/web/src/transport/api.ts#L10)和[桌面 IPC](apps/desktop/src/renderer/ipc/tauri.ts#L1)分别从内部相对路径和公开源码路径引用同一转换实现。

**为什么要改**　更新一份转换代码时，直接读取源码的消费者立即看到变化，旧的桌面库要重建才会更新。正式构建已安排重建，但单独开发和验证适配器时仍要区分两套更新方式。仅使用本地资源适配器也要经过[带语言注册的入口](apps/web/src/app/register-locales.ts#L20)。这里能确定的是构建和初始化依赖，不能据此估算最终包体积。

**怎么改**　先在现有包内提供独立的传输转换、资源适配器和视图入口。把语言注册放到应用启动处，先保证纯转换入口无界面初始化。浏览器应用继续使用包内源码，桌面只用同一次构建的三个公开入口。按 14.1 复用现有包，暂不新建工作区包。保持 [React 与查询库的单实例配置](apps/web/vite.desktop.config.ts#L18)和宿主权限边界。

**验收**　单独导入传输转换入口无需加载 React 页面、注册语言或准备桌面样式。修改一项 DTO 映射后，两端对相同输入产生相同结果。干净构建和增量构建均能找到桌面声明、样式和编辑器资源。

<a id="issue-22"></a>

### 22 · P2　发布包的文件范围由开发目录中的实际内容决定

**证据**　[三类产品清单](distribution/products.json#L15)均带有 compiler、runner-sdk 和 runner-worker。[发布入口](distribution/release.mjs#L466)调用 [javascript.visit](distribution/release.mjs#L242)，对每个包执行 [tree](distribution/release.mjs#L134)，递归复制文件时仅排除 `node_modules`、`.git`、`coverage`、`.cache`。例如 [SDK 生命周期测试](packages/runner-sdk/tests/lifecycle.test.ts#L63)与 [Worker 采集测试](packages/runner-worker/tests/capture.test.ts#L10)均落在复制范围。

**为什么要改**　只改测试就能改变暂存区文件内容。包目录中未列入交付清单的普通文件也会随目录复制，导致交付内容依赖打包机上的目录状态。第 18 条关注依赖能否解析，这里关注哪些文件会被交付。没有证据表明某个已发布版本包含私密文件。

**怎么改**　先为三个入口包和经依赖引入的 @veriq/contracts 声明运行文件范围，在空暂存区按清单复制。列明运行时直接读取的源码、动态入口、包元数据、资源和许可证。第三方依赖仍按实际运行需要保留资源，避免按扩展名统一裁剪。保留[从暂存区启动 SDK 和编译入口的检查](distribution/release.mjs#L292)，再对自有包的实际文件清单做差异校验。

**验收**　单独修改测试文件或在包根添加无关临时文件，不改变三个产品中的运行文件清单及其摘要。漏掉动态入口或必要资源时能在交付前定位具体文件。脱离源码目录仍能解析 Worker、SDK 和编译器。

## 七、服务端模块职责与依赖方向

<a id="issue-23"></a>

### 23 · P2　数据库迁移在开始前依赖完整服务初始化

**证据**　[veriq-admin](apps/server/src/bin/veriq-admin.rs#L29)先执行 `App::connect()` 再匹配子命令。[连接构造](crates/server/control/src/lib.rs#L204)检查编辑器引擎、建立连接池、[打开存储](crates/server/control/src/storage.rs#L72)、校验站点地址并配置 OAuth。[migrate](crates/server/control/src/maintenance.rs#L162)整个函数只从 App 取数据库连接。[后台角色入口](apps/server/src/lib.rs#L8)也在角色分派前构造完整 App。

**为什么要改**　例如数据库可用而 `VERIQ_ORIGIN` 格式错误时，迁移命令会在取得迁移锁之前退出。排查数据库问题需要先排除一组迁移本身用不到的配置。第 08 条处理执行 DDL 之后的中断，本条处理进入迁移之前的依赖。

**怎么改**　把连接池创建与会话初始化提取成共享构造函数，先匹配管理命令，让迁移只接收数据库连接池。保留时区、隔离级别、锁等待和连接预算，迁移锁与迁移语句继续使用同一连接。完整服务和综合诊断继续检查其依赖。其他角色逐一追踪实际调用后再缩小参数范围。

**验收**　单独配置迁移所需的数据库参数即可进入版本和校验和检查。错误的站点地址仍阻止 HTTP 服务启动。两次迁移竞争时仍只有持锁者能写入，持锁物理连接关闭后可再次取得锁。仅归还池中不能作为已释放的证据。

<a id="issue-24"></a>

### 24 · P2　身份模块同时分派业务路由、决定事务边界并实现设备操作

**证据**　[authorized](crates/server/control/src/auth.rs#L235)开启事务并识别凭据，随后[决定成员变更的加锁次序、读取权限](crates/server/control/src/auth.rs)（原第 388 行）。同一函数对[临时表和预览](crates/server/control/src/auth.rs)（原第 422 行）、[资源保存](crates/server/control/src/auth.rs)（原第 496 行）分别选择沿用事务或先提交再转交。设备浏览器走[单独分支](crates/server/control/src/auth.rs)（原第 412 行），其余设备操作又经 [devices](crates/server/control/src/auth.rs)（原第 628 行）二次分派，部分交给 device_access，部分直接留在 auth 中。普通分支在函数尾部统一提交。

**为什么要改**　增加设备操作时，需要在多个匹配点判断谁接收请求、先检查哪种权限、谁提交事务。普通分支和提前返回分支的差异靠阅读控制流才能识别。仅把代码搬到多个文件，仍会保留这种依赖。

**怎么改**　先以设备为试点，把浏览器、授权及注册等方法归到同一个设备路由模块。身份模块负责解析主体与授权上下文。入口显式区分两类处理器，一类借用当前事务，由调用者统一提交，另一类在短事务结束后执行外部工作，落库前在新事务中复核当前授权和版本。保留成员变更先锁工作区的顺序及原有操作级检查。

**验收**　给每个设备方法列出唯一分派点、权限条件和事务归属。未知路径继续拒绝，归档工作区和无权用户不能变更状态。提交失败不留下成功记录，外部请求期间不持有原业务事务。

<a id="issue-25"></a>

### 25 · P2　遥测路由标签同时决定员工令牌的权限匹配字符串

**证据**　[路由生成器](tools/contract-generator/generate.mjs#L2696)按路径匹配并将不同占位符归一成 `{id}`、`{value}` 等标签。[请求日志和追踪](crates/server/control/src/lib.rs#L424)使用 `route_label`。[check_operation](crates/server/control/src/lib.rs#L350)也取这个标签，替换具体 action、拼接 HTTP 方法后调用 [Employee::permits](crates/server/identity/src/oauth.rs#L96)做精确字符串匹配。

**为什么要改**　只为统一监控维度调整一个占位符，也会改变已有授权字符串的比较结果。相同路径下可读和可写动作的区别还依赖调用方额外替换。这里确认的是权限语义对标签格式的依赖，未发现由此已发生的越权。

**怎么改**　共用一次路由识别，分别生成稳定的权限标识和可脱敏的展示标签。权限键显式包含 HTTP 方法及允许的业务动作，先保持现有令牌字符串兼容。未知方法或动作的最终结果保持拒绝，继续独立校验工作区和当前成员权限。当前 check_operation 只拼接动作，不能假定它已完成全部业务枚举检查。日志只用固定模板。

**验收**　改变遥测标签不影响同一令牌的授权结果。相同路径的读写方法、同一领域的不同动作、其他工作区、未知动作分别验证。日志模板不包含实际业务标识或任意请求片段。

<a id="issue-26"></a>

### 26 · P2　审计和待投递事件的写入协议分散在多个 crate

**证据**　[control](crates/server/control/src/lib.rs#L534)、[plans](crates/server/plans/src/lib.rs#L177)、[identity](crates/server/identity/src/redemption.rs#L253)均先写 `audit_events`，再取插入 ID 写 `outbox`。以 [POST plans/create](crates/server/control/src/auth.rs)（原第 522 行） 为例，[领域创建](crates/server/plans/src/lib.rs#L224)记录 `plan.create` 和计划 ID，返回后入口又记录 `create` 和工作区 ID。两条记录的 request_key 分别来自计划 ID 和请求 ID。[intelligence](crates/server/intelligence/src/lib.rs#L72)另有只写审计的实现。

**为什么要改**　一次成功创建包含两种粒度的记录，当前操作名、目标、关联键和是否入队散落在各调用点。修改事件字段或处理投递失败时要逐处核对。两条记录语义不同，[收件箱还会筛选操作](crates/server/control/src/maintenance.rs#L537)，不能把它们当成重复通知直接删掉。

**怎么改**　在无 HTTP 依赖的下层模块提供共享写入函数，接收调用者事务、操作、主体、目标及原请求键来源，只封装三处固定成对的写入。[数据库定义](database/mysql/migrations/0001_initial/up.sql#L335)中 request_key 不唯一，事件按 public_id 标识，outbox 的唯一组合是 event_id、topic。无需投递开关、额外关联列或按请求去重。业务模块继续决定记录什么，写入函数不自行提交。

**验收**　按入口对比改造前后的事件数量、目标、请求键和入队行为。仅审计的操作不新增投递。模拟第二次写入失败时，业务修改和对应审计一起回滚。一次创建仍能按原操作、目标和键区分两种事件。

## 八、跨端协议与重复定义

<a id="issue-27"></a>

### 27 · P2　设备排序偏好能保存，恢复后同一参数会被查询接口拒绝

**证据**　[设备页](apps/web/src/features/runtimes/RuntimePage.tsx#L83)提供 trust、sharing、lastSeenAt 和 createdAt。[排序组件](apps/web/src/components/table-sort.tsx#L17)用逗号拼接多项，[账号偏好](apps/web/src/app/AccountPreferences.tsx#L77)保存并在[加载时恢复](apps/web/src/app/AccountPreferences.tsx#L47)。[服务端偏好校验](crates/server/control/src/preferences.rs#L5)直接编译引入 [fixtures 下的字段表](contracts/fixtures/preference-fields.json#L244)，允许这四个字段组合并[写入账号](crates/server/control/src/preferences.rs#L81)。[列表查询](apps/web/src/components/collection-page.tsx#L39)经[设备适配器](apps/web/src/features/runtimes/adapters.ts#L15)和[路径转换](apps/web/src/transport/control.ts#L6)到达 [device_access](crates/server/control/src/device_access.rs#L161)，此处仅接受单项 createdAt、name 或 lastSeenAt 及默认顺序。

**为什么要改**　选择 `trust:asc`，或组合 `createdAt:desc,lastSeenAt:asc`，均能通过偏好校验，查询却落到 [422 INVALID_INPUT](crates/server/control/src/lib.rs#L162)。已保存的值会在下一次打开时重新参与请求。所谓 fixtures 目录中的文件还被[契约生成器](tools/contract-generator/generate.mjs#L1097)读取，改变它会影响生产行为。

**怎么改**　[平台接口](packages/contracts/openapi/platform.yaml#L8971)与菜单已声明四字段多项排序，而[控制服务生成器](tools/contract-generator/generate.mjs#L2614)只声明单项。保持四字段能力，由设备查询复用现有偏好字段和去重校验，映射至固定 SQL，保留旧单项 name 兼容。无需更改其他表的存储结构，具体排序口径见 14.3。

**验收**　逐一覆盖所有可选字段的两个方向、允许的多项组合、旧偏好恢复和清空。每个可保存选项经重新登录后都能成功查询。直接提交未知字段、重复字段和超限组合时，两处校验一致拒绝。相同排序值跨页无重复或遗漏。

<a id="issue-28"></a>

### 28 · P2　桌面桥接类型、生成的请求目录和宿主实际执行的操作不同

**证据**　[桌面生成器](apps/desktop/scripts/generate-operations.mjs#L29)按 EmployeeOAuth 和 host-only 标记筛选，并[生成联合类型](apps/desktop/scripts/generate-operations.mjs#L74)。[普通请求、下载和流](apps/desktop/src/shared/bridge.ts#L201)均接收 CloudOperation。其中包含 [archiveWorkspace](apps/desktop/src/shared/operations.generated.ts#L37)，Rust 端再用[独立许可列表](apps/desktop/src-tauri/src/operations.rs#L11)过滤并[检查通道](apps/desktop/src-tauri/src/operations.rs#L393)。另一个例子是[录制试跑](apps/desktop/src/renderer/features/recording/services.ts#L133)使用 createRun，[生成目录](apps/desktop/src/shared/operations.generated.json#L1531)指向 runs 和 RunCreate，[宿主](apps/desktop/src-tauri/src/operations.rs#L180)改为 draft-trials，并[另取请求体定义](apps/desktop/src-tauri/src/operations.rs#L227)。

**为什么要改**　archiveWorkspace 在类型中合法，却没有进入宿主许可列表。经[默认云请求分支](apps/desktop/src/renderer/ipc/tauri.ts#L76)发送时会被拒绝。[流通道](apps/desktop/src/renderer/ipc/tauri.ts#L80)也只接收三个操作。维护者只查生成目录还会把试跑理解成正式运行。不能据此推断界面已有归档按钮或宿主放宽了权限。另有可达的参数分歧。[管理内嵌页](apps/web/src/app/agent-forms/InlineFormRouter.tsx#L133)复用传入 [includeRevoked=true 的查询](apps/web/src/features/runtimes/RuntimePage.tsx#L95)，[桌面目录](apps/desktop/src/shared/operations.generated.json#L1586)只含 sort、page、size、q 和 excludeStatus。[宿主](apps/desktop/src-tauri/src/operations.rs#L434)拒绝未登记参数。这个调用点由 T27 修正。

**怎么改**　维护一份显式批准的桌面操作映射，声明桌面操作名、真实路由、请求体、通道和本地专用处理器。生成时按此映射派生分通道类型和目录。给试跑独立名称，旧名称只做受限兼容。宿主继续独立校验许可、作用域和内容，新增服务端接口默认不开放。生成差异应能显示哪项增加了桌面能力。

**验收**　按通道比较渲染层可构造集合和宿主接受集合，单列本地专用分支。普通请求不能传入仅供流或下载的操作。宿主仍拒绝未经批准的命令。扩展[现有试跑用例](apps/desktop/src-tauri/src/operations.rs#L709)，确认试跑只使用对应的路径与请求体。

<a id="issue-29"></a>

### 29 · P2　同一份 Agent 回执在 CLI、桌面普通操作和清理操作中含义不同

**证据**　[Agent 回执生成](crates/runtime/agent/src/ipc.rs#L208)区分忙或读超时 BUSY、处理返回错误 REJECTED、变更已入队但结果未知 RESULT_UNKNOWN。[CLI](apps/cli/src/main.rs#L254)将已解析回执中的版本或 ID 不符及所有非成功结果统一报告为命令被拒绝。[桌面普通分支](apps/desktop/src-tauri/src/ipc.rs#L396)分别处理这些情况，[报告和清理分支](apps/desktop/src-tauri/src/ipc.rs#L353)却把清理的所有非成功结果归为未知，把报告的 BUSY 归为拒绝。

**为什么要改**　以暂停或取消为例，结果未知时操作可能已经执行。提示“被拒绝”会误导后续处置。[清理的前置拒绝与执行错误](crates/runtime/agent/src/ipc.rs#L438)均可返回 REJECTED。[清理分批标记、删除再回写](crates/runtime/agent/src/journal/cleanup.rs#L67)，[取消和配置](crates/runtime/agent/src/ipc.rs#L557)也可先改变状态再读取快照。收到该错误不能证明没有副作用。清理端保守提示有依据。第 13 条处理 HTTP 重试键，这里的分歧发生在本地 IPC 解码。

**怎么改**　在[现有桌面协议 crate](crates/contracts/desktop/src/lib.rs#L1)内单独实现纯回执解码，统一版本、请求 ID、成功数据作用域及结构化错误。各客户端保留连接管理、可发命令和本地化提示。区分发送前失败和可能已经发送后的超时。变更结果未知时先查询状态，不自动重发。协议错误不能被解释为业务拒绝或成功。

**验收**　用同一组固定回执检查 CLI、桌面普通操作、报告和清理分支。覆盖三种业务结果、错 ID、错版本、错误作用域及发送后超时。相同语义的回执得到同一分类，读操作和写操作有各自明确的恢复建议。

<a id="issue-30"></a>

### 30 · P2　运行引擎的版本、平台别名和浏览器目录由多端各自拼装

**证据**　[桌面注册](apps/desktop/src-tauri/src/enrollment.rs#L43)、[Agent](crates/runtime/agent/src/lib.rs#L11)、[服务端](crates/server/control/src/lib.rs#L75)分别正向或反向映射四个平台。[Supervisor](apps/supervisor/src/supervisor.rs#L18)拼接标识并在 [READY](apps/supervisor/src/supervisor.rs#L401) 比对。[Agent 库存](crates/runtime/agent/src/inventory.rs#L52)另写浏览器目录和修订号。[Worker](packages/runner-worker/src/main.ts#L23)在 HELLO 时返回固定格式的引擎标识，包含 Playwright 1.65.0 和 Chromium 修订 1254。[START 后的代码](packages/runner-worker/src/execution.ts#L11)检查 Playwright 主版本 1 和浏览器主版本 158。

**为什么要改**　更新一次浏览器或增加一个平台，需要同时更新多处字符串、目录和别名。只比较 READY 不能证明实际加载的精确版本。[依赖声明](packages/runner-worker/package.json#L8)已固定 Playwright 版本，[发布逻辑](distribution/release.mjs#L355)也校验浏览器修订，因此没有把当前发布包判为版本错误。

**怎么改**　以版本化清单记录 Node 主版本、Playwright 精确版本、浏览器修订、平台别名和二进制相对路径。构建时派生 Rust 与 TypeScript 映射。发布时比对已解析的包和浏览器清单，激活后再核对实际运行环境。服务端保留独立的允许列表及各平台停止策略，历史发布仍指向原引擎。握手阶段不提前启动浏览器。

**验收**　四个平台的注册、调度、启动、库存和打包标识可双向对应。未知平台和同主版本不同补丁或修订的组合，能在对应检查阶段被识别。修改默认版本不会重写历史发布的引擎标识。

## 九、共享视图、状态变化与维护成本

<a id="issue-31"></a>

### 31 · P2　桌面证据操作依赖之前读过哪些用例页

**证据**　[报告接口](apps/web/src/features/reports/adapters.ts#L120)的 runArtifacts 接收 runId，nativeArtifact 却只接收尝试和文件标识。[桌面云报告](apps/desktop/src/renderer/app/App.tsx#L772)通过[适配器工厂](apps/desktop/src/renderer/ipc/adapters.ts#L73)接入 [nativeCloudReports](apps/desktop/src/renderer/features/reports/cloud-reports.ts#L12)。它原地替换 cases、report、subscribe 来填充“尝试 → 运行”映射，没有覆盖 runArtifacts。[本地报告](apps/desktop/src/renderer/ipc/adapters.ts#L95)另建了一份相同方向的映射。

**为什么要改**　打开报告时[先读报告头](apps/web/src/features/reports/ReportPage.tsx#L1271)，[用例](apps/web/src/features/reports/ReportPage.tsx#L1346)和[文件证据](apps/web/src/features/reports/ReportPage.tsx#L916)各自分页。满足[宿主 download 与 manage_environment 两项要求](apps/desktop/src-tauri/src/artifact.rs#L68)的用户在云端证据页选中一个尚未载入对应尝试的文件时，[预览或保存](apps/web/src/features/reports/ReportEvidenceActions.tsx#L59)无法从映射取到 runId，会在调用宿主前抛出 REPORT_CONTEXT_MISSING。是否成功取决于先前的浏览顺序。本地适配器没有相同的 runArtifacts 入口，不能把云端跨页反例直接归到本地。

**怎么改**　从已持有 runId 的视图传入只读的运行、尝试和文件标识。让本地历史和证据读取也显式接收运行上下文，逐步删除两份映射及方法改写。[视图只判断 manage_environment](apps/web/src/features/reports/ReportPage.tsx#L153)不能证明宿主会批准，云端原生动作需按双权限展示，宿主仍独立复核。若改成组合适配器，把[依据具体类选择订阅方式](apps/web/src/features/reports/ReportPage.tsx#L1283)等判断改为显式能力。保留[宿主对工作区、运行、尝试和文件的复核](apps/desktop/src-tauri/src/artifact.rs#L93)，渲染层传来的标识只用于定位。

**验收**　扩展[现有桌面报告用例](apps/desktop/tests/cloud-reports.test.ts#L77)。新建适配器后，不访问对应的用例页即可预览或保存已授权的跨页文件。错误的运行与尝试组合、被撤销的权限、切换工作区后的旧请求仍被拒绝。

<a id="issue-32"></a>

### 32 · P1　报告把完成视为永久终态，重试后观察不会自动恢复

**证据**　[手工重试](crates/server/control/src/jobs.rs#L148)将原任务由 CLOSED 改回 QUEUED。[报告聚合](crates/server/control/src/reports.rs#L45)依据当前任务状态和 fence 计算运行状态，已完成的运行可以重新成为 RUNNING。[同一运行视图](apps/web/src/features/reports/ReportPage.tsx#L147)中，[订阅组件](apps/web/src/features/reports/ReportPage.tsx#L612)在[一次 effect](apps/web/src/features/reports/ReportPage.tsx#L1239)内只建一个订阅控制器。收到 FINISHED 后取消它。窗口重新聚焦时只读报告头并调用 apply，没有重建订阅，也没有推进[用例页刷新所用的 generation](apps/web/src/features/reports/ReportPage.tsx#L1373)。

**为什么要改**　保持一条未归档、允许重试的已完成报告打开。在别处重试，运行中切回该页，报告头能更新到 RUNNING。此后 finished 为假，下一次聚焦也会提前返回。只要同一 effect 未重启，原订阅就无法再递送新的 FINISHED，明细也没有收到该次刷新信号。这个场景不依赖第 05 条的归档问题。

**怎么改**　把报告观察逻辑抽成独立的更新函数或 Hook，共用首次读取、重新聚焦和流回调的状态转换。页面持有生命周期控制器，每轮进入非终态时新建子订阅。终态停掉子订阅，保留聚焦复查。聚焦复查成功后刷新当前明细页，即使前后两次都是 FINISHED，也能覆盖中间已经重试完毕的情况。用代次忽略旧回调，继续使用[现有的跨页互斥与轮询回退](apps/web/src/features/reports/adapters.ts#L57)。

**验收**　覆盖“完成 → 外部重试 → 聚焦读到运行中 → 再次完成”以及“离开期间重试已经结束”。无需重开报告，报告头和用例结果都能更新。连续聚焦只保留一个观察者，切换运行或卸载后旧回调无效。

<a id="issue-33"></a>

### 33 · P2　模型生成结算和到期清理对同一个截止时间使用不同条件

**证据**　[生成入口](crates/server/control/src/providers/calls.rs#L205)建立 90 秒期限，提交事务后调用模型、解析、重新鉴权并核对上下文。[结算更新](crates/server/control/src/providers/calls.rs#L265)在限定工作区、请求和发起人后只检查 RUNNING，未再比较 deadline。[连接测试](crates/server/control/src/providers.rs#L242)也进入此实现。[同模块的到期处理](crates/server/control/src/providers/calls.rs#L9)和[后台清理](crates/server/control/src/maintenance.rs#L483)将已到期且仍在运行的记录改为 FAILED。[助手对话](crates/server/control/src/providers/assistant/turns.rs#L254)和[分析任务](crates/server/control/src/providers/assistant/tasks.rs#L228)则在结算时明确要求尚未到期。

**为什么要改**　假设模型输出有效，进程在结算前停顿并跨过截止时间。先结算可写入 SUCCEEDED，先清理则保持 FAILED。[60 秒 HTTP 超时](crates/server/control/src/providers/transport.rs#L170)只限制请求，不能限制后续解析、重新鉴权或锁等待。这里说明两种可推导的写入顺序，没有推断实际超时频率。

**怎么改**　明确同一截止时间的判定点，建议沿用清理端的数据库时间语义。在短事务中按既有锁顺序锁定目标记录，再读取数据库时间。仅允许未到期的 RUNNING 正常结算，已到期则对该行完成到期转换并读回终态。同步核对[同键读取](crates/server/control/src/providers/calls.rs#L137)、[配置变动](crates/server/control/src/providers.rs#L203)、[取消](crates/server/control/src/providers/review.rs#L80)和[按 cost_micros 计算的预占](crates/server/control/src/providers.rs#L85)。保留取消后仅补记一次已确认用量及过期未知费用的预留。不要为补结算重发模型请求。

**验收**　覆盖截止前、恰好到期和截止后，分别让清理或结算先取得记录。相同时间条件下终态一致。并发取消不能恢复输出、重复计费或释放仍需保留的预算。外部模型调用仍在数据库事务之外。

<a id="issue-34"></a>

### 34 · P2　同一个“24 小时”选项对应三种时间范围和分桶方式

**证据**　[公共周期选项](apps/web/src/components/collection-periods.ts#L1)统一使用 24H。[质量页](apps/web/src/features/quality/dashboard/QualityDashboardPage.tsx#L44)由[服务端从当前时刻倒推](crates/server/control/src/dashboard.rs#L26)，[模型用量页](apps/web/src/features/ai/UsageChart.tsx#L32)由[模型查询](crates/server/control/src/providers/history.rs#L61)从当前整点倒推 23 小时，并把[首桶起点当作过滤下界](crates/server/control/src/providers/history.rs#L99)。[审计页](apps/web/src/features/audit/OperationAudit.tsx#L115)在[浏览器计算起止时间](apps/web/src/features/audit/audit-period.ts#L4)，后端[按实际区间过滤](crates/server/control/src/audit_read.rs#L156)，再[按 UTC 整点补齐](crates/server/control/src/audit_read.rs#L199)。

**为什么要改**　固定观察时刻为 UTC 14:35，不加其他筛选，可从代码得到下表。相同标签无法说明昨天 14:50 的记录是否计入。不同图表可以有不同分桶需求，需要把实际覆盖范围表达清楚。

| 页面 | 起点 | 实际覆盖时长 | 小时分桶 |
| --- | --- | --- | --- |
| 质量自动运行趋势 | 昨日 14:35 | 24 小时 | 24 个从每小时 35 分开始的桶 |
| 模型用量 | 昨日 15:00 | 23 小时 35 分 | 24 个整点桶，最后一个不足一小时 |
| 审计 | 昨日 14:35 | 24 小时 | 25 个整点桶，首尾均不足一小时 |

**怎么改**　保留三种现有算法。质量行只指[自动运行趋势](crates/server/control/src/dashboard.rs#L91)，包括起止端点，不能推至未按此区间统计的需求总数。[质量页面](apps/web/src/features/quality/dashboard/QualityDashboardPage.tsx#L110)已显示范围。审计沿用左闭右开区间及 trend.unit。模型用量包含整点下界和当前时刻，与[附加日期条件](crates/server/control/src/providers/history.rs#L138)取交集。只在模型页说明“含当前小时的 24 个小时段”，无需统一改查询或所有图表。

**验收**　在固定整点、非整点、跨月和夏令时切换附近分别核对范围。针对同一指标，用起止边界内外的记录核对列表总计和分桶合计。标签能解释首尾不完整的时段。

<a id="issue-35"></a>

### 35 · P2　共享按钮和 Web 按钮重复基础行为，公共样式还依赖业务容器

**证据**　[共享 Button](packages/ui/src/index.tsx#L24)和 [Web Button](apps/web/src/components/Button.tsx#L15)分别实现 ref 转发、默认 type、tooltip 与 title 的选择以及提示包装。[数据集字段编辑器](apps/web/src/features/resources/datasets/DatasetFields.tsx#L6)同时使用 [ActionButton](apps/web/src/features/resources/datasets/DatasetFields.tsx#L165) 和 [Button](apps/web/src/features/resources/datasets/DatasetFields.tsx#L310)。[主题样式](apps/web/src/styles/web-theme.css#L435)并列维护两套类名，[通用按钮样式](apps/web/src/components/button.css#L72)又通过聊天消息、数据集导入等业务容器下的 button 选择器强制覆盖边框、阴影和颜色。

**为什么要改**　一次键盘焦点或提示行为修复要检查两份实现。在[导入编辑器](apps/web/src/features/resources/datasets/DatasetImportRows.tsx#L171)内新增一个普通按钮，也会命中容器下的图标样式。移动 DOM 层级就可能改变样式。[附件组件](apps/web/src/features/agent/attachments/Attachments.tsx#L217)的文字下载和移除按钮都会命中 [同一后代选择器](apps/web/src/components/button.css#L87)。这里确认选择器作用范围，未判定渲染效果。

**怎么改**　让共享层负责原生按钮语义、ref 和提示。Web 保留原导出，用薄封装提供 ghost 等样式变体。图标按钮使用现有显式标记。把容器布局放回业务模块，逐处切换调用点，再删除相应后代选择器和双份主题规则，避免一次性改变所有页面。

**验收**　在同一个数据集流程中核对默认不提交、显式提交、禁用、提示、弹窗关闭后的焦点恢复。验证明暗主题与桌面共享视图。普通按钮移入或移出上述容器时，图标样式不随容器变化。

## 十、数据访问和迁移代码的重复维护

<a id="issue-36"></a>

### 36 · P2　首版迁移跨目录拼接，服务迁移器与灾备测试各自维护版本顺序

**证据**　[迁移器的 DDL](crates/server/control/src/maintenance.rs#L6)用换行拼接 [0001_initial/up.sql](database/mysql/migrations/0001_initial/up.sql#L1) 和上级目录的 assets、intelligence、identity、delivery、plans 五个 SQL 文件，再把整体登记为[第 1 版](crates/server/control/src/maintenance.rs#L98)。[灾备集成测试的建库夹具](tests/integration/distributed/recovery.sh#L40)手工复刻这次拼接，另行列出后续版本、[逐个执行](tests/integration/distributed/recovery.sh#L91)并[逐个登记摘要](tests/integration/distributed/recovery.sh)（原第 139 行）。[现有检查](tests/contracts/control/configuration.test.mjs#L23)核对迁移目录、数组长度和路径文本是否出现。

**为什么要改**　例如 [assets.sql](database/mysql/assets.sql#L1) 看起来像独立领域的建表文件，实际属于已经登记的历史版本。修改它或改变拼接换行都会影响[升级时校验的摘要](crates/server/control/src/maintenance.rs#L194)。路径全部出现也无法证明执行顺序和摘要对应关系正确。当前两处首版顺序一致，问题在于维护同一事实需要同步修改多段代码。[生产恢复工具](deploy/recovery/veriq-recovery#L60)读取版本与结构清单，不负责按测试脚本重放历史迁移。

**怎么改**　在 database/mysql 下建立一份按版本排序、只追加的清单，显式列出首版所有组成文件及分隔字节。迁移器从清单派生编译期输入，灾备测试夹具按同一清单读取。保留独立核对历史摘要和最终结构的检查，避免两个消费者共享同一错误却相互印证。保持历史 SQL 字节不变，后续结构调整只追加新版本。

**验收**　改造前后逐版比较 1–47 的编号、原始字节和摘要，特别核对首版连接处的换行。构造漏项、错序、重复版本、已登记文件被改动的输入，应分别被识别。新版本只在有序清单登记一次，迁移器和灾备测试均能发现。生产恢复仍独立核对已安装的版本和结构。

<a id="issue-37"></a>

### 37 · P2　助手通过报告页面的查询参数和 JSON 分页结果读取内部诊断数据

**证据**　[助手上下文](crates/server/control/src/providers/context.rs#L96)先取最多 10 次尝试，再逐条等待 [timeline::events](crates/server/control/src/reports/timeline.rs#L11)，传入空查询串。该函数为每次尝试展开步骤、断言、编号和总数，[最多返回 100 条](crates/server/control/src/reports/timeline.rs#L29)并[逐条构造 JSON](crates/server/control/src/reports/timeline.rs#L40)。调用方读取 items 后只保留前 30 条。[诊断授权](crates/server/control/src/providers/assistant/tasks/diagnostics.rs#L37)还通过固定 URL 查询串取得两个 Trace 候选，再按文件查证据策略。对应的[报告查询](crates/server/control/src/reports/timeline.rs#L140)会解析 URL 参数并[构造分页结果](crates/server/control/src/reports/timeline.rs)（原第 200 行）。

**为什么要改**　助手依赖页面的参数名、默认排序、单页大小和 JSON 键。单次报告上下文构造中，查询尝试后还会串行执行最多 10 次时间线查询。若 10 次尝试各有至少 100 条记录，最多构造 1,000 个事件对象，最终保留 300 个。这个上界来自源码，不能直接折算为耗时或数据库扫描行数。

**怎么改**　将查询参数解析和页面 JSON 封装留给报告入口，下层提供带类型的时间线和证据查询。助手先按每次 31 条读取，用第 31 条判断是否还有后续。再评估按已授权的尝试 ID 批量查询，按尝试独立编号、截断，保留当前脱敏字段和原有顺序。Trace 的可用状态、敏感策略、大小及工作区约束继续在服务端复核。保留[使用诊断前的再次授权](crates/server/control/src/providers/assistant/tasks.rs#L176)。

**验收**　对 0、30、31、100 和超过 100 条事件的尝试，逐项比较前 30 条、顺序和 hasMore。批量读取时，每次尝试的事件归属和序号应与单独读取一致。核对每次查询返回的事件对象上限以及批量方案的查询次数，单独评估查询计划。报告页面原有分页和脱敏不变。

<a id="expanded"></a>

## 十（续）、从新增调用链核对跨模块行为

本节沿用 01–37 的证据口径。按同一份数据从哪里来、谁可以改、重试或关闭时如何处理来追踪。每项只设一个主责任务。可从[迁移对照表](#expanded-migration)查看改动归属，从[覆盖核对](#coverage)查看实施阶段。

### 需求原件、引用、追溯与缺陷复测

<a id="issue-38"></a>

### 38 · P1　同一需求原件经不同入口下载，摘要不符时结果不同

**证据**　[导入](crates/server/assets/src/requirements.rs#L79)把 ID、名称和 SHA-256 存入清单，按位置保存原件。[文档下载](crates/server/control/src/documents.rs#L192)与[助手取材](crates/server/control/src/providers/assistant/files.rs#L179)按位置比较摘要。[资产 get-source](crates/server/assets/src/lib.rs#L236)的[原件查询](crates/server/assets/src/requirements.rs#L115)固定返回 `NULL AS expected`，跳过比较后编码为 Base64。[授权分派](crates/server/control/src/auth.rs)（原第 580 行）和[调用样例](tests/integration/assets/http.mjs#L43)证实存在该入口。

**为什么要改**　在[未归档的工作区](crates/server/control/src/auth.rs)（原第 406 行），有下载权的用户读取同一版本时，若清单里有摘要但与字节不符，文档接口返回 410，资产接口仍可返回原件。[响应摘要](crates/server/control/src/lib.rs#L137)不能证明内容符合入库清单。缺失字段也可能在数据库解码时失败，不能统一断言现状为 410。未发现能证明存量损坏的证据。

**怎么改**　在 assets 里以工作区、未删除的 REQUIREMENT 版本、原件 ID 查询原件及对应清单项，只有文档入口省略 ID 才按 position_index 取首件。按位置核对 ID、文件名和摘要后才暴露字节。将[缺陷附件回执的额外授权](crates/server/assets/src/requirements.rs#L130)留在原分支，避免让需求下载也依赖缺陷权限。

**验收**　用同一多文件版本比较三处读取。第二件可精确选取，错误父版本、不匹配的 ID、字节或缺失摘要都不能交付内容。拒绝时不新增成功下载审计，助手不发模型请求。

<a id="issue-39"></a>

### 39 · P2　多附件预览按文件名前缀重复分配锚点，显示行无法反查

**证据**　[文件校验](crates/server/control/src/documents.rs#L73)允许 `#`，[去重](crates/server/assets/src/import.rs#L333)只比较完整名称，[键](crates/server/assets/src/import.rs#L76)拼接名称、`#` 和位置。[预览](crates/server/control/src/documents/citations.rs#L19)逐文件匹配前缀，按[已追加行数编号](crates/server/control/src/documents/citations.rs#L52)，又[按完整键覆盖位置](crates/server/control/src/documents/citations.rs#L66)。[页面](apps/web/src/features/resources/RequirementLinks.tsx#L137)按位置提交，[写入](crates/server/control/src/documents/citations.rs#L179)反查不到便拒绝。

**为什么要改**　依次导入各有一行正文的 `a.md` 和 `a.md#b.md`。长名锚点同时以两个前缀开头，因此预览有三行、位置表只有两个键。重复展示的其中一行无法关联用例。

**怎么改**　分开处理归属与旧行号。按原文件顺序、原排序给所有匹配候选编号，为每个键保留旧位置表最后一次写入的号。按完整名称及格式验证归属，只在正确原件下展示一次，沿用保留号，空号不复用。短名称余下的 `b.md#line:1` 不符合文本行号。[表格路径](crates/server/assets/src/import.rs#L186)自身可含分隔符，不能一律选最长前缀。

**验收**　两种附件顺序均只展示两条，两个位置均可建链并回读。对照切换前的每个可用位置，原键不变。旧重复空号仍无效。保留单件稀疏行号和工作表单元格。

<a id="issue-40"></a>

### 40 · P2　助手摘录按锚点字符串重排需求正文，再按字节截断

**证据**　[提取器](crates/server/assets/src/import.rs#L50)将位置写入 BTreeMap。[文本](crates/server/assets/src/import.rs#L93)按行输入，[Word](crates/server/assets/src/import.rs#L150)按段落和表格出现次序输入。[selected_text](crates/server/assets/src/import.rs#L350)却遍历排序后的键值对。[助手分支](crates/server/control/src/providers/assistant/files.rs#L85)对选中的既有需求原件调用它，再按[合计 24 KiB 的文本预算](crates/server/control/src/providers/assistant/files.rs#L108)分配并截前缀。

**为什么要改**　十行非空文本的编号顺序会变为 1、10、2…9。段落、表格、段落也可能变成两个段落后接表格。超预算时，排到前面的后文会挤掉更早的内容。直接上传纯文本走另一分支。

**怎么改**　保留导入的有序映射供版本差异和引用使用。仅 selected_text 在 cite 成功插入时记录键，按产出次序取值，避免只按数字排序打乱交错类型。24 KiB 是包含键和正文的材料总预算，后续仍有[最终上下文校验](crates/server/control/src/providers/assistant/turns.rs#L475)。

**验收**　12 行、段落夹表格、中文截断和多原件分别比对输出前缀。预算、截断标记、重复键拒绝及只使用指定原件的行为不变。

<a id="issue-41"></a>

### 41 · P2　需求追溯按关联逐条查询，同一个发布版本的历史被反复读取

**证据**　[get-trace](crates/server/assets/src/lib.rs#L235)在 [trace](crates/server/assets/src/requirements.rs#L226) 先读版本和当页关联，再[针对每个关联分别查询自动、手动历史](crates/server/assets/src/requirements.rs#L261)。两次历史读取的参数仅随发布内部 ID 变化。[关联唯一键](database/mysql/assets.sql#L112)包含锚点，同一发布可被多个锚点引用。[单页上限](crates/server/assets/src/lib.rs#L130)为 100。

**为什么要改**　仅计 trace 函数及其版本读取，返回 N 条关联会执行 2＋2N 次查询。同一发布被 100 个锚点引用时是 202 次，其中 198 次参数重复。这里统计 SQL 调用次数，未测量耗时或扫描量。

**怎么改**　只在本次调用内按发布内部 ID 复用历史页。逐链接计算原件位置和影响，保持顺序。U 个不同发布需 2＋2U 次查询，全异时无减少。[READ COMMITTED](crates/server/control/src/lib.rs#L222)下按发布复用首读结果，不能保证不同查询共享同一时点的快照。

**验收**　用相同发布、多发布混排、不同历史页和空页核对次数、顺序、hasMore、debug 排除、影响状态和历史内容。并发追加时，同一响应内相同发布采用首次读取的历史页。

<a id="issue-42"></a>

### 42 · P2　资产复测后首次只改工单号，控制台可能不再显示原复测关联

**证据**　[资产复测](crates/server/assets/src/quality.rs#L339)允许无详情行时登记，未通过也可能保持 OPEN。参见[手动](tests/integration/server/manual.mjs#L147)和[自动](tests/integration/runtime/full-stack.mjs#L351)场景。[复测关联](crates/server/control/src/defects/query_views.rs#L12)及[列表与详情投影](crates/server/control/src/defects/query_views.rs#L19)只在无详情时取最新有效复测，有详情只读 selected_retest。[Web 仅改工单号](apps/web/src/features/quality/defects/TestDefectsPage.tsx)（原第 891 行）时，[首次 INSERT](crates/server/control/src/defects.rs#L197)遗漏[可空选择列](database/mysql/migrations/0024_defect_details/up.sql#L13)，随后未指定选择的 UPDATE 会保留空值。

**为什么要改**　同一缺陷从无详情变成有详情且未选择，状态与复测历史未变，列表和详情响应里的复测关联却消失，[Web 详情](apps/web/src/features/quality/defects/TestDefectsPage.tsx#L759)随之失去链接。重开会主动清空选择，读时一律补最新值又会恢复已清空的关联。

**怎么改**　在已有缺陷行锁和 revision 检查内，仅为首次补建的详情初始化同工作区、同缺陷的最新未删复测。已存在的详情保留原值。显式选择和状态转换清空仍按原逻辑执行。

**验收**　资产入口关闭后首次和再次仅改工单号，PATCH、列表、详情仍指向同一复测。重开后再改号不复活旧选择。历史数量、版本增量及冲突行为不变。

### 资源草稿、字段约束与托管编译

<a id="issue-43"></a>

### 43 · P2　同稿再次发布时，Web 自动校验会产生与已发布版本不匹配的新证明

**证据**　[独立 Web 用例和套件](apps/web/src/features/resources/ResourceEditorView.tsx#L172)可在[仍可写](apps/web/src/features/resources/ResourceEditorView.tsx#L234)时再次发布。[分支判断](apps/web/src/features/resources/ResourceEditorView.tsx#L814)对这两类强制校验，[其他独立 JSON 操作](apps/web/src/features/resources/ResourceEditorView.tsx#L535)还取决于是否缺 currentReceipt。现状[先建等待对象再排队](apps/web/src/features/resources/ResourceEditorView.tsx#L769)。[快照](crates/server/control/src/resources/snapshot.rs#L147)用工作区、资源、修订、文档摘要和 VERSION 计算候选 ID。[预览](crates/server/control/src/resources/publication.rs#L15)返回该 ID，[校验](crates/server/control/src/resources/publication.rs#L46)创建新记录，[重放](crates/server/control/src/resources/publication.rs#L159)要求发布人与 validation_id 均相同。

**为什么要改**　同一候选已提交后，再校验取得的证明不同，第二次发布会冲突。首次回包丢失也可能进入这条路径。服务端挡住了重复版本。桌面[保存同稿](apps/desktop/src/renderer/features/recording/services.ts#L69)后[每次发布也会新建校验](apps/desktop/src/renderer/features/recording/services.ts#L108)，但[录制流程](apps/desktop/src/renderer/features/recording/RecordingWorkspace.tsx#L705)可凭本地发布标记跳过。且新建还有更早的阻断，[用例](apps/desktop/src/renderer/features/recording/draft-model.ts#L296)和[目录](apps/desktop/src/renderer/features/recording/RecordingWorkspace.tsx#L585)、[数据集](apps/desktop/src/renderer/features/recording/RecordingWorkspace.tsx#L612)、[套件](apps/desktop/src/renderer/features/recording/RecordingWorkspace.tsx#L735)生成小写前缀，[创建适配器](apps/web/src/features/resources/adapters.ts#L215)透传，[服务端](crates/server/control/src/resources.rs#L97)要求[大写格式](crates/server/assets/src/lib.rs#L17)。桌面后续冲突只在已有有效草稿且未被标记跳过时讨论。

**怎么改**　仅自动校验发布分支在创建等待对象前先读预览，核对当前工作区、资源、修订和文档摘要，再比较[授权详情](apps/web/src/features/resources/adapters.ts#L132)的 [latestVersionId](crates/server/control/src/resources/directory.rs#L168)。匹配时结束等待并提示已有版本。未命中把同一预览交给排队函数，保留发布前对证明、代次、权限、稿件及引擎的复核。冲突或结果未知时仅做[指定候选读取](apps/web/src/features/resources/adapters.ts#L151)，[版本 sha256](crates/server/control/src/resources/publication.rs#L210)应与 documentHash 比较，不能用 sourceHash。不能从版本存在推定本次发布人。

**验收**　首次只校验一次。已确认同候选存在时新增校验和发布均为零。单独编译、已有证明的合法重放保持。换稿、切工作区、失权、引擎变化、并发及丢回包不误报本人刚刚发布，也不自动推进下游步骤。

<a id="issue-44"></a>

### 44 · P2　数据集 V2 字段名在编辑和导入时可达 160 字符，服务端只接受 100

**证据**　[DatasetFieldsV2](packages/contracts/schemas/platform-v1.schema.json#L3328)复用上限 160 的 [Key](packages/contracts/schemas/platform-v1.schema.json#L131)。[编辑](apps/web/src/features/resources/datasets/DatasetFields.tsx#L89)、[改名](apps/web/src/features/resources/datasets/DatasetFields.tsx#L449)、[导入映射](apps/web/src/features/resources/datasets/dataset-import.ts#L60)、[表头](apps/web/src/features/resources/datasets/dataset-import.ts#L202)和 [JSON 推导](apps/web/src/features/resources/datasets/dataset-import.ts#L688)沿用它。[草稿](crates/server/assets/src/authoring.rs#L107)与[预检](crates/server/assets/src/authoring/preflight.rs#L156)调用 [public_field](crates/server/assets/src/datasets.rs#L84)，[readable](crates/server/assets/src/lib.rs#L91)限制 100 字符。桌面[列键生成](apps/desktop/src/renderer/features/recording/annotation-data.ts#L31)另允许 141 字符并可继续加序号，[预览](apps/desktop/src/renderer/features/recording/AnnotationDataPanel.tsx#L47)与[生成字段](apps/desktop/src/renderer/features/recording/annotation-data.ts#L48)共用它。

**为什么要改**　一个由 101 个小写 a 组成的未占用字段名能通过前端格式检查，并可写入本地字段和行值，随后被服务端拒绝。此反例不涉及敏感词。通用 Key 同时服务[数据行标识](apps/web/src/features/resources/datasets/DatasetFields.tsx#L712)，统一缩到 100 会误伤其他字段。

**怎么改**　仅写入时复用现有 Key 格式并检查字段名不超过 100。保留宽读定义和行键。Web 在改变字段、行值和[应用 JSON](apps/web/src/features/resources/ResourceEditorView.tsx#L616)之前报错，保存再核对。[导入已有错误时不提供映射](apps/web/src/features/resources/datasets/DatasetImportRows.tsx#L602)，应明确行、原列、原因并要求修正源后重检。桌面按现有列键生成规则检查最终含后缀的键，展示原名与目标名，避免碰撞和静默截断。

**验收**　100 字符合法字段可保存并查询，101 字符在改写行之前提示。保留 160 字符行键。超长列与同前缀列不发生截断覆盖，既有版本和本地快照仍能只读打开。

<a id="issue-45"></a>

### 45 · P2　托管编辑器最多展示 12 条诊断，V1 数据集仍构造后续全部行错误

**证据**　[V1 行与列结构](packages/contracts/schemas/platform-v1.schema.json#L3279)允许 values 为不含声明列的 JSON 对象。[草稿入口](crates/server/assets/src/authoring.rs#L107)的静态行预检由 source.kind 触发。[托管编译](crates/server/control/src/maintenance.rs#L263)进入 [editor.mjs](packages/compiler/src/editor.mjs#L25)，先 analyze 再截 12 条。[编译校验](packages/compiler/src/validate.ts#L1042)未传数量限制，[validateDataset](packages/contracts/src/dataset.ts#L34)默认无限。V1 分支每行重新枚举 columns，传入有限值也只限制 push，循环仍继续。

**为什么要改**　在结构和摘要正确、没有更早诊断的快照中，V1 声明 5 列，3 行的键互异且 values 都为空对象，就会生成 15 条缺列诊断，最终只取前 12 条。错误密集时，后续遍历和构造无法改变本次反馈。不能据此断言编译已超时。

**怎么改**　仅托管入口传入诊断数 12。在 [analyze](packages/compiler/src/validate.ts#L93) 每次进入 V1 语义校验时扣掉已有诊断，已满只跳过该次 V1 收集。重复键仍先行，再枚举一次列，在两个遍历中达限即停。保留结构与摘要检查、V2 校验、HTTP 依赖和[可达性遍历](packages/compiler/src/validate.ts#L1167)。

**验收**　比较优化前的前 12 条与优化后的代码、路径、消息及顺序。坏输入始终不能出包，有效输入仍完整校验。分别覆盖 V1、V2、多个数据集、非托管调用和前序已有错误。

### Skill 版本、会话默认值与执行回执

<a id="issue-46"></a>

### 46 · P2　个人库允许用旧修订管理整项 Skill，工作区还会对缺少授权行的版本显示管理按钮

**证据**　[列表](crates/server/control/src/skills.rs#L47)按版本返回，管理模式包含管理员自己尚无工作区授权行的版本，缺行时 permitted 也为真。[个人库按钮](apps/web/src/features/agent/SkillLibrary.tsx#L216)用[行修订上传](apps/web/src/features/agent/SkillLibrary.tsx#L365)或[操作整项](apps/web/src/features/agent/SkillLibrary.tsx#L123)。两者均调用 [owner](crates/server/control/src/skills.rs#L69) 比较全局最高修订，见[账户变更](crates/server/control/src/skills.rs#L117)和[上传事务](crates/server/control/src/skills.rs#L165)。[工作区按钮](apps/web/src/features/agent/SkillLibrary.tsx#L259)未区分授权行是否存在。[管理更新](crates/server/control/src/skills.rs#L371)要求更新一行，而[所有者共享及申请审批](crates/server/control/src/skills.rs#L354)可以创建授权行。

**为什么要改**　存在 V1、V2 时，即使搜索结果只有 V1，从 V1 发起整项操作仍会冲突。管理员自己的私有版本缺少授权行时，工作区停用操作无法更新目标。脚本版本上的批准操作也受此限制。历史版本的预览、共享仍有独立价值。

**怎么改**　仅在所有者的个人库返回 isLatest，按同一 skill_id 的全部修订计算。仅在获准的工作区管理列表返回 hasGrant，直接判断 g.id。前者控制新版本与整项启停、删除。后者结合[整项仍启用的条件](crates/server/control/src/skills.rs#L350)控制管理员批准和工作区启停。预览、所有者共享与申请保留各自的资格。缺少授权行不等于版本不可查看。

**验收**　V1 在筛选后是唯一结果但已有 V2，不能从 V1 发起整项写入。只共享了 V1 时，其他用户的列表不能透露是否存在私有 V2。管理员本人无授权行的私有版本可按原规则发起共享或申请，建立授权后再显示适用管理操作。

<a id="issue-47"></a>

### 47 · P2　删除默认 Skill 后，设置页缺少移除入口，继承旧快照的对话可能无法发送

**证据**　[删除](crates/server/control/src/skills.rs#L120)标记整项并撤销共享，[管理列表](crates/server/control/src/skills.rs#L47)排除已删除项。[设置页](apps/web/src/features/agent/AgentPreferences.tsx#L190)只通过[可见行的移除按钮](apps/web/src/features/agent/SkillLibrary.tsx#L282)更新 defaultSkills，[保存](crates/server/control/src/skills.rs#L240)却逐项要求仍可用且共享。[建会话](crates/server/control/src/providers/assistant.rs#L152)复制当时设置，[未传版本时](crates/server/control/src/skills.rs#L457)继续读取会话副本并[复核版本](crates/server/control/src/skills.rs#L270)。

**为什么要改**　将唯一默认版本设为 A，创建对话后删除 A。刷新设置页只改名称时仍提交 A，已没有该行可移除。旧会话在[提交前取默认版本](crates/server/control/src/providers/assistant/turns.rs#L384)，[命中缓存前也会检查权限](crates/server/control/src/skills.rs#L293)。[清空按钮](apps/web/src/features/agent/AgentPreferences.tsx#L245)只在显式选择非空时出现。目录为空且保持继承时无法直接改为空数组。若还有其他可选版本，可先选再清空。取消共享后管理行可能仍在，所有者也可能继续有权使用，不等同于删除。

**怎么改**　设置页依据配置中最多 8 个 ID 提供独立移除与清空，不把未出现在搜索页的项当成失效。普通对话选择器明确区分继承会话默认、显式不用、指定列表，分别传缺省、[] 和选定 ID。沿用[现有选择状态](apps/web/src/features/agent/conversation/Conversation.tsx#L223)在当前组件内持续生效，直到用户更改或[按会话 ID 重新挂载](apps/web/src/features/agent/AgentWorkspaceView.tsx#L552)。

**验收**　唯一默认项删除后能主动移除并保存。旧会话继承时仍拒绝失效版本，明确传 [] 且其他前提满足时不加载 Skill。切回继承时继续读该会话原快照。跨页选择、显式拒绝和确认提案的语义不变。

<a id="issue-48"></a>

### 48 · P2　请求等待被取消时，沙箱可继续清理，脚本执行回执却可能停在 RUNNING

**证据**　[执行入口](crates/server/control/src/skills.rs#L434)先提交 RUNNING 和审计，等待沙箱返回后才由请求更新 DONE 或 FAILED。[沙箱](crates/server/control/src/skills/sandbox.rs#L9)单独 spawn 执行，[超时与清理](crates/server/control/src/skills/sandbox.rs#L101)也在子任务内。[执行记录表](database/mysql/migrations/0043_analysis/up.sql#L149)有状态与时间戳，[后台轮询](crates/server/control/src/maintenance.rs#L504)未处理滞留的脚本回执。

**为什么要改**　如果请求任务在等待中被取消，沙箱仍可完成清理，调用方不再执行之后的 UPDATE。进程在提交后中断或结算写失败也会留下 RUNNING。这里指持久记录不准确，未据此判定容器仍运行，也没有假设断开连接必然取消请求。

**怎么改**　把已有执行回执的提交、调用 sandbox::run 和有条件写回包在同一个可独立完成的业务任务里。明确提交成功后才执行脚本。保留内层沙箱的超时、异常转换和清理，每次已提交的业务任务只调用一次沙箱，不承诺不同 HTTP 请求之间自动去重。请求仅等待并在释放输出前复核授权。进程崩溃、提交结果未知和数据库持续不可用仍需单独核对。

**验收**　在业务任务交接后分别取消等待者、令沙箱成功或失败，数据库可用时回执独立收敛。提交失败或结果未知不启动脚本。结算写失败不返回成功、不重跑。已失去权限的调用方拿不到脚本输出。

### 桌面录制、临时查询与离线 Agent

<a id="issue-49"></a>

### 49 · P1　桌面录制关闭时可能漏掉已捕获、尚未写入草稿的最后几步

**证据**　[录制模式](apps/desktop/recorder/isolated.mjs#L58)下[符合条件的动作](apps/desktop/recorder/browser.mjs#L106)进入导出步骤和[事件队列](apps/desktop/recorder/browser.mjs#L67)，[poll](apps/desktop/recorder/browser.mjs#L158)一次取走至多 16 条。[渲染桥](apps/desktop/src/renderer/ipc/recording.ts#L12)在上次回复后 500 毫秒再查，[关闭](apps/desktop/src/renderer/ipc/recording.ts#L45)先清 active，忽略在途回复。[子进程](apps/desktop/recorder/main.mjs#L18)只返回 source，[宿主](apps/desktop/src-tauri/src/recording.rs#L405)写 .mjs 后返回空对象。[草稿写入](apps/desktop/src/renderer/features/recording/RecordingWorkspace.tsx#L262)异步发出，同 ID 修改时不重置 draftSaved，失败由 catch 处理。[复制](apps/desktop/src/renderer/features/recording/RecordingWorkspace.tsx#L969)依赖这个标志。

**为什么要改**　在正常录制、草稿未达上限时，点击已入队就立即关闭，或者积压 17 个可入稿的事件、只取一批就关闭。最后的点击可出现在导出脚本里，却没进可继续编辑的草稿。已经取走但尚未送达的批次也有同样的窗口。

**怎么改**　正常结束时冻结该会话采集，停止定时调度，保留订阅，串行交付在途回复和剩余批次，沿用[按事件 ID 去重](apps/desktop/src/renderer/features/recording/draft-model.ts#L60)。冻结后等待最终快照的真实写入结果。冲突时直接将冻结快照[复制为新 ID](apps/desktop/src/renderer/features/recording/draft-model.ts#L42)，新稿确认后再切换，无需原稿先保存成功。脚本导出结果另行显示。

**验收**　正常关闭时 0、1、16、17 条、在途回复及双击关闭均按原序入稿一次。写失败不报已保存，原稿冲突仍可另存。区分正常切页、撤权及[强制卸载](apps/desktop/src/renderer/features/recording/RecordingWorkspace.tsx#L361)。进程异常退出时只能确认已保存的版本。

<a id="issue-50"></a>

### 50 · P2　录制选择源过期后，重试仍然使用已经失效的表 ID

**证据**　[本机表](apps/desktop/src-tauri/src/recording/choices.rs#L8)空闲期限为 30 分钟。[每次操作先清理过期项](apps/desktop/src-tauri/src/recording/choices.rs#L73)，[entry](apps/desktop/src-tauri/src/recording/choices.rs#L149)把找不到表和修订不符都映射为 STALE_TABLE_QUERY。[宿主](apps/desktop/src-tauri/src/recording.rs#L568)和[渲染桥](apps/desktop/src/renderer/ipc/recording.ts#L56)转交结果。[选择器重试](apps/desktop/src/renderer/features/recording/source-choices.tsx#L107)只在 EXPIRED 或 NOT_FOUND 时重建，[绑定确认](apps/desktop/src/renderer/features/recording/AnnotationDataPanel.tsx#L132)也按此识别。

**为什么要改**　保持同一来源，空闲到期后翻页，物理表已删除，重试仍读原 ID。即使触发重建，[ready 只匹配身份](apps/desktop/src/renderer/features/recording/source-choices.tsx#L90)，重建失败仍可能拿到上一代读取器。[page](apps/desktop/src/renderer/features/recording/source-choices.tsx#L67)也缺少 select 已有的关闭检查。把全部 STALE 当过期会混淆旧修订与表缺失。

**怎么改**　仅对只读 choices、choice 区分缺失 TABLE_QUERY_NOT_FOUND 和版本冲突 STALE_TABLE_QUERY。重建时按来源身份和重试代次使旧读取器失效，翻页前后均检查仍有效。保持逻辑 sourceKey 稳定，避免[查询键改变导致页码重置](apps/web/src/components/collection-page.tsx#L39)。新物理 ID 就绪后刷新，列绑定需重新确认。

**验收**　分别验证到期、主动关闭、错误修订、切换工作区和权限拒绝。有效页面在用户重试后取得新 ID 并保留查询条件。已关闭读取器不复活，旧修订不自动重放。

<a id="issue-51"></a>

### 51 · P2　离线历史把已在停止或结算的任务继续显示为可取消

**证据**　[本机历史查询](crates/runtime/agent/src/reports.rs#L48)把非隔离且 report 为空的行投影为 RUNNING，[离线导出](crates/runtime/agent/src/offline.rs#L192)落盘后才写 report。[历史页](apps/desktop/src/renderer/features/reports/LocalHistory.tsx#L37)定时更新并[按 RUNNING 显示取消](apps/desktop/src/renderer/features/reports/LocalHistory.tsx#L155)。[取消命令](crates/runtime/agent/src/offline/desktop.rs#L61)要求未释放且处于准备或运行阶段，首次取消就写入 STOPPING。[阶段映射](crates/runtime/agent/src/journal.rs#L47)另有 SETTLING。

**为什么要改**　取消已受理但报告尚未导出时，刷新仍可出现取消按钮，再次提交会被 Agent 正确拒绝。结算期间也有同样现象。现有筛选状态不能单独说明某个操作是否可用。

**怎么改**　保留原筛选三态。[独立读任务](crates/runtime/agent/src/ipc.rs#L107)拿不到 executing，历史行只能增加可选的 phaseAllowsCancel，表示状态为 RUNNING、未释放且原映射是 preparing 或 running。写入口继续[检查执行句柄](crates/runtime/agent/src/offline/desktop.rs#L127)、目标、启动取消条件及原子状态转换。

**验收**　PREPARING、ACTIVATED、RUNNING 依原阶段映射显示操作，STOPPING、SETTLING、已释放、隔离或完成时隐藏。读后状态变化时旧请求仍被拒绝，不重复发送停止信号。

<a id="issue-52"></a>

### 52 · P1　离线报告写满磁盘后，接单退避没有限制同一尝试反复导出

**证据**　[常驻协调器](crates/runtime/agent/src/lib.rs#L264)在线结算失败会登记按尝试的 retry，离线导出却直接用 `await?` 返回。[导出](crates/runtime/agent/src/offline.rs#L192)先持久化文件，再更新队列和关闭尝试。[空间不足处理](crates/runtime/agent/src/lib.rs#L298)推迟接单 30 秒并把 journal_empty 置为假，[下一轮](crates/runtime/agent/src/lib.rs#L319)仍先 supervise，定时器为 [200 毫秒](crates/runtime/agent/src/lib.rs#L430)。[文件写入](crates/runtime/agent/src/profile.rs#L58)每次独占创建新临时文件，写、同步或改名返回错误时没有清理步骤。

**为什么要改**　写入报空间不足后尝试仍在 SETTLING，后续监督仍可再导出并遗留临时文件。200 毫秒是调度间隔。另有中间状态，[队列写入和尝试关闭](crates/runtime/agent/src/offline.rs#L206)分开发生，[同步](crates/runtime/agent/src/offline.rs#L218)可读到已有报告但还没关闭的队列。不能假设失败就没有文件、报告或回执。非容量故障仍可走[统一停止](crates/runtime/agent/src/lib.rs#L446)。

**怎么改**　常驻协调器仅对[已确认离线](crates/runtime/agent/src/journal.rs#L205)且 [is_full](crates/runtime/agent/src/journal.rs#L17) 的错误登记该尝试的退避，沿用接单限制，继续监督其他记录。只清理本次独占创建且未发布的临时文件。正式文件成功后，在一个 SQLite 短事务内写入队列并有条件关闭原尝试。保留旧半完成记录的核对路径。

**验收**　在建文件、写、同步、改名和目录同步各处区分错误，退避期内不再导出同一尝试。恢复后原尝试完成一次本地结算，不重复 START，不提前释放或销毁证据。显式停止、权限和完整性错误仍按原路径处理。

### 需求位置与附件传输契约

<a id="issue-53"></a>

### 53 · P2　单文件预览保留原始行号，但建链表单拒绝第 25,001 行

**证据**　[Markdown 提取](crates/server/assets/src/import.rs#L93)先按实际行编号，[cite](crates/server/assets/src/import.rs#L67)忽略空白行，只将非空锚点计入 10,000 条上限。[单文件预览](crates/server/control/src/documents/citations.rs#L47)保留实际行号，[原文展示](apps/web/src/features/resources/RequirementBody.tsx#L18)直接显示。平台的[预览行](packages/contracts/schemas/platform-v1.schema.json#L10170)只设下限，但[关联位置](packages/contracts/schemas/platform-v1.schema.json#L8507)和[表单](apps/web/src/features/resources/RequirementLinks.tsx#L333)限制为 25,000。[控制服务生成输入](tools/contract-generator/generate.mjs#L1132)要求正整数，[写入](crates/server/control/src/documents/citations.rs#L179)按当前版本的实际位置匹配。

**为什么要改**　单个 Markdown 文件含 25,000 个换行再接一行正文，只有一个有效锚点，却在预览中显示为 25,001。用户照抄显示的行号会被表单约束拦住。即使文件名完全普通也会发生，与 39 的多附件归属不同。

**怎么改**　移除平台 RequirementLocation.line 和 [Web 数字控件](apps/web/src/features/resources/RequirementLinks.tsx#L343)的固定上限。Web [转换后](apps/web/src/features/resources/RequirementLinks.tsx#L137)检查正的安全整数。读写共用该位置定义，保留服务端按授权版本精确匹配。[已许可的桌面操作](apps/desktop/src/shared/operations.generated.json#L1029)还使用[生成的上限](apps/desktop/src/shared/validation.generated.json#L8798)，须同步更新[宿主校验](apps/desktop/src-tauri/src/operations.rs#L502)。

**验收**　分别在 24,999、25,000、25,001 行放正文。预览、输入、写入、链接列表回读的位置一致。空白处、零、负数、小数、超出当前版本的位置不得建立链接。

<a id="issue-54"></a>

### 54 · P2　需求和缺陷的控制服务声明遗漏分块引用，平台导入条件和附件名称范围也有差异

**证据**　[Web 分块上传](apps/web/src/transport/attachment-upload.ts#L28)后，[需求](apps/web/src/features/resources/RequirementsPage.tsx#L618)和[缺陷](apps/web/src/features/quality/defects/TestDefectsPage.tsx#L489)提交 uploadId 与 sha256。[服务端](crates/server/control/src/attachment_uploads.rs#L177)接受内联或引用。[生成器的需求文件](tools/contract-generator/generate.mjs#L1118)与[缺陷附件](tools/contract-generator/generate.mjs#L1873)只声明 dataBase64，名称上限 255，参见[生成结果](contracts/openapi/v1/openapi.yaml#L6954)。平台的[需求](packages/contracts/schemas/platform-v1.schema.json#L10085)和[缺陷](packages/contracts/schemas/platform-v1.schema.json#L8381)都有两种形态，上限 180。[平台需求导入](packages/contracts/schemas/platform-v1.schema.json#L10142)还允许缺 title 和小写 key，[解析](crates/server/control/src/documents.rs#L9)与[输入校验](crates/server/control/src/documents.rs#L63)要求标题和[大写格式键](crates/server/assets/src/lib.rs#L17)。

**为什么要改**　按控制服务声明校验会排除页面真实引用，按平台声明又可能构造缺标题或小写键的无效请求。181 字符普通 Markdown 文件名可满足[需求检查](crates/server/assets/src/import.rs#L27)及[缺陷检查](crates/server/assets/src/quality.rs#L518)，[需求](database/mysql/assets.sql#L79)和[缺陷](database/mysql/assets.sql#L224)的文件名列也可存 255 字符。该名称却超过[需求页面](apps/web/src/features/resources/RequirementsPage.tsx#L566)、[缺陷页面](apps/web/src/features/quality/defects/TestDefectsPage.tsx#L570)及[详情声明](packages/contracts/schemas/platform-v1.schema.json#L10218)的 180 字符上限。助手[实际检查](crates/server/control/src/providers/assistant/files.rs#L20)和[附件详情](packages/contracts/schemas/platform-v1.schema.json#L10316)也有同一长度差异。以上说明契约存在分歧，不能推出页面当前一定上传失败。

**怎么改**　在 file、files.items、attachments.items 各自定义互斥的内联和引用对象。需求有 mediaType，缺陷不带，均拒绝额外字段。[同批](crates/server/control/src/attachment_uploads.rs#L270)可混用不同形态的合规对象，引用 ID 不可重复。平台仅收紧需求导入的标题和键。先让读者兼容服务端范围，再按用途统一写入长度。媒体类型、路径、用途、身份、摘要、文件和整体请求容量继续独立检查。

**验收**　将真实请求和反例逐个对照控制声明、平台声明、宿主与 Rust。覆盖标题缺失、空白、小写键、两种形态混合成批、单对象混字段、重复 ID、跨用途、过期及名称 180／181／255／256 字符。拒绝不生成业务行或成功回执。已暂存分块与业务提交分开核对。

<a id="target-tree"></a>

## 十一、目标目录树

[Cargo 工作区](Cargo.toml#L1)已区分应用、共享 crate 和单独构建的 Tauri。[pnpm 工作区](pnpm-workspace.yaml#L1)已覆盖两个界面、共享包和端到端测试。[发布清单](distribution/products.json#L1)按产品装配不同进程。目标树沿用这些入口，避免为整理目录同时改变部署、升级和故障恢复方式。

树中 `+` 表示拟新增的文件或目录，`↳` 表示从现有实现拆出或移动，`G` 表示由生成器维护。大括号并列同级文件，省略未受影响的子树。新文件只随相应阶段产生，不提前建立空目录。第 11.2 节列出组件可独立维护时的拆分位置，未达到第 16.4 节条件时保留原文件。SQLite 新索引以 T15 测量结果为准。

### 11.1 应用、服务和本地进程

```text
VeriQ/
├── apps/
│   ├── server/src/
│   │   ├── main.rs、lib.rs、bin/                 HTTP、常驻角色、管理及一次性命令
│   │   └── shutdown.rs                       +  进程信号与停止通知
│   ├── cli/src/{main,enroll,local,private_file}.rs   ↳ local、private_file
│   ├── mcp/src/main.rs
│   ├── agent/src/main.rs
│   ├── supervisor/src/supervisor.rs
│   ├── web/                                     见 11.2
│   └── desktop/
│       ├── src-tauri/
│       │   ├── Cargo.toml、Cargo.lock
│       │   ├── operations.json               +  经批准的桌面操作映射
│       │   └── src/{operations,ipc,artifact,enrollment}.rs
│       └── src/                                 见 11.2
└── crates/
    ├── server/
    │   ├── control/
    │   │   ├── build.rs                      +  嵌入有序 MySQL 迁移
    │   │   └── src/
    │   │       ├── lib.rs、pools.rs              服务装配、HTTP 入口与连接池选择
    │   │       ├── {protocol,routes}.rs       G  保持现有生成位置
    │   │       ├── {database,migrations}.rs   ↳  建池、迁移及版本校验
    │   │       ├── auth.rs、auth/authorized.rs ↳  身份解析、已授权请求分派
    │   │       ├── device_access.rs、device_access/manage.rs  ↳ 设备操作
    │   │       ├── preferences.rs、collection.rs
    │   │       ├── jobs.rs、console_plans.rs、runtime.rs
    │   │       ├── run_query.rs               ↳  运行阶段和结果查询
    │   │       ├── reports.rs
    │   │       ├── reports/
    │   │       │   ├── {ci,document,timeline}.rs
    │   │       │   ├── archive.rs             ↳
    │   │       │   └── timeline/query.rs      ↳
    │   │       ├── providers/{calls,history}.rs      到期判断保留在 calls
    │   │       ├── providers/assistant/           对话、任务和诊断
    │   │       ├── {maintenance,notifications,dashboard,audit_read}.rs
    │   │       └── evidence/、tables.rs、retention.rs
    │   ├── plans/src/{lib,sequential}.rs      ↳  串行推进与重试资格
    │   ├── audit-write/{Cargo.toml,src/lib.rs} +  共用审计写入
    │   └── assets/、identity/、intelligence/、delivery/
    ├── contracts/
    │   ├── desktop/src/{lib,agent_reply}.rs   ↳  本地回执解码
    │   └── worker/src/{lib,engine}.rs          G  engine 由引擎清单派生
    ├── runtime/agent/src/{lib,ipc,journal,inventory,reports}.rs
    ├── platform/{linux,native}/
    └── foundation/{clock,crypto,telemetry}/
```

### 11.2 界面、编译器和执行包

```text
apps/
├── web/
│   ├── src/
│   │   ├── main.tsx、desktop.ts                    浏览器与桌面视图入口
│   │   ├── desktop-adapters.ts                  +  只导出适配器和宿主安装接口
│   │   ├── app/、i18n/、components/                启动装配、语言和 Web 控件
│   │   ├── transport/{api,control}.ts
│   │   ├── lib/request-intent.ts                +  未决操作标识
│   │   ├── generated/control-client.ts             G
│   │   └── features/
│   │       ├── reports/
│   │       │   ├── ReportPage.tsx、adapters.ts、ReportEvidenceActions.tsx
│   │       │   ├── {RunHistory,ReportView,ReportEvidenceTabs}.tsx  ↳
│   │       │   ├── {ReportAttempts,AttemptDetails}.tsx            ↳
│   │       │   └── useReportSubscription.ts                      ↳
│   │       ├── runs/
│   │       │   ├── ExecutionPlansPage.tsx
│   │       │   ├── {PlanEditor,PlanChoices,ServiceAccounts,TokenIssueDialog}.tsx  ↳
│   │       │   └── plan-queries.ts、usePlanTrigger.ts             ↳
│   │       └── workspaces/、runtimes/、ai/、audit/、quality/
│   └── tests/unit/transport/control.test.ts      ↳
└── desktop/src/
    ├── shared/bridge.ts
    ├── shared/{operations.generated.ts,operations.generated.json,validation.generated.json}  G
    ├── renderer/
    │   ├── src.tsx、app/App.tsx
    │   ├── ipc/{tauri,operation,adapters,local-query}.ts
    │   └── features/reports/{cloud-reports,local-reports}.ts    ↳ local-reports
    └── recording/                                 隔离录制入口
packages/
├── ui/src/{index.tsx,Button.tsx,Tooltip.tsx}     ↳ Button
├── contracts/{schemas,openapi,scripts,src}/
├── compiler/src/{validate.ts,compile.ts,control.mjs,editor.mjs}
├── runner-sdk/src/
│   ├── register-case.ts、evidence.ts、observers/network.ts
│   ├── managed.mjs、managed.d.mts                + 类型声明
│   └── redaction.mjs、redaction.d.mts            ↳ 纯脱敏逻辑和声明
└── runner-worker/src/{main,execution,capture,engine.generated}.ts  G 仅 engine.generated
```

### 11.3 契约、数据、测试与交付

```text
contracts/
├── schemas/runtime/v1/                            现有运行协议输入
├── runtime/engines.json                        +  版本、平台别名、浏览器相对路径
├── fixtures/preference-fields.json               生产排序字段输入，保留原路径
├── openapi/v1/openapi.yaml                     G  控制服务接口
└── fixtures/                                     示例与测试输入
database/
├── mysql/
│   ├── versions.tsv                            +  版本及组成文件的有序清单
│   ├── migrations/                               保留既有版本，后续只追加
│   └── {assets,intelligence,identity,delivery,plans,column-inventory}.sql
└── sqlite/
    ├── runtime/migrations/                        为活动任务索引追加版本
    └── recording/migrations/                      桌面录制库原位保留
tools/{architecture-check,contract-generator}/
scripts/check_ts_boundaries.mjs
distribution/{products.json,release.mjs}
tests/{contracts,integration,e2e}/
```

只列出与本方案有关的受控输入和文件。数据库初版的五个分片继续留在原路径，column-inventory.sql 继续用于结构检查。顶层同名目录、构建缓存和本地数据不能只凭名称认定为可删除内容，本方案没有批量清理步骤。

### 11.4 新增问题涉及的原有目录（38–54）

这些目录继续沿用现有位置。重构集中在已有函数、投影与调用顺序，避免为一次校验或一次状态交接另建包。下列为目标树的补充视图。

```text
crates/server/
├── assets/src/{requirements,import,quality,authoring,datasets}.rs
└── control/src/
    ├── documents.rs、documents/citations.rs、defects.rs、defects/query_views.rs
    ├── resources/{snapshot,publication,compiler}.rs
    ├── skills.rs、skills/sandbox.rs、maintenance.rs
    └── providers/assistant.rs、providers/assistant/{files,turns}.rs
packages/
├── contracts/{schemas/platform-v1.schema.json,src/{index,dataset,attachment-limits}.ts}
└── compiler/src/{editor.mjs,validate.ts,diagnostics.ts}
apps/web/src/features/
├── resources/{ResourceEditorView.tsx,RequirementLinks.tsx,datasets/}
├── quality/defects/TestDefectsPage.tsx
└── agent/{SkillLibrary.tsx,AgentPreferences.tsx,conversation/}
apps/desktop/
├── recorder/{browser,main}.mjs
├── scripts/generate-operations.mjs
├── src-tauri/src/{recording.rs,recording/choices.rs,operations.rs}
└── src/{shared/{bridge.ts,validation.generated.json},renderer/{app/App.tsx,ipc/,features/{recording/,reports/}}}
crates/runtime/agent/src/
└── lib.rs、journal.rs、reports.rs、offline.rs、offline/desktop.rs、profile.rs、ipc.rs
```

<a id="architecture"></a>

## 十二、模块职责和技术架构

### 12.1 把变化集中到能独立作决定的位置

下表把前十章的证据连接到目标结构。一个模块可以同时负责紧密关联的读取和写入。只有当调用者、变化原因或事务边界明显不同，才拆开实现。

| 当前依赖与问题 | 建议由谁负责 | 第一步及完成标志 |
| --- | --- | --- |
| 04–07、32　运行状态在 [reports](crates/server/control/src/reports.rs#L45)，最终尝试和结果在 [console_plans](crates/server/control/src/console_plans.rs#L595)。[质量看板](crates/server/control/src/dashboard.rs#L90)同时引用两者，[通知](crates/server/control/src/notifications.rs#L108)只取结果 | 在 control 内新增运行查询模块，成对提供阶段与可选终态结果。计划模块保留重试资格与串行推进，视图负责订阅生命周期 | 先迁移通知与报告的公共查询，保留[看板的调试过滤](crates/server/control/src/dashboard.rs#L92)和 [CI 的逐任务粒度](crates/server/control/src/reports/ci.rs#L83)。未完成的动态视图不显示最终通过，已保存的历史文档保持原版本 |
| 21、31、35　桌面入口混合基础组件、业务适配器和初始化，证据操作靠浏览顺序补参数 | packages/ui 负责控件语义。报告模块拥有带类型的只读接口。Web 与桌面分别在各自启动入口装配传输和语言 | 先透传 runId，再拆纯适配器入口。仅导入转换函数不加载视图，打开任一证据页无需预读用例 |
| 23–26、33　服务初始化、路由、鉴权、事务、结算与审计互相交织 | apps/server 选择角色和命令。control 负责请求及事务编排。业务模块决定状态转换。下层数据库模块提供共享写入 | 从迁移命令和设备路由分别试点。无需修改身份解析就能调整设备查询，日志格式变动不改变授权 |
| 27–30　生产字段表、桌面操作、IPC 回执和引擎版本在各端重复声明 | 按协议分别维护表排序能力、桌面桥接、Agent 回执及引擎清单。公开字段与平台数据可共享，宿主和服务端各自掌握许可决定 | 优先修复已有分歧的设备排序和 IPC 回执，随后按通道核对生成结果。新增服务端能力不会自动成为桌面权限 |
| 18、22、36　开发目录、发布包与数据库历史输入的界限不清 | 自有包声明运行入口，distribution 维护运行文件范围、装配与独立校验，database/mysql 保存不可变版本输入 | 先固定现有运行入口和迁移摘要，再切换清单。无关文件不影响交付，已安装数据库的历史版本仍可核验 |
| 34、37　图表分桶参与决定实际查询范围，内部诊断还依赖页面分页格式 | 数据访问模块接收有类型的时间范围、尝试集合和读取上限。各页面或助手负责最终输出结构 | 先分离过滤范围与展示，再缩小诊断查询。修改页面分页默认值不改变助手采样数量 |

### 12.2 编译期依赖

下图中 A → B 表示 A 导入或链接 B。只画对重构有影响的依赖，省略日志、时间等通用库。进程之间的网络、IPC 和子进程通信另列。

```text
apps/server → control → plans → assets
                      → intelligence → assets
                      → identity、delivery、assets
control、plans、identity → audit-write → SQLx
apps/mcp → intelligence

apps/agent → runtime/agent → desktop-contract、worker-contract、platform/native
apps/cli → desktop-contract、platform/native
apps/supervisor → worker-contract、platform/native
apps/desktop/src-tauri → desktop-contract、worker-contract、platform/native
control → worker-contract

桌面 renderer → @veriq/web/{desktop,adapters,control} 的公开导出
Web 视图 → 业务适配器 → transport/api → transport/control
Web 视图 → @veriq/ui、@veriq/contracts
runner-worker → @veriq/runner-sdk/{managed,redaction}
runner-sdk、compiler → @veriq/contracts
```

| 边界 | 为什么保留或调整 | 如何约束 |
| --- | --- | --- |
| 服务端 | [control 的依赖](crates/server/control/Cargo.toml#L33)、[plans](crates/server/plans/Cargo.toml#L16)、[intelligence](crates/server/intelligence/Cargo.toml#L20)和 [MCP](apps/mcp/Cargo.toml#L15)已有独立调用者。把业务判断写成 HTTP 处理器会使其他入口难以复用 | 计划的串行资格进入 plans，调用方传入已开启的数据库事务。plans 不接收 Axum Request 或 control 的 Access。控制层将领域错误映射为原有响应 |
| 审计写入 | 三个 crate 都需要成对写入审计和待投递事件。放在 control 会使其下游反向依赖 control，放在 assets 会让身份功能依赖资产功能 | 只新增 audit-write 这个小库，输入为已借用的连接和事件参数。它没有路由、连接池、后台线程或独立提交权。仅单个 crate 使用的代码留在本地 |
| 进程契约 | [Agent](crates/runtime/agent/Cargo.toml#L8)与 [Tauri](apps/desktop/src-tauri/Cargo.toml#L18)已共用桌面协议。[Supervisor](apps/supervisor/Cargo.toml#L9)和 [control](crates/server/control/Cargo.toml#L8)已共用 Worker 协议 | 只共享结构、版本与解码。补 CLI 对桌面协议、Agent 和 Tauri 对 Worker 协议的依赖。平台访问、授权、排队和停止权留在调用方。根工作区与 Tauri 分别核对依赖和锁文件 |
| 界面 | [桌面入口](apps/web/src/desktop.ts#L6)已有可复用视图，[桌面应用](apps/desktop/package.json#L12)已经依赖 Web 包 | 允许桌面经明确导出消费 Web 实现。Web 不导入桌面进程代码，UI 包不依赖业务应用。基础控件不接收工作区或宿主对象。两个应用继续分别构建 |
| 自动检查 | [Rust 依赖检查](tools/architecture-check/check.mjs#L5)检查工作区包，[TS 检查](scripts/check_ts_boundaries.mjs#L87)只对部分导出直接解析源路径。Tauri 独立清单和动态加载无法靠根依赖图完全覆盖 | 扩充现有检查的清单和入口，分别对根 Rust、Tauri、浏览器、桌面渲染、隔离录制及发布暂存区验收。对新增依赖只检查真实存在的反向引用、跨包私有路径和初始化循环 |

### 12.3 运行时调用与数据所有权

| 调用链 | 决定由谁作出 | 失败时保留什么 |
| --- | --- | --- |
| 发起执行：Web 或桌面 → HTTP → control → plans → MySQL | 界面保留一次确认的请求标识。服务端在事务内核对主体、目标与原请求摘要，只有带版本前提的入口才校验预期版本。见 04、13、14 | 回执丢失保留原意图。明确拒绝不写成功回执。重试资格由当前状态决定 |
| 本机执行：CLI 或 Tauri → Agent → Supervisor → Worker → SDK | [Agent 的领取循环](crates/runtime/agent/src/lib.rs#L319)持有本机任务状态，[Supervisor](apps/supervisor/src/supervisor.rs#L226)处理进程退出和证明，Worker 启动浏览器，SDK 执行步骤。服务端独立校验租约和尝试代次 | 结果未知时保留日志和未解决的尝试。单次取消只影响对应尝试，不能因界面关闭而释放未确认停止的槽位 |
| 结果消费：运行查询 → 报告、通知、看板、助手 → 各自的界面 | 公共查询负责阶段和结果，消费者负责粒度、可见性和展示。原始文件由宿主或服务端核验后处理 | 报告可以先于归档可用。清理保留结束时间和历史引用。撤权后即使仍有旧文件 ID 也不能读取 |
| 长耗时操作：短事务登记 → 外部工作 → 短事务复核并结算 | [模型生成](crates/server/control/src/providers/calls.rs#L216)已经具有这三个步骤。保留外部工作期间的独立生命周期，最终状态交给同一处条件更新 | 明确区分已取消、已到期和仍在运行。出现未知费用或结果时不会通过再次发起外部请求来猜测原结果 |

### 12.4 契约与生成物如何同步

[根生成入口](package.json#L16)依次执行控制服务生成器、TypeScript 契约包和桌面生成器。两份 OpenAPI 的当前用途不同。保留它们的消费边界，对实际跨越边界的操作做逐项比对。

| 源输入 | 产物和消费者 | 迁移时检查 |
| --- | --- | --- |
| [运行时 schema 和控制服务生成器](tools/contract-generator/generate.mjs#L4) | [protocol.rs、control-v1.ts](tools/contract-generator/generate.mjs#L68)、[控制服务 OpenAPI 和 routes.rs](tools/contract-generator/generate.mjs#L2682) | 从生成器拆出权限键和日志标签的两个输出函数，保留现有目标路径及 [required_when_present 的父模块引用](crates/server/control/src/protocol.rs#L14) |
| [平台 schema 和平台 OpenAPI](packages/contracts/scripts/generate.ts#L8) | types.generated.ts、api.generated.ts，以及[部分 Web 接口客户端](packages/contracts/scripts/generate-control-client.ts#L7) | 角色策略及审计接口仍经原转换入口。比较方法、路径参数、查询多值、请求体和错误映射，保留平台视图与控制服务之间必要的字段转换 |
| 平台操作、控制服务请求体、拟新增的桌面操作映射 | [现有三个桌面产物](apps/desktop/scripts/generate-operations.mjs#L93)及[宿主的校验输入](apps/desktop/src-tauri/src/operations.rs#L180) | 每个获准操作都能定位到真实路由或本地处理器，未知操作默认拒绝。禁止直接修改生成文件来修复差异 |
| 现有 preference-fields.json 与拟新增的 engines.json | 前者供服务端偏好和设备排序校验使用，后者派生 Rust 与 Worker 的版本映射 | 只共享数据约束。SQL、引擎授权与宿主许可独立。用同一组样例对比界面、平台和服务查询，核对再次生成无额外差异 |

### 12.5 新增调用链的依赖与兼容边界

| 调用方向 | 判断由谁负责 | 切换条件 |
| --- | --- | --- |
| 文档、助手和资产命令 → assets | assets 校验原件及锚点，control 判当前授权、选择范围和输出。缺陷当前选择由首次建详情的事务承接 | T38 独占原件校验，T40 只改摘录顺序。T39 保留原始定位键。T41 的请求内复用不改变关联，T42 不改历史事实 |
| Web 与桌面录制 → 资源 API，托管编译器 → contracts | 编辑端核对候选，服务端校验证明，字段写入与值诊断各有独立入口 | T43 先统一录制新建键，已核实同候选才跳过新校验。T44 保留历史读定义。T45 的上限只作用于托管 V1 语义诊断 |
| 设置与会话 → skills → sandbox | 设置管理所选 ID，服务端判断版本资格，沙箱负责执行与清理，业务模块负责结算 | T46 按列表模式增加可选字段，T47 沿用缺省与空数组语义。两项可独立上线。T48 独立结算，T09 在停机时有界等待 |
| 渲染层 → 宿主 → 录制器或本地 Agent | 录制器决定停止采集的时点，宿主控制来源与文件，Agent 决定取消和导出资格 | T49 配套升级录制协议。T50 补缺表码和读取器代次。T51 先发阶段标志再切界面。T52 文件成功后同事务提交本地队列和关闭状态 |
| 表单 → 平台类型与控制服务 → 业务解析 | 原件位置由服务端预览确定。附件按用途分别解析和验证，传输层只上传并返回引用 | T53 保留原文行号，T54 先兼容长名称读取再调整输入。与 T28 合并后从当前源生成，不手调宿主目录。T44 保留通用 Key |

<a id="server-migration"></a>

## 十三、服务端与数据库迁移清单

本章未带前缀的 Rust 文件均相对 `crates/server/control/src/`。迁移顺序是先保持旧入口可用，移入实现，再切换调用方并收窄可见性。纯移动与改变业务判断分开提交，便于定位回归。下列编号直接对应前十章的原因和负面场景。

### 13.1 进程装配、路由和事务

| 现有文件和切口 | 为什么拆 | 具体落点与保留项 |
| --- | --- | --- |
| [apps/server/main 入口](apps/server/src/main.rs#L25)、[常驻循环](apps/server/src/lib.rs#L8)、[HTTP 停机](crates/server/control/src/lib.rs#L316) · 09 | HTTP 和三个后台角色不能共用当前仅处理 Ctrl+C 的退出分支 | 在 apps/server/src/shutdown.rs 按平台监听退出信号。每进程创建一个停止通知，通过函数参数传给 HTTP 和角色循环。停止接单，通知[通知流、报告流和任务流](crates/server/control/src/lib.rs#L526)及[助手响应](crates/server/control/src/providers/assistant/turns.rs#L537)分开收尾，等待在途任务至限定时间。[编译器一次性模式](apps/server/src/bin/veriq-compiler.rs#L12)及对象恢复命令仍走独立分支 |
| [lib.rs 的 App::connect](crates/server/control/src/lib.rs#L204)、[管理命令](apps/server/src/bin/veriq-admin.rs#L29) · 23 | 迁移只用数据库连接，完整诊断还要访问存储 | 连接池与会话参数提到 database.rs。管理入口先匹配 Migrate，调用只需数据库参数的迁移函数。保留 App::connect 给完整服务，保留 [doctor 的列指纹和存储检查](crates/server/control/src/maintenance.rs#L245)。项目内由管理命令切到新的数据库入口。仅在确认另有外部调用者时临时保留原签名 |
| [auth.rs 的 authorized](crates/server/control/src/auth.rs#L235) 至事务提交 · 24 | 身份、路由和提交逻辑互相夹杂，直接移入多个处理器容易改变先后顺序 | 先整体迁至 auth/authorized.rs 的 dispatch，由 auth.rs 受限重导出供 [lib.rs 末尾分支](crates/server/control/src/lib.rs#L531)调用。保留对子模块可见的私有辅助函数。auth.rs 保留 login、actor、me、Access、access、report_scope、exchange。分别保留计划令牌、CI 授权和普通会话分支。仅放开必要的 crate 内可见性 |
| [auth.rs 的 browser 路由](crates/server/control/src/auth.rs)（原第 412 行）、[devices 函数](crates/server/control/src/auth.rs)（原第 628 行）、[device_access.rs](crates/server/control/src/device_access.rs#L136) · 17、24、27 | 新增一个设备操作要同步多个匹配点 | 将设备路径交给唯一的 device_access::handle。列表、详情、浏览器和授权仍走各自原检查，注册、配额、撤销等管理写入提入 device_access/manage.rs。不要把管理操作的环境权限前移到所有读取之前 |
| [check_operation](crates/server/control/src/lib.rs#L350)、[生成器](tools/contract-generator/generate.mjs#L2696) · 25 | 日志模板变化不应改变现有令牌的权限 | 生成按方法、路径及已知动作匹配的 permission_key，初始输出与原令牌字符串逐项相等。route_label 仅给遥测。工作区限定、未知操作拒绝、当前成员复核继续执行 |
| [control 的 audit](crates/server/control/src/lib.rs#L534)、[plans 的 audit](crates/server/plans/src/lib.rs#L177)、[identity 的兑换记录](crates/server/identity/src/redemption.rs#L253) · 26 | 同一对表的写入顺序和错误处理重复 | 在 crates/server/audit-write 中提供一个写入函数，借用 MySqlConnection，接收主体、操作、目标及事件 ID 和请求键的生成方式，固定写入对应 outbox。先接 control 与 plans，再接 identity。保留各自生成键的方式、请求级和领域级事件。只写审计且字段不同的路径暂不迁移 |

**事务边界验收**　[成员变更](crates/server/control/src/auth.rs)（原第 388 行）仍先锁工作区再读成员。普通业务路径由分派方提交一次。[表查询和预览](crates/server/control/src/auth.rs)（原第 422 行）原先先提交再执行外部工作的路径仍然如此。新事务重新检查身份和资源版本。对拒绝、冲突和写入失败分别核对业务表、审计表、待投递事件和成功回执。保留[特殊路由](crates/server/control/src/lib.rs#L264)、请求大小、来源检查和[按路径选池](crates/server/control/src/pools.rs#L75)，避免在拆分过程中把上传或模型请求改走普通连接池。

### 13.2 运行生命周期

| 原切口 → 目标 | 为什么改 | 怎样迁移和验收 |
| --- | --- | --- |
| [plans::tick 后半段](crates/server/plans/src/lib.rs#L410) → plans/src/sequential.rs，供 [jobs 的重试](crates/server/control/src/jobs.rs#L125)共用 · 04、05 | 串行推进和重试都能改变后继是否可执行 | 保留定时触发、enqueue 和 enqueue_by。提取后继资格检查及推进函数，借用调用方事务。先在工作区内定位运行，再按运行、矩阵顺序的任务、对应尝试锁定与复核。改造旧的先锁任务分支，避免叠加相反顺序。调度保留跳过已锁候选的能力，锁后重读资格。串行后继已离开 WAITING、已有归档记录或代次过期均拒绝，历史卡住任务单独处置 |
| [console_plans 的两个 SQL 片段](crates/server/control/src/console_plans.rs#L595)与 [reports 的阶段计算](crates/server/control/src/reports.rs#L45) → run_query.rs · 07、32 | 单独复用结果表达式会把未完成误报为通过 | 统一最终尝试关联、阶段和可空结果。先切通知和报告，再切看板与 CI。保留 reports::status 薄封装，兼容[任务查询](crates/server/control/src/jobs.rs#L90)与[助手](crates/server/control/src/providers/assistant/tasks.rs#L281)。核对运行级和任务级分组。重试期间不返回最终通过，恢复完成后区分 PASSED 和 UNSTABLE |
| [document.rs 的 SETTLED、queue_archive](crates/server/control/src/reports/document.rs#L119)及 [retire、poll](crates/server/control/src/reports/document.rs#L220) → reports/archive.rs 与 document.rs · 01、05、06 | 归档和生成文档并非同一条件，共用字符串替换和事务会相互阻塞 | archive.rs 负责归档资格、入队、清理与失败恢复，document.rs 保留构建、保存及生成轮询。命名区分“可生成文档”和“可归档”，仅前者可接受 INCOMPLETE。候选排除活动分析，锁定运行后再查。后台[分别调用](crates/server/control/src/maintenance.rs#L504)，每项独立提交和报错，首个忙碌候选不阻断下一项 |
| [observations::expire](crates/server/control/src/evidence/observations.rs#L18)与 [tables::cleanup](crates/server/control/src/tables.rs#L213) → 原模块各管一类清理 · 01 | 删除已清理来源仍需满足快照外键，编辑器数据无需与快照共用失败范围 | 从临时表清理中移出证据过期调用。先按小批次确认来源、引用与保留状态。未确认能删除的快照保留父子元数据，优先清除允许过期的载荷。批准删除时同一事务子行在先。外键冲突不应阻断独立的临时表清理 |
| [runtime 的多个关闭分支](crates/server/control/src/runtime.rs#L915)和 [调度超时](crates/server/control/src/maintenance.rs#L405) → 各自关闭语句及统一读取 · 10 | 各路径的回执与释放条件不同，但必须保留同一结束时间语义 | 数据库先增加可空 closed_at。所有进入 CLOSED 的更新在原事务首次赋值，保留各自 fencing、容量、证明和审计条件。将报告、文档改读 closed_at。迁移期旧行无可靠时间则留空。重复关闭和证据清理绝不能重写它 |
| [calls.rs](crates/server/control/src/providers/calls.rs#L265)、[后台清理](crates/server/control/src/maintenance.rs#L483) → 原模块内的到期函数 · 33 | 结算缺少截止检查，后台只按主键短更新 | 保留先找候选、再按主键及状态复核。生成与连接测试共用截止判定，配置变更和重放沿用原入口。助手的 assistant_turns 期限与 assistant_tasks.next_at 调度含义不同，不合并写入或建通用结算层 |

**锁顺序的适用范围**　上表的顺序是重试、推进、归档和相关分析争用同一运行时的目标顺序。实施前逐一对照[领取](crates/server/control/src/runtime.rs#L396)、[取消](crates/server/control/src/console_plans.rs#L494)和[分析任务](crates/server/control/src/providers/assistant/tasks.rs#L83)已有的加锁次序。只锁参与本次决定的记录。保留原有授权锁和租约检查，不能把所有执行写入串行化到整张表或整个工作区。

### 13.3 数据库版本和读取模型

**MySQL 的历史输入（08、10、36）**　[首版拼接](crates/server/control/src/maintenance.rs#L6)与[灾备测试建库夹具](tests/integration/distributed/recovery.sh#L40)重复维护顺序。用一份 versions.tsv 每行登记版本和一个相对 SQL 路径。同版本按行顺序以一个 LF 字节连接，保留每个文件原始字节与末尾换行。首版沿用已有六个输入。其余版本沿用原来的单文件。清单路径限定在 database/mysql 下，拒绝越界、缺失、重复条目、版本倒序或断号。

1. 在 control/build.rs 只读取清单和 SQL，用标准库把有序版本和内容嵌入构建输出，同时声明清单和各 SQL 的重建依赖。migrations.rs 接收原 [maintenance.rs 第 6–210 行](crates/server/control/src/maintenance.rs#L6)的登记和执行职责。灾备测试夹具独立读清单并按相同字节规则计算摘要。保留生产恢复工具原有的备份还原和结构核对。
2. 先独立固定旧版 1–47 的逐版摘要，再比对两条读取链。[configuration.test.mjs](tests/contracts/control/configuration.test.mjs#L24)改查实际顺序、组成及摘要，保留最终结构指纹检查。旧摘要有任一差异就停止切换。迁移使用同一连接持有数据库锁，已登记版本不重写。
3. 对 0035 的两条 ALTER 和 0047 的单条复合 ALTER，在迁移器中识别未开始、已完整完成、可安全续做和未知差异。只按可证明的实际结构续做或补登记。确认可以中断恢复后，再以实施时的下一个版本追加 closed_at。同步更新 [doctor](crates/server/control/src/maintenance.rs#L245)的列指纹和恢复验收。

| 读取路径 | 变化原因与改法 | 验收 |
| --- | --- | --- |
| [通知 revision 与 stream](crates/server/control/src/notifications.rs#L343) · 16 | 先将会话复核、投递、统计分成可计量步骤。只有空闲开销显著时才引入进程内按账号合并的变更通知，并保留带抖动的定期核对以覆盖其他实例。每次读取仍按当前会话授权 | 比较同一连接数下的空闲 SQL 次数、锁等待及新消息可见时间。撤权、跨实例投递和重连均不漏报。若没有收益，保留拆分后的原轮询 |
| [dashboard](crates/server/control/src/dashboard.rs#L26)、[history](crates/server/control/src/providers/history.rs#L61)、[audit_read](crates/server/control/src/audit_read.rs#L34) · 34 | 复用已有范围和分桶字段，先修模型页标签。用相同观察点和附加条件比较同一指标。保留模型当前整点口径并调整标签。若两个模块后来采用完全相同的时间规则，再提共享函数 | 在 14:35 和整点分别核对第 34 条的首尾记录及分桶总计。保留现有查询含义时，不能悄然改变历史统计结果 |
| [timeline](crates/server/control/src/reports/timeline.rs#L11) → reports/timeline/query.rs · 37 | timeline.rs 留下 URL 解析和分页响应。下层函数接收已授权的范围、尝试、位置、上限及证据筛选。助手直接使用有类型的结果，读取前 31 条判定 hasMore，诊断只取所需文件标识并保留原筛选次序 | 页面仍按原上限读取。每次尝试独立排序和截断。核对脱敏和再次授权。仅当往返仍是瓶颈时，再批量查询最多 10 次尝试，按尝试分组计序 |

<a id="ui-migration"></a>

## 十四、Web 和桌面端的文件迁移清单

### 14.1 在现有 Web 包内拆出三个公开入口（21、28）

当前[桌面应用清单](apps/desktop/package.json#L31)已经从 Web 构建共享库。最低成本的切口是一次构建产出多个入口。[api.ts](apps/web/src/transport/api.ts#L79)把 hostTransport 存在模块变量中，重复构建两份这个模块，会出现一份安装了宿主、另一份仍使用默认传输的风险。

| 公开入口 | 源文件和职责 | 迁移操作与验收 |
| --- | --- | --- |
| `@veriq/web/control` | [transport/control.ts](apps/web/src/transport/control.ts#L2)只做路径、入参和返回值转换 | 从直接导出源码改成同一构建的 control.js 和声明。保留现有导出名，导入时不挂载页面、不注册语言、不读取宿主 |
| `@veriq/web/adapters` | 新建 src/desktop-adapters.ts，窄范围导出 installHostTransport、资源及报告适配器和所需类型 | 先切换[桌面 IPC](apps/desktop/src/renderer/ipc/adapters.ts#L1)、[本地查询](apps/desktop/src/renderer/ipc/local-query.ts#L3)及录制服务。适配器文件直接引用业务模块，不从 desktop.ts 反向导入。仅导入适配器不初始化视图 |
| `@veriq/web/desktop` 和 `desktop.css` | [src/desktop.ts](apps/web/src/desktop.ts#L6)继续对外提供桌面视图、语言初始化及控件，保留旧的适配器转导出作为过渡 | 保持原 index.js 和 CSS 路径、桌面 Agent 视图唯一入口。所有调用者切换后才清理兼容导出。旧页面、编辑器、翻译及主题能独立加载 |

**配套变更**　将 [Vite 库配置](apps/web/vite.desktop.config.ts#L12)改成同一构建的 index、adapters、control 三个入口，把固定返回 index.js 的 fileName 改为按 entryName 输出 index.js、adapters.js、control.js。保留 web.css、Monaco 资源及共享模块、React、查询库和语言库的单实例配置。同步 [tsconfig.desktop.json 的 files](apps/web/tsconfig.desktop.json#L10)、[包 exports](apps/web/package.json#L71)、[桌面验证器转换](apps/web/desktop-validators.mjs#L66)、[测试别名](apps/desktop/tests/renderer-feedback.vite.ts#L10)和[边界检查图起点](scripts/check_ts_boundaries.mjs#L241)。测试中三个入口一起指向源码，产物验收中一起指向构建结果。禁止在同一窗口混用两份 api.ts。

**启动顺序**　[Tauri 桥](apps/desktop/src/renderer/ipc/tauri.ts#L164)先安装 window.veriq，再动态导入渲染入口。[渲染入口](apps/desktop/src/renderer/src.tsx#L4)安装桌面传输后挂载页面。[IPC 适配器](apps/desktop/src/renderer/ipc/adapters.ts#L19)在模块顶层捕获桥对象，因此不能把它静态引入桥的初始化文件。验收时从视图和独立适配器各发一次受控请求，两者均应经过同一个宿主实例。

### 14.2 报告页按状态归属拆分（31、32）

下面路径相对 `apps/web/src/features/reports/`。保留 ReportPage.tsx 的公开导出，先修复上下文和订阅，再拆组件。这样能单独判断问题来自行为调整还是组件重挂载。

| 原文件定位 | 目标文件 | 保留的职责及拆分原因 |
| --- | --- | --- |
| [ReportPage.tsx 入口](apps/web/src/features/reports/ReportPage.tsx#L105)和[桌面入口](apps/web/src/features/reports/ReportPage.tsx#L210) | ReportPage.tsx 原位 | 处理路由、工作区和可用能力。保留 ReportWorkspaceView 的导出，浏览器、桌面和内嵌表单无需同时改入口 |
| [284 行起](apps/web/src/features/reports/ReportPage.tsx#L284) | RunHistory.tsx | 运行列表的查询、筛选、选择和翻页。返回列表时不因详情页更新丢失原位置 |
| [566 行起](apps/web/src/features/reports/ReportPage.tsx#L566)及[订阅逻辑](apps/web/src/features/reports/ReportPage.tsx#L1222) | ReportView.tsx 与 useReportSubscription.ts | 视图持有报告头、错误、更新代次和显式重试。Hook 只处理首次读取、聚焦复查、停流、重连和取消。先固定组件生命周期，再将 Hook 接入稳定的视图根节点 |
| [776 行起](apps/web/src/features/reports/ReportPage.tsx#L776) | ReportEvidenceTabs.tsx | 活动标签、已选尝试及文件表留在同一层。切换文件页无需先加载对应的用例页 |
| [1114 行起](apps/web/src/features/reports/ReportPage.tsx#L1114)和[1300 行起](apps/web/src/features/reports/ReportPage.tsx#L1300) | ReportAttempts.tsx | 封装尝试链接、诊断尝试和用例筛选分页。只在查询条件或更新代次改变时刷新，选择仍由上一层控制 |
| [1652 行起](apps/web/src/features/reports/ReportPage.tsx#L1652) | AttemptDetails.tsx | 负责显示信息、历史、证据和取消信号。共享的尝试类型放在 adapters.ts 并用类型导入，子组件无需回引 ReportPage |

**接口切换**　把[现有 ReportAdapter](apps/web/src/features/reports/adapters.ts#L120)中的 history、artifacts、nativeArtifact 改成显式接收只读的 `{runId, attemptId}`。原生文件操作再传 artifactId 和动作。保留普通 download 和 runArtifacts 的签名，对照 ReportEvidencePreview.tsx、TraceReplay.tsx 和 ReportAnalysisButton.tsx 回归。HTTP 适配器仍按实际路由使用对应字段。把[三个具体类判断](apps/web/src/features/reports/ReportPage.tsx#L187)分别替换为云端范围和观察方式等显式属性，核对[历史列表](apps/web/src/features/reports/ReportPage.tsx#L309)与[订阅分支](apps/web/src/features/reports/ReportPage.tsx#L1283)。这些属性不能授予原始证据权限。

**桌面配套**　[cloud-reports.ts](apps/desktop/src/renderer/features/reports/cloud-reports.ts#L12)改为组合原适配器与宿主文件动作，取消原地方法替换。将 [DesktopLocalReports](apps/desktop/src/renderer/ipc/adapters.ts#L95)迁到 renderer/features/reports/local-reports.ts，构造时注入读取函数和文件动作，避免反向引用工厂。两端均已显式传递上下文后才删除两份映射。保留宿主归属验证、撤权处理和文件大小限制。

**完成标志**　[Web 桌面视图](apps/web/src/app/DesktopConsole.tsx#L183)、[内嵌表单](apps/web/src/app/agent-forms/InlineFormRouter.tsx#L164)、[桌面应用](apps/desktop/src/renderer/app/App.tsx#L772)均能打开同一报告。跨页读取、切换工作区、错误归属和外部重试按 31、32 验收。切换语言、标签或页码不重复创建订阅。

### 14.3 执行计划、设备与服务账号（13、14、17、27）

原文件为 [features/runs/ExecutionPlansPage.tsx](apps/web/src/features/runs/ExecutionPlansPage.tsx#L93)，新文件放在同一 runs 目录。先处理请求和查询边界，再移动 JSX，避免把全部旧状态通过长参数列表传给新组件。

| 原有职责 | 迁入位置 | 为什么这样拆，如何验证 |
| --- | --- | --- |
| [ExecutionPlansPage](apps/web/src/features/runs/ExecutionPlansPage.tsx#L93)、[PlanTokenForm](apps/web/src/features/runs/ExecutionPlansPage.tsx#L526)、[PlanWorkspace](apps/web/src/features/runs/ExecutionPlansPage.tsx#L559) | 原文件只保留路由、工作区、标签、能力判断、取消信号和组合 | 保持 [Agent 内嵌入口](apps/web/src/app/agent-forms/InlineFormRouter.tsx#L127)的 executionOnly 范围。按编辑与执行权限的四种组合以及归档状态检查按钮、表单和深链接。服务端再次验证 |
| [VersionSelector](apps/web/src/features/runs/ExecutionPlansPage.tsx#L127)及编辑草稿、校验和提交 | PlanEditor.tsx | 草稿随编辑对象切换，保留原计划 ID 和 revision。保存冲突仍保留用户输入，关闭编辑器不清除其他未决触发 |
| [列表查询](apps/web/src/features/runs/ExecutionPlansPage.tsx#L237)、[令牌关联名称](apps/web/src/features/runs/ExecutionPlansPage.tsx)（原第 1410 行）、[候选加载](apps/web/src/features/runs/ExecutionPlansPage.tsx)（原第 1488 行） | plan-queries.ts | 集中查询键、分页条件和有上限的按 ID 回填。键包含工作区、用途、筛选和排序。旧 readPlanPages 仅在调用者迁完后移除 |
| [PlanDeviceTable 和 AuthorizedPlanTable](apps/web/src/features/runs/ExecutionPlansPage.tsx#L326) | PlanChoices.tsx | 只持有当前页和完整选中 ID，跨页选择可回显。选项资格由服务端决定，失权项只能移除。保留设备与令牌各自的选择上限 |
| [triggerKey](apps/web/src/features/runs/ExecutionPlansPage.tsx#L603)及[触发处理](apps/web/src/features/runs/ExecutionPlansPage.tsx#L671) | usePlanTrigger.ts，通用标识逻辑放 src/lib/request-intent.ts | 按账号、工作区和目标保存每次确认的键，版本只作变更提醒。放在比弹窗长寿的所有者中。[工作区创建](apps/web/src/features/workspaces/WorkspaceControls.tsx#L37)和[改名](apps/web/src/features/workspaces/adapters.ts#L35)复用标识生命周期，仍用各自的线上字段。A 丢回执后切到 B 再重试 A，A 仍复用旧键 |
| [ServiceAccounts](apps/web/src/features/runs/ExecutionPlansPage.tsx)（原第 1453 行）与[签发界面](apps/web/src/features/runs/ExecutionPlansPage.tsx)（原第 1950 行） | ServiceAccounts.tsx 与 TokenIssueDialog.tsx | 账号、令牌列表和签发草稿分别管理。保留用途和范围复核。一次性交付的明文只存于当前展示所需的内存中，不能进入请求意图缓存或持久查询缓存 |

**先提供数据，再切换选择器**　将 [console_plans::eligible](crates/server/control/src/console_plans.rs#L124)中与设备资格有关的条件集中到 device_access 的具名查询函数。候选列表接收计划用途、搜索和页码，先按身份、工作区、已注册、管理状态、凭据许可、引擎、所有者未停用及显式访问权过滤，再计数与稳定排序。不可照搬设备目录给环境管理员的可见性例外。已选项通过受限批量查询补齐，令牌关联计划同样按当前权限精确查找。提交仍在事务内锁定并复核资格，不能直接信任候选结果。新查询经控制服务、平台操作及桌面许可核对后才替换 [runtimeApi.listAll](apps/web/src/features/runtimes/adapters.ts#L49)。

**排序迁移**　保留 [preference-fields.json](contracts/fixtures/preference-fields.json#L244) 的现有格式与路径，复用 [preferences.rs](crates/server/control/src/preferences.rs#L17) 的字段、方向和去重校验。`createdAt` 沿用 d.id，`lastSeenAt` 用 d.last_seen，`trust` 按已公开的受管状态，`sharing` 按[界面可见分类](apps/web/src/features/runtimes/RuntimePage.tsx#L831)排列。建议升序按私有、指定成员、工作区，降序反转。必须依照[成员列表脱敏](crates/server/control/src/device_access.rs#L17)，无权查看时不能用隐藏名单计数参与排序。方向只取预定义常量，依次拼接静态表达式，末尾补唯一 ID，保持既有默认与单项顺序。历史合法偏好原样使用，非法值界面可重置。

### 14.4 桌面操作与通用控件（28、35）

**桌面操作**　将 [operations.rs 的许可集合](apps/desktop/src-tauri/src/operations.rs#L11)迁到宿主目录下显式维护的 operations.json。每条声明操作名、通道、平台操作、真实控制服务操作或本地处理器。只在路径、入参确有差异时提供转换。第一步将新旧集合逐项比对，不新增权限。按真实入口列出普通云请求、[三种专用下载](apps/desktop/src-tauri/src/artifact/download.rs#L7)、流和特殊本地调用。源码与 JUnit 获取仍按原云请求处理，不凭返回内容推断通道。[生成器](apps/desktop/scripts/generate-operations.mjs#L29)只为已批准操作生成类型和目录。按 JSON、文件、流拆分 [bridge.ts](apps/desktop/src/shared/bridge.ts#L201)的参数类型，保留 [Tauri 特殊分支](apps/desktop/src/renderer/ipc/tauri.ts#L24)。宿主直接读取随二进制编入的许可映射，独立校验实际请求，拒绝无映射、重复或类型不符的命令。

试跑优先迁移。先把 [createRun 到 draft-trials 的转换](apps/desktop/src-tauri/src/operations.rs#L185)明确映射为 createDraftTrial，给旧命令保留只达试跑的兼容入口。把[按旧名称触发的 UUID 检查](apps/desktop/src-tauri/src/operations.rs#L474)绑定到试跑操作，兼容期两个名字执行同一校验。再迁[录制调用者](apps/desktop/src/renderer/features/recording/services.ts#L133)，最后清理旧名和重复覆写。验收逐项比较新旧有效权限、试跑路径、正文、幂等键及[渲染层查询转换](apps/desktop/src/renderer/ipc/operation.ts#L29)。重复标量应拒绝，多值参数应保留，普通命令不能转入下载或流。

**通用按钮**　从 [ui/index.tsx](packages/ui/src/index.tsx#L24)抽出 ui/src/Button.tsx，在同一文件保留无样式 ButtonBase 和默认样式 Button。前者只处理 ref、原生属性、默认 type 和 Tooltip。由 index.tsx 转导出。让 [Web Button](apps/web/src/components/Button.tsx#L39)只向 ButtonBase 传自己的类名和变体，避免叠加两套主色样式。先切换[数据集字段](apps/web/src/features/resources/datasets/DatasetFields.tsx#L165)和图标动作，再按业务容器逐条移除[强制后代样式](apps/web/src/components/button.css#L72)。验收默认不提交、显式提交、禁用、键盘焦点、提示、明暗主题以及桌面确认框。

<a id="runtime-migration"></a>

## 十五、执行链、运行包和检查入口

### 15.1 本机权限、IPC 和日志（03、15、29）

| 起点 → 目标 | 为什么这样划分 | 迁移办法和完成标志 |
| --- | --- | --- |
| [CLI 员工凭据](apps/cli/src/main.rs)（原第 440 行）和[设备凭据](apps/cli/src/enroll.rs#L155) → apps/cli/src/private_file.rs | 适合共享的是文件的可信读取，令牌的格式和用途各自独立 | 由同一入口限长读取普通文件，按平台检查所有者、权限和链接。优先对同一已打开句柄校验和读取，复用 [Windows 原生能力](crates/platform/native/src/windows/account.rs#L94)。必要的句柄检查实现留在 platform/native。读失败不暴露内容，不继续发请求 |
| [CLI local](apps/cli/src/main.rs#L186) → apps/cli/src/local.rs，和 [Tauri exchange](apps/desktop/src-tauri/src/ipc.rs#L304)共用 crates/contracts/desktop/src/agent_reply.rs | 两端应一致区分拒绝、忙和结果未知，客户端各自管理连接和操作权限 | 只传版本、预期请求 ID、作用域和回执给解码函数。先验信封，再按操作对成功数据核验适用的账号、工作区和设备。错误码与能否安全重试分开判断。CLI、桌面普通操作、报告和清理分别验证专有载荷。保留[发送侧的结果区分](crates/runtime/agent/src/ipc.rs#L208)、帧限制与停止确认。收到未知结果先查状态 |
| [journal.rs](crates/runtime/agent/src/journal.rs#L75) → 追加 runtime/migrations/0007_active_slots/state.sql | 已释放槽位的 SETTLING 仍是活动任务，原槽位唯一约束不能替代查询索引 | 按当前最高版本 6，计划追加第 7 版，只有隔离对照有净收益才在 slot 上建非唯一部分索引，条件与活动查询的 `phase != 'CLOSED'` 一致。迁移内更新 user_version，同步版本上限和加载分支。保留原唯一索引、完整性检查和录制库。若实施时版本已占用，顺延编号 |

**保留的控制点**　[Agent 的 tick、serve、shutdown](crates/runtime/agent/src/lib.rs#L319)继续由同一协调者管理。CLI 和 Tauri 不接管领取和租约。Supervisor 继续负责本次尝试的停止与证明。新增共享回执解析不共享所有命令的执行权。验收要包含发送后断开、过期代次、停止后重启，以及一个槽位同时存在活动和已释放但未结算记录。

### 15.2 引擎和事件协议（11、30）

**引擎信息的来源**　把引擎 ID、Node 主版本、Playwright 精确版本、Chromium 修订、平台别名、浏览器相对路径写入 contracts/runtime/engines.json。由[现有生成器](tools/contract-generator/generate.mjs#L1496)生成 crates/contracts/worker/src/engine.rs、packages/runner-worker/src/engine.generated.ts 以及对外可描述的引擎枚举。保留已发布 ID 的解释规则。服务端另行选择当前允许注册和调度的集合。

| 迁移的消费者 | 保留的本地判断 | 验收 |
| --- | --- | --- |
| [注册](apps/desktop/src-tauri/src/enrollment.rs#L43)、[服务账号](crates/server/control/src/service_accounts.rs#L271)、[服务端平台映射](crates/server/control/src/lib.rs#L84) | 接受现有平台别名及受支持的历史输入。服务端仍决定注册资格、编辑器默认值和各平台停止策略 | 四个平台的正反映射一致，未知平台拒绝，切换默认值不修改已发布记录 |
| [Agent 库存](crates/runtime/agent/src/inventory.rs#L52)、[Supervisor](apps/supervisor/src/supervisor.rs#L18)、[Worker](packages/runner-worker/src/execution.ts#L11) | 库存检查本机文件，Supervisor 核验进程身份和声明，Worker 在激活后验证实际包与环境 | HELLO 不启动浏览器。相同主版本但补丁不同、浏览器修订不匹配、可执行文件缺失分别能定位 |
| [release.mjs 的浏览器清单](distribution/release.mjs#L355)和[发布工具自带文件](distribution/release.mjs#L423) | 构建时对照实际依赖、浏览器清单及文件。包含浏览器路径的校验也使用对应版本 | 若安装或验证阶段需读取映射，必须将所需数据纳入签名包，或构建时嵌入。脱离源码目录仍可验包和升级 |

**步骤定位先停止错配，再按需扩展读写协议**　[Worker 契约](crates/contracts/worker/src/lib.rs#L36)拒绝未知字段，[服务端](crates/server/control/src/runtime.rs#L820)还限制 CASE_RESULT 请求大小。直接在 SDK 加字段会让旧读取者拒绝整条结果。按以下顺序切换。

1. 先改 [display](crates/server/control/src/reports/timeline.rs#L74)。无可靠映射就沿用 display=null、metadataStatus=ABSENT 和执行序号。能唯一证明的简单旧用例保留展示，例如冻结计划没有准备、清理、嵌套或断言且仅有一个主步骤和一个实际结果。数组等长本身不足以证明对应。保留 [本地报告](crates/runtime/agent/src/reports.rs#L310) 的 ABSENT 语义。此步无需等待协议和打包改动。
2. 需要精确名称时，按[已有展开逻辑](packages/compiler/src/compile.ts#L314)定义固定遍历顺序和样例，核对[托管编译入口](packages/compiler/src/editor.mjs#L75)实际产出的 prepare、steps、各 cleanup 分支和 children。按冻结树前序给节点编号，断言按节点内 before、responseAssertions、after 编号。用执行结果中的 ID 找到编号，处理[延后断言](packages/runner-sdk/src/execute-step.ts#L312)。编号与实际执行序号分开。服务端参照[已存在的执行快照核验](crates/server/control/src/runtime/datasets.rs#L47)校验具体任务的工作区、执行绑定、脚本摘要、来源和用例版本，套件使用实际子用例。阶段与标签从计划派生，不接受客户端提供的展示文本。
3. 扩展 Rust CaseResult 和[Supervisor](apps/supervisor/src/protocol.rs#L90)等读端。在 result 内增加可选、带版本的位置数据，保持事件外层三个键和原 steps、assertions 的顺序及类型。只为已投影的结果附加引用，校验长度、归属、取值与重复项。遍历嵌套结果不改变原顶层业务摘要，不为 [skipStep](packages/runner-sdk/src/execute-step.ts#L371) 补造事件。最后才切 [managed.mjs](packages/runner-sdk/src/managed.mjs#L77) 与 Worker 类型。无兼容信号时默认旧格式，只有整条链已确认兼容才启用。

4. [truncated 会改变 passed 和 can_retry](crates/contracts/worker/src/lib.rs#L63)。为 [Agent 的事件及授权封装](crates/runtime/agent/src/executor.rs#L343)预留字节，计入 [transport.rs 的最终封装](crates/runtime/agent/src/transport.rs#L467)，在 [Supervisor 落盘](apps/supervisor/src/supervisor.rs#L519)前若超预算，先整体省去可选定位，不截断原摘要。保留 1,024 步、4,096 断言和 262,144 字节请求上限。最终编码超限仍拒绝，禁止为重发而改写已落盘事件。

**完成标志**　有可信引用的准备、主步骤、前后断言及条件清理能正确定位。嵌套结果没有独立投影时保留所属事件，不推断子步骤动作。旧事件仍可读，旧读端不会收到不支持的字段。越界引用不能落成成功结果。无法确认兼容时先停用扩展写入，继续接收已有两种格式。

### 15.3 Worker 与 SDK 的依赖切换和独立修复（02、12、18、22）

**具体原因**　[发布遍历](distribution/release.mjs#L242)按包名记录已复制版本，[三个产品](distribution/products.json#L15)列举 SDK 和 Worker 的顺序不同。只给 Worker 增加 SDK 依赖，会让先被访问的位置决定 SDK 落在 packages 还是 node_modules。另有一个隐蔽依赖，[编译器的虚拟输入](packages/compiler/src/control.mjs#L61)借用 SDK 目录解析 Playwright 类型。

| 现有文件 | 怎样迁移 | 切换时必须保留 |
| --- | --- | --- |
| [SDK evidence.ts](packages/runner-sdk/src/evidence.ts#L51)与 [Worker capture.ts](packages/runner-worker/src/capture.ts#L63) | 先在 Worker 原位修正复合键和冲突处理，避免等待打包改造。随后在 SDK 提取无副作用的 redaction.mjs 和声明，导出 `./redaction`。只共享字符串变体与匹配规则，不合并对象提取和事件投影 | 各自保留协议字段白名单、受限路径和发布策略。普通执行可加载纯函数，不能顺带注册 managed 的加载钩子。嵌套键、重叠值、编码值和冲突键均按 02 验收 |
| [SDK 包导出](packages/runner-sdk/package.json#L21)、[Worker 依赖](packages/runner-worker/package.json#L7)与[动态加载](packages/runner-worker/src/execution.ts#L92) | SDK 增加 `./managed` 指向 src/managed.mjs，提供 managed.d.mts。Worker 声明 SDK 工作区依赖，托管分支改用字面量 `import("@veriq/runner-sdk/managed")`。同步 pnpm 锁文件 | [现有加载钩子](packages/runner-sdk/src/managed.mjs#L3)只作用于 SDK 与 contracts。普通分支不加载 managed，作业内容不能指定模块路径 |
| [compiler/control.mjs](packages/compiler/src/control.mjs#L61)和 [compiler/package.json](packages/compiler/package.json#L3) | 把虚拟 control-input.ts 放到 compiler 自己的解析范围。compiler 在 dependencies 显式声明与引擎一致的 @playwright/test，[发行递归](distribution/release.mjs#L264)不遍历 devDependencies，保持虚拟文件匹配和诊断行号 | 不依赖同级 SDK 目录。保留[编译产物引用 SDK 的公开包名](packages/compiler/src/compile.ts#L239)以及真实编辑器入口 |
| [products.json](distribution/products.json#L15)与 [release.mjs](distribution/release.mjs#L268) | 三种产品均仅以 compiler、runner-worker 为 JavaScript 顶层入口，SDK 经依赖统一放在 engines/node_modules/@veriq/runner-sdk。对自有包声明所需运行文件、清单和资源。许可证、依赖版本冲突检查和第三方动态资源保留 | 保留 [启动脚本](distribution/release.mjs#L417)与[隔离环境](deploy/linux/isolation/guest.mjs#L72)引用的 Worker 和编译器路径。把[固定 SDK 路径探测](distribution/release.mjs#L292)改为从实际 Worker 所在位置通过包名解析、加载并验证托管路径 |
| [测试发行包](packages/runner-sdk/tests/distribution.ts#L15)与[手写导出](packages/runner-sdk/tests/distribution.ts#L60) | 这个入口只编译 .ts。若 SDK 已引用 redaction.mjs，必须在测试包内显式复制模块和声明，按实际需要补子路径导出 | 分别验收安装用运行包和面向普通用例的 SDK 测试包，避免用一种包的通过结果代替另一种 |

**独立修复**　[network.ts](packages/runner-sdk/src/observers/network.ts#L200)保留在 SDK。让注册时确定的窗口终点与有效截止点决定结果，finalize 只读取判定。无需为一个计时规则拆出新的公共计时包。第 12 条的早读和晚读应得到一致结论。T02、T12 可先独立交付，仅 T18、T22 要求同时发布。

**交付验收**　分别验证 server、runtime、desktop 三种产品，交换顶层遍历顺序后，SDK 位置和文件摘要保持一致。离开工作区，覆盖普通和托管执行、编辑器、动态 schema、浏览器资源及许可证。若新位置不能加载 TypeScript，暂停路径切换，先验证预编译 SDK 与 contracts 的等价入口。保留可工作的整套旧装配，禁止把新旧两套 SDK 同时加入包中掩盖路径问题。

### 15.4 让检查入口跟随真实所有者（19、20）

1. 将 [apps/web/tests/unit/control.test.ts](apps/web/tests/unit/transport/control.test.ts)（原第 3 行）移到已存在的 tests/unit/transport/，同步第 3、32 行相对路径。[Web 的分组入口](apps/web/package.json#L69)即可发现它。保留历史上没有 .test 后缀的分组用例。根 [test 和 check](package.json#L13)分别组合独立的 Web 请求转换用例与 Web 主 tsconfig 的 tsc --noEmit。完整分组中有[浏览器](apps/web/tests/unit/agent/agent-markdown.ts#L66)和[监听端口](apps/web/tests/unit/support/temporary-query-cleanup.ts#L80)依赖，不直接全部并入根单测。[桌面单独调用](apps/desktop/package.json#L35)在过渡期更新路径，确认 Web 确实覆盖后再移除重复调用，保留桌面自己的桥接验证。
2. [TS 边界检查](scripts/check_ts_boundaries.mjs#L11)使用流式 NUL 分隔读取，保留用于成员判断的名称集合，仅对源码和真实引用查文件。此做法仍需与文件名数量相应的内存，不声称内存恒定。对新公开入口显式登记源码映射，同时保留对忽略文件、缺失资源和真实循环的检查。不要通过排除外部资源来消除检查失败。
3. 迁移前后以测试名称、归属入口和运行平台比对，确认没有遗漏、重复计入或误收夹具。针对[引用源码入口的桌面测试](apps/desktop/tests/renderer-feedback.vite.ts#L10)与[引用页面导出的 Web 测试](apps/web/tests/interaction-fixture.tsx#L7)，分别验证源码和真实构建产物的加载，不能仅以别名测试证明发布包完整。

<a id="expanded-migration"></a>

### 15.5 新增调用链的重构与迁移对照（38–54）

以下改造都可以在现有模块内落地。先分出负责判断的函数，再切换实际调用者。需求原件读取和锚点归属通过 assets 的现有库入口导出，其他调整优先保留为模块内函数。已有模块之间的依赖方向不变。每一行的右侧链接指向唯一实施清单。

| 问题 | 为什么这样分工，现有实现如何迁移 | 执行 |
| --- | --- | --- |
| [38](#issue-38) | 读取条件重复且资产入口遗漏比较。由 `requirements.rs` 分离需求读取与缺陷读取，经 `assets/src/lib.rs` 窄导出。`documents.rs` 管二进制和审计，资产命令管 Base64，助手管选材授权与封装。 | [T38](#t38) |
| [39](#issue-39) | `import.rs` 解释定位后缀，`citations.rs::preview` 保留旧的键到序号映射、修正展示归属。按位置新建时检查歧义，已存关联继续按完整键读取。无需更改持久化格式。 | [T39](#t39) |
| [40](#issue-40) | 提取次序只在解析时完整可得。`import.rs::cite` 提供有序输入给 `selected_text`，`assistant/files.rs` 继续分配预算。与 T39 共用定位键，不让助手依赖页面预览。 | [T40](#t40) |
| [41](#issue-41) | `requirements.rs::trace` 负责关联和 impact，私有历史函数只依赖发布及分页。`documents/citations.rs` 的最新一次结果与此处完整历史页口径不同，保持独立。 | [T41](#t41) |
| [42](#issue-42) | `assets/src/quality.rs` 记录复测事实，`control/src/defects.rs::update` 承接首次选择，`query_views.rs` 保留无详情兼容读取。只改首次建行，不另建同步作业。 | [T42](#t42) |
| [43](#issue-43) | Web 在 `waitForPublicationReceipt` 前识别候选，桌面在 `services.ts` 对应分支核对。录制新键在 `draft-model.ts` 统一构造，T44、T14 复用。T21 只迁入口，T13 不改发布证明。服务端快照和重放逻辑保留。 | [T43](#t43) |
| [44](#issue-44) | `contracts/src/index.ts` 组合现有 Key 校验与字段写入长度。Web 编辑、导入与桌面自动列名都在写前使用，服务端独立检查。保留 DatasetFieldsV2 读定义，T27 不改排序，T35 不重做校验。 | [T44](#t44) |
| [45](#issue-45) | 托管入口决定展示上限，`compiler/src/validate.ts` 负责剩余额度，`contracts/src/dataset.ts` 负责停止遍历。沿用 `compiler/src/dataset.ts` 转出接口，不改 T11 步骤标识或 T18 包边界。 | [T45](#t45) |
| [46](#issue-46) | `skills.rs::list` 只向相应主体返回所需判断。`SkillLibrary.tsx` 在现有行内区分按钮作用域，无需拆目录或新权限服务。写时仍由 `owner` 和工作区分支复核。 | [T46](#t46) |
| [47](#issue-47) | `AgentPreferences.tsx` 直接编辑已有 ID 集合，分页目录仅供选择。`Conversation.tsx` 管普通消息意图，沿用 `retry.ts` 的摘要与 `skills.rs::prepare` 的检查。与 T46 可分别交付。 | [T47](#t47) |
| [48](#issue-48) | `skills.rs` 独立完成一次提交与条件写回，`skills/sandbox.rs` 保持原沙箱边界。T09 登记业务任务。撤去仅凭创建时间清扫的提案，T33 的模型截止时间不可移植到此表。 | [T48](#t48) |
| [49](#issue-49) | `browser.mjs` 冻结事件，`main.mjs` 和宿主转发，`ipc/recording.ts` 只保留一个轮询。工作区跟踪真实保存结果并处理冲突另存，`App.tsx` 在受控离开前等待。复用草稿写队列，无需持久批次协议或扩展 T28。 | [T49](#t49) |
| [50](#issue-50) | `choices.rs` 区分查表和修订失败，`source-choices.tsx` 管读取器代次及重试，`AnnotationDataPanel.tsx` 管人工确认。可变表协议不动。T49 与此项可共享渲染夹具，保存与选择逻辑分开。 | [T50](#t50) |
| [51](#issue-51) | `journal.rs` 解释阶段，`reports.rs` 只投影普通取消的必要条件。`offline/desktop.rs` 复核实际执行和目标。沿用现有读写通道，无需与读任务共享执行句柄或依赖 T29 的回执。 | [T51](#t51) |
| [52](#issue-52) | `lib.rs::supervise` 管按尝试退避，`profile.rs::persist` 管单次文件写入，`offline.rs` 与 `journal.rs` 复用条件关闭语句完成本地事务。T15 只评估索引，T09 不接管 Agent 停机。 | [T52](#t52) |
| [53](#issue-53) | `RequirementLocation` 同时约束读写，Web 控件和桌面宿主校验均需对齐。`citations.rs` 保留真实位置匹配。T39 只纠正归属，不产生新编号，两项可独立交付。 | [T53](#t53) |
| [54](#issue-54) | 控制生成器描述传输对象，平台 schema 约束消费端，Web 复用写入长度常量。`attachment_uploads.rs` 仍校验用途、身份和批内引用。沿用 T28 许可，不改 T38 原件读取，不重复实现上传。 | [T54](#t54) |

<a id="rollout"></a>

## 十六、实施阶段与验收

### 16.1 阶段、依赖和退出条件

每条发现只在一个阶段列为主责事项，跨阶段的兼容工作在对应章节说明。阶段内按行列出的业务切口分别交付，不把同一阶段合成一次大改动。本轮未执行下列任何验证。

| 阶段及主责编号 | 为什么此时做 | 实施顺序 | 可以进入下一步的条件 |
| --- | --- | --- | --- |
| **0　建立可比基线** · 19、20 | 没有基线，移文件后很难判断检查通过是因为修复还是遗漏 | 先保存当前测试名称和入口、公开导出、操作与通道集合、迁移历史摘要和产品文件清单。再迁 control.test.ts，补根检查，修正 TS 枚举 | 旧测试逐项有归属，Web 可单独发现该测试。真实外部资源可解析，忽略或缺失目标仍报错。基线与新增覆盖能分开统计 |
| **1　先修直接影响用户的局部行为** · 01、02、03、12、13、27、29、31、38、42、49、50、52 | 这些问题都有短路径反例，可以独立交付，无需等待大范围移目录 | 先分离清理、修复敏感键和私有文件读取。并行处理计时边界、未决请求、设备排序、IPC 回执和报告显式上下文。按 13.2、14.2–14.3、15.1、15.3 分拆。按 15.5 独立处理原件、复测、录制与离线导出 | 清理受阻不拖累临时表。已登记的保护值不进入待交付 Trace 文本。超时早读和晚读一致。回执丢失不重复入队。偏好可恢复。跨页证据无需预读。撤权与错误作用域均拒绝。原件校验一致，首次补建保留复测，正常关闭等确认，冲突可另存，缺表可重建，容量错误有退避，队列与关闭一起提交 |
| **2　统一运行与结算规则** · 04、05、06、07、32、33、39、40、41、45、48 | 重试、归档互斥需要同一个运行锁，读取和结算可独立修复 | 先定串行资格和锁顺序，再补归档互斥及独立轮询。运行结果、报告观察和模型结算可并行。合并后复验重试全程。另做原件定位与摘录、追溯、编译诊断和脚本结算 | 两种顺序下重试与归档不能同时成功。无失去合格前驱的永久排队。未结束时无最终通过，报告可跟踪第二次完成。到期及取消的结果和计费稳定。有效位置可逆，摘录有序，重复查询和 V1 冗余诊断减少。请求取消后数据库可用时脚本回执可独立收尾 |
| **3　明确服务与数据边界** · 08、09、10、15、16、23、24、25、26、36 | 先固定历史输入、权限行为和可恢复路径，才能安全变更持久数据与长连接 | 先拆建池与迁移，核对清单，补 DDL 恢复，再写 closed_at。设备分派、权限映射、审计写入各自迁移。先做停机通知，再评估流优化。SQLite 升级单独发布 | MySQL 历史摘要完全匹配，干净安装、中断续做及升级后结构一致。清理不改变耗时。授权矩阵和审计语义无意外差异。停止后可恢复项按原协议继续，结果未知的脚本只登记待核对。SQLite 保留活动集合，索引有实测收益才升级，否则记录暂缓依据 |
| **4　迁移查询与界面消费者** · 14、17、21、28、34、35、37、43、44、46、47、51、53、54 | 先固定可消费的入口和真实许可，避免用新查询扩大旧授权 | T21 的公开入口和 T14 的能力先行，接收 T27 后做 T28。T17 先交付候选查询，待宿主许可明确再切桌面。T34、T35、T37 各自验收。T43 的录制新建键与 T14 可并行，串联桌面创建和试跑时先合入新键。T53、T54 和 T28 合并生成输入。独立核对 Skill 与历史取消 | 打开选择器只读所需页与有限回填，页外选择不丢失。各通道的有效操作与许可一致。单窗口只有一个宿主传输实例。统计口径可解释，助手读取不跟随页面默认大小变化。已核实的同候选不重复排队，字段写入限制一致，失效默认可移除，取消按钮遵循已知阶段。真实位置可关联，附件请求能按用途表达 |
| **5　切换跨进程协议与发布装配** · 11、18、22、30 | 旧读取者会拒绝新字段，包路径变化又跨越三个产品。需要按实际兼容关系切换 | 先升级事件读取和引擎清单消费者，再切 SDK 依赖、编译器虚拟入口、文件范围及探测。最后打开新字段写入，删除无调用者的兼容路径 | 新旧格式按 15.2 互操作，旧记录仍可读。四个平台映射一致。三种产品独立加载，SDK 只有一个解析位置。改变遍历顺序或无关测试文件不改变运行文件清单 |

**可以并行的部分**　阶段 0 先记录受影响路径的最小基线，安全修复无需等待全仓检查改造。阶段 3 的迁移准备、阶段 5 的旧事件样本收集可从阶段 1 开始，代码改动按第十七章的直接依赖交接。设备候选查询须先于新选择器上线。新事件读取须先于写入。SDK 包导出、Worker 依赖与发行路径必须作为同一候选版本验收。若只完成部分阶段，仍须保留尚有调用者的旧入口。

### 16.2 首批变更如何领取

先按 [T00](#t00) 记录本次变更所需的基线。首批可并行安排 T19 的 Web 测试归位、T02 的 Trace 保护和 T01 的清理隔离。新增项先取 [T38](#t38)、[T49](#t49)、[T52](#t52)，分别保全原件可信性、编辑结果和本地恢复条件，三个改动点彼此独立。T19 落地后，用 [T27 的设备排序](#t27)验证从菜单、持久化到查询的完整链路。任务状态只在第十七章维护，前十六章说明判断依据、目标结构和切换原则。

### 16.3 验收记录与回退

每个交付单元记录受影响的原入口、目标入口、正向与拒绝场景、操作前后的持久状态、仍在使用的兼容路径和未验证的平台。源码审查只能确认调用关系。并发顺序、执行计划、浏览器行为、真实系统权限和发行包完整性需要在后续实施时单独验证。

| 类型 | 切换前的证据 | 失败时怎样处理 |
| --- | --- | --- |
| 模块搬迁和界面 | 原入口和新入口在相同输入下的结果、加载顺序、焦点和取消行为一致。公开调用者、动态引用、测试别名和生成位置均已核对 | 切回原入口，保留已经验证的授权、脱敏及状态修复。不能通过恢复旧缺陷来消除新测试失败 |
| 事务和历史数据 | 并发顺序互换、失败注入、重复请求后核对运行、尝试、证据、审计和回执。历史数据修复先列出受影响记录及原因 | 停止新写入路径，仅回退到能识别当前结构的实现。保留证据和记录，未知状态单独核对。禁止改旧摘要、清空日志或把未确认操作登记为成功 |
| MySQL 和 SQLite | MySQL 核对迁移链、摘要、指纹和恢复结果。SQLite 对比活动记录集合、查询计划、读页数和写入成本 | [现有 MySQL 诊断](crates/server/control/src/maintenance.rs#L211)校验版本和结构，[旧 Agent](crates/runtime/agent/src/journal.rs#L86)只接受版本 0–6。变更前准备能识别新结构的兼容版本或已验证的恢复方案。不能仅替换回旧二进制或下调版本号 |
| 协议与发布 | 以真实入口检查旧读新写、新读旧写、字段上限、动态资源、依赖清单和产品差异 | 先停止扩展写入，继续保留兼容读取。包路径异常时整体切回已验证且兼容当前数据格式的配套产品，不拼装不同版本的 Worker、SDK 和浏览器 |
| 性能优化 | 固定数据量、同账号并发数、历史数量和任务状态，记录前后查询次数、扫描行数、延迟分布与锁等待 | 只有结果集合和权限一致且指标改善才保留优化。若没有可解释的收益，撤回缓存、批量化或额外通知逻辑，保留已分离的查询接口 |

### 16.4 何时停止拆分

- **目录调整到调用方能独立修改为止。** 设备查询不再要求修改身份解析，报告页面调整不再影响助手采样，调整日志标签不再改变授权，即达到主要目标。没有第二个真实调用方时，优先保留模块内函数。
- **共享以语义一致为前提。** 审计写入可以复用，业务事件含义仍由原模块决定。图表可以共享范围表达，只有口径一致才共享取数逻辑。保留必要的平台差异。
- **额外基础设施需要实际证据。** 当前方案不新增常驻进程、数据库、消息中间件、全局前端状态库或通用仓储层。通知合并和批量查询先测量。已有模块能满足验收时停止扩展。

<a id="tasks"></a>

## 十七、按依赖排序的执行清单

**共 55 项待办。** T00 只做一次基线登记。T01–T54 与第一至十章的问题编号一一对应，例如 T27 的原始证据见第 27 条。任务按实施顺序排列，编号便于追溯。所有方框均未勾选。本次只做静态分析，下列改动、测试、测量和回退演练均留待实施。

| 阶段 | 推荐顺序，括号内为可并行分支 | 本阶段交付物 |
| --- | --- | --- |
| [0](#stage-0) | T00 →（T19、T20） | 可比较的输入、入口与测试范围 |
| [1](#stage-1) | T01、T02、T03、T12、T13、T27、T29、T31，另做（T38、T42、T49、T50、T52） | 先消除可独立复现的分歧 |
| [2](#stage-2) | T04 → T05，T05 与 T01 汇合后做 T06。T07、T33 可并行，T31 → T32。另做（T39、T40、T41、T45、T48） | 运行与脚本结算、报告观察、需求取材及编译诊断 |
| [3](#stage-3) | T23 → T36 → T08 → T10，T24 → T25。T09 停机联验接收 T48 的任务完成信号，T09 与 T07 汇合后做 T16。另做 T26、T15 | 可升级的数据结构、服务端职责和停止路径 |
| [4](#stage-4) | （T21 公开入口、T14、T27）→ T28 → T17 桌面接入。T17 查询先行。T43 新建键 → T44 桌面创建联验，并供 T14、T28 串联验证。T34、T35、T37、T46、T47、T51 可并行。T53、T54 与 T28 合并生成 | 稳定的跨端入口、业务查询与组件边界 |
| [5](#stage-5) | （T30、T18）→ T22 → T11 扩展写入。T11 旧记录展示修正可从 T00 后开始 | 可独立装配的产品和可兼容的事件格式 |

**执行约定**

- 每项的“前置”列出直接依赖。阶段是建议批次。没有共同改动点的分支可并行，不要求前一阶段全部完成。T00 以本任务涉及的范围为准。共用同一文件但改动不同函数时，后合并者先接收前一项的结果，再核对该文件的调用点。
- “文件”列出实施路径和建议扩展的验证入口。`control/src/` 指 `crates/server/control/src/`。未注明根目录的同级文件沿用所在行最近的目录，花括号表示同级文件。新增路径在第十一章或任务中标明。测试文件是建议扩展的位置，不表示已有全部断言。生成物按 12.4 从输入更新，禁止手改补差异。
- 每条问题只由一个任务负责实现和关闭。下游沿用前项实现与样例，变更影响到它时复跑相关回归。新增的跨模块场景在最终消费者处验收。完成后在该任务下记录变更版本、验收证据、平台、兼容范围和已验证的回退版本。前置仅部分成立、关键验证缺失或回退版本不兼容时保留未勾选状态。

<a id="stage-0"></a>

### 17.1 阶段 0 · 先固定比较对象

<a id="t00"></a>

- [ ] **T00　登记重构前基线**　前置为选定待改的工作区快照，包含未提交的相关文件。
  - **文件**　只读 [工作区清单](Cargo.toml#L1)、[独立宿主清单](apps/desktop/src-tauri/Cargo.toml#L1)、[根脚本入口](package.json#L13)、各受影响包的 package.json、[当前迁移数组](crates/server/control/src/maintenance.rs#L98)、[桌面操作](apps/desktop/src-tauri/src/operations.rs#L11)与[产品清单](distribution/products.json#L1)。
  - **改动**　在实施记录中固定源版本、工作区差异、入口与测试名称、操作和通道、历史迁移摘要、产品文件范围。性能任务另记相同数据量下的查询次数、读页数或延迟基线。基线记录只保留必要标识和摘要。
  - **风险**　把分支提交当作全部输入会遗漏新迁移。只比较用例总数也会掩盖测试换组和漏测。
  - **验收**　每项能指出具体比较对象及其来源。区分已存在的失败、未覆盖平台和本次新增行为。不能实测的指标明确留空。
  - **回退**　基线失配时废弃该次比较，按正确快照重新登记。无需回写项目文件或业务数据。

<a id="t19"></a>

- [ ] **T19　将 Web 转换测试归回 Web**　前置 T00。
  - **文件**　[apps/web/tests/unit/control.test.ts](apps/web/tests/unit/transport/control.test.ts)（原第 3 行） → apps/web/tests/unit/transport/control.test.ts，根目录、apps/web 和 apps/desktop 的 package.json。
  - **改动**　先核对分组和历史用例，移动文件，修正第 3、32 行相对导入。保留 Web 分组发现规则。在 Web 包内为迁入的转换用例及完整类型检查分别加独立入口，再串入根 test 与 check。保留原 test:unit 分组，浏览器和原生用例仍按各自环境执行。桌面过渡期更新显式路径，Web 独立覆盖后移除该次重复调用。
  - **风险**　缩窄到仅匹配 *.test.ts 会漏掉现有的普通 .ts 分组用例。
  - **验收**　按名称和平台比对，原用例无损，control 测试由 Web 直接发现一次，桌面桥接验证仍在。仅 Web 主入口的类型错误能被发现。
  - **回退**　文件、两处导入及测试入口成组恢复，保留至少一个可以发现该组测试的入口。后续修改只落到当前有效路径。

<a id="t20"></a>

- [ ] **T20　流式读取文件名并减少无关文件检查**　前置 T00。
  - **文件**　[scripts/check_ts_boundaries.mjs](scripts/check_ts_boundaries.mjs#L11) 的 sourceRoots、tracked、sources 和 relativeTarget。对照 apps/web/src/app/layout.tsx、apps/desktop/src/shared/help-guides.ts 的外部资源引用。
  - **改动**　保持 Git 的已跟踪及未忽略未跟踪规则，流式读取一次 NUL 分隔的文件名，跨块保留未完成的路径。只对源码和已引用的候选检查存在性，覆盖 relativeTarget 及 [packageTarget.source](scripts/check_ts_boundaries.mjs#L87)。收齐清单并确认 Git 正常退出后再报告缺失。T21 另登记新增入口。
  - **风险**　只看源码目录可能把仓库内的图片与 JSON 判为缺失，也可能放过被忽略的依赖。
  - **验收**　同一源码的边界结论与基线一致。大量无关路径、空格和非 ASCII 路径不会中断解析。缺失、被忽略和反向导入仍有明确报错。
  - **回退**　若新枚举结果不一致，恢复旧匹配逻辑，改为分源码根流式读取并分批核对外部目标。子进程失败或清单不完整时检查失败。

<a id="stage-1"></a>

### 17.2 阶段 1 · 独立修复高影响路径

<a id="t01"></a>

- [ ] **T01　隔离过期清理并解除快照外键阻塞**　前置 T00，确认允许过期的载荷与需要保留的元数据。
  - **文件**　[observations.rs](crates/server/control/src/evidence/observations.rs#L18)、[tables.rs](crates/server/control/src/tables.rs#L213)、[maintenance.rs](crates/server/control/src/maintenance.rs#L517)。对照 0042、0043 表结构，扩展 tests/integration/distributed/retention.mjs 和 editor-expiry.sh。
  - **改动**　将 tables.rs 已有的 15 秒限频保留在统一调度处，按第 01 条分三组，上一组失败不跳过下一组。来源按 created_at、id 每批最多 32 条，锁内复核 READY/FAILED、已关闭释放、证据已确认或已退役、保留期和 cleaned_at。无引用时清理合格来源。有已清理快照时，若需保留关联则只清允许过期的 evidence，并在 LIMIT 前排除已清空的保留行。允许删元数据时才同事务先删已清理子行再删父行。物理目录交给 T06。
  - **风险**　错误扩大候选范围会损坏仍在使用的证据。只跳过有引用记录可能让首批候选长期占满。
  - **验收**　同批覆盖无快照、已清理、未清理和未关闭四类记录。重复处理可继续向后推进。注入来源删除错误，其他四类记录仍可过期。核对已有文档不被改写，新文档的 expected、found 符合所选策略。
  - **回退**　停用新证据删除步骤，保留隔离后的临时表清理。已删除内容只能依据可验证的保留副本恢复，不解除外键。

<a id="t02"></a>

- [ ] **T02　修正 Trace 动态键脱敏**　前置 T00。
  - **文件**　[packages/runner-worker/src/capture.ts](packages/runner-worker/src/capture.ts#L63)、同包 tests/capture.test.ts。对照 packages/runner-sdk/src/evidence.ts 和 [tests/privacy-keys.test.ts](packages/runner-sdk/tests/privacy-keys.test.ts#L5)。
  - **改动**　在 Capture.clean 原位统一动态键与值的保护范围。命中动态键时遮蔽整对象或放弃资源。保留协议固定字段，拆开解析与清洗错误。无法安全交付时 publish 返回 false，由 execution.ts 按整份 trace.zip 记录 ARTIFACT_MISSING。此时不改变 SDK 依赖，T18 再搬运已验证实现。
  - **风险**　逐键替换会造成键覆盖，错误清洗固定字段会破坏 Trace 结构。
  - **验收**　用合成内容覆盖嵌套、复合、编码、重叠和多键冲突。检查交付压缩包内相关文本资源，无保护值残留，普通内容和必要结构可读。
  - **回退**　暂停受影响的 Trace 整包交付并明确标记缺失。不得恢复已知会保留敏感键的发布逻辑。

<a id="t03"></a>

- [ ] **T03　统一 CLI 私有凭据文件读取**　前置 T00。
  - **文件**　[apps/cli/src/main.rs](apps/cli/src/main.rs)（原第 440 行）、[enroll.rs](apps/cli/src/enroll.rs#L155)，新增同目录 private_file.rs。复用 [Windows 平台实现](crates/platform/native/src/windows/account.rs#L94)，扩展 tests/integration/server/cli.mjs 和平台测试。
  - **改动**　按第 03 条统一安全打开及限长读取。员工保留相对路径和 trim，设备保留绝对路径与 64 个小写十六进制字符校验。[登出重读和删除](apps/cli/src/enroll.rs#L200)也要复核原文件身份与内容，无法保证目标未被替换时保留文件并提示处理。CLI 本地命令迁移交给 T29。
  - **风险**　先检查路径后重新打开可能读到不同文件。错误消息可能携带凭据。
  - **验收**　Windows 和 Unix 分别覆盖合法私有文件、错误所有者、过宽权限、链接及超大文件。首次读取被拒不发请求。登出后换文件不能误删或重发，区分远端已撤销和本地清理失败。Windows 使用实际 ACL 夹具，日志与异常不含令牌。
  - **回退**　保留平台保护。无法证明读取安全的入口暂时拒绝，其他凭据类型继续走已验证的读取路径。

<a id="t12"></a>

- [ ] **T12　固定网络观察窗口的判定时刻**　前置 T00。
  - **文件**　[packages/runner-sdk/src/observers/network.ts](packages/runner-sdk/src/observers/network.ts#L200)、[execute-step.ts](packages/runner-sdk/src/execute-step.ts#L286)、同包 tests/network.test.ts。
  - **改动**　复用 armObserver 已保存的 timeout 与 fixedEnd。[匹配请求时](packages/runner-sdk/src/observers/network.ts#L223)一次取时，按固定窗口和有效截止共同筛选。finalize 在决定成功前比较两者，窗口晚于截止则到期失败。保留 waitFirst、UNTIL_ACTION_SETTLED 及释放语义。建议相等时按窗口完整结束处理，取消信号优先。调用方沿用外层剩余时间。
  - **风险**　延迟读取、多个观察器顺序及零次请求会改变原先的分支选择。
  - **验收**　可控时钟下覆盖早于、等于、晚于截止点以及取消。第 12 条的 60 毫秒和 220 毫秒两次独立读取均应超时，完整且按时结束的窗口晚读仍成功。
  - **回退**　撤回计时重排时保留防误报条件。对无法证明窗口完整的观测返回超时或未完成，不能判通过。

<a id="t13"></a>

- [ ] **T13　保留一次确认对应的未决请求键**　前置 T00。T19 先合并时直接扩展其新测试位置。
  - **文件**　[ExecutionPlansPage.tsx](apps/web/src/features/runs/ExecutionPlansPage.tsx#L603)、同目录新增 usePlanTrigger.ts。apps/web/src 下新增 lib/request-intent.ts，修改 features/workspaces/{WorkspaceControls.tsx,WorkspacePage.tsx,adapters.ts} 与 transport/control.ts。扩展 T19 所指的 control.test.ts、tests/integration/server/workspaces.mjs 和 tests/e2e/browser/journeys/{workspaces,execution-plans}.spec.ts。
  - **改动**　把键的所有权从弹窗和转换函数交给发起操作。计划按账号、工作区、计划 ID 和确认意图保存键，版本变化时提示核对。创建工作区还没有目标工作区 ID，改用账号、目录键和确认输入指纹。改名绑定工作区、原 expectedRevision 与输入指纹。显式传到创建、[改名](apps/web/src/features/workspaces/WorkspacePage.tsx#L384)及触发接口。回执未知时复用，明确成功或新意图时结束旧意图。跨刷新只保留有期限的非敏感标识。
  - **风险**　输入改变后误复用、账号切换串用或响应丢失立即换键都可能产生错误结果。
  - **验收**　A 丢回执、B 成功、再重试 A 只产生一条 A 运行。创建和改名同键可取回原结果，变更输入不得复用旧键。覆盖[浏览器与宿主分流](apps/web/src/transport/api.ts#L151)和[桌面转换](apps/desktop/src/renderer/ipc/tauri.ts#L58)，确认键不被覆盖。退出账号后旧意图不可用。
  - **回退**　关闭未验证的自动恢复，保留未决键。没有按键查询状态的接口，已取得 runId 才能用 statusUrl。结果未知且条件不变时仅允许用户确认后同键重试，版本或授权已变则先核对记录。

<a id="t27"></a>

- [ ] **T27　让设备偏好中的四个字段均可查询**　前置 T00。若修改请求转换用例，按 T19 迁移进度选用唯一有效路径。
  - **文件**　control/src/{preferences,device_access}.rs、[控制服务生成器](tools/contract-generator/generate.mjs#L2614)、apps/web/src/features/runtimes/{RuntimePage.tsx,adapters.ts} 和 app/agent-forms/InlineFormRouter.tsx。对照 contracts/fixtures/preference-fields.json、packages/contracts/openapi/platform.yaml，按 12.4 更新受影响产物。扩展 tests/integration/server/{session,isolation}.mjs 与 tests/e2e/browser/{pages/table-sorting,components/execution-device-consistency}.spec.ts。
  - **改动**　按 14.3 支持四项内不重复的设备排序，过滤、计数与分页共享授权范围，服务端保留单项 name 兼容，菜单和偏好不新增 name。同步控制服务 sort 约束。保留 Web 的 includeRevoked=true。桌面当前无此参数许可，先在明确的桌面调用处省略该参数并说明仅含未撤销设备，不能在通用传输里静默丢字段。T28 接收此基线。
  - **风险**　按未脱敏成员数量排序会暴露隐藏差异。扩大宿主许可、把用户输入直接拼进 SQL 或强行重写历史偏好都会引入新风险。
  - **验收**　逐项验证双向排序、重新登录、旧 trust 和多项组合、重置及跨页稳定性。拒绝非法列、重复列和超限组合。用户不可见的成员名单变化不得改变 sharing 排序。检查 [Web 设备目录](tests/e2e/browser/components/execution-device-consistency.spec.ts#L428)和桌面内嵌页的不同参数。
  - **回退**　回退服务端前先让菜单和查询转换只发送旧端可执行的单项 createdAt 或 lastSeenAt，保留账号原值并允许清除。保留桌面参数限制。

<a id="t29"></a>

- [ ] **T29　统一 Agent 回执分类**　前置 T00。与 T03 共改 CLI 入口时先合并其文件读取改动。
  - **文件**　crates/contracts/desktop/src/{lib.rs,agent_reply.rs}，apps/cli/Cargo.toml、Cargo.lock、[CLI local](apps/cli/src/main.rs#L186) → 同目录 local.rs，[Tauri ipc.rs](apps/desktop/src-tauri/src/ipc.rs#L304)。对照 crates/runtime/agent/src/ipc.rs，修改 [desktop-errors.ts](apps/desktop/src/shared/desktop-errors.ts#L70)，扩展 [retention-policy.test.ts](apps/desktop/tests/retention-policy.test.ts#L93) 和 tests/integration/runtime/native-agent.test.mjs。
  - **改动**　共享版本、请求 ID、错误码和成功作用域解码。保留桌面现有超时、授权及专有载荷检查。CLI [读取回执](apps/cli/src/main.rs#L254)补完整帧和按操作的等待上限，覆盖桌面状态、报告、清理及[离线包](apps/desktop/src-tauri/src/ipc.rs#L435)。发送后断开、错帧、超时均不得当成未执行。提示“无法确认操作结果”，避免收到错误回执却提示未收到。发送端[报告读者已满](crates/runtime/agent/src/ipc.rs#L131)也可能返回 REJECTED，客户端只按实际错误码分类，不反推原因。
  - **风险**　错误分类会诱发重复操作，过宽的公共协议会扩大渲染层能力。
  - **验收**　同一组 BUSY、REJECTED、RESULT_UNKNOWN、错误版本、错 ID、错工作区和发送后断线样例覆盖各分支。清理或配置返回 REJECTED 时区分处理失败与实际效果待核实，不自动重发。加入中途写入后失败的样例。停止确认、帧限制与许可集合保持。
  - **回退**　可分别恢复客户端专有解码，保留关联 ID 和作用域校验。证据不足的变更统一提示先查状态，不自动重发。

<a id="t31"></a>

- [ ] **T31　证据操作显式携带运行上下文**　前置 T00。
  - **文件**　apps/web/src/features/reports/{adapters.ts,ReportPage.tsx,ReportEvidenceActions.tsx,ReportAnalysisButton.tsx}，apps/desktop/src/renderer 下的 ipc/adapters.ts、[app/App.tsx 的构造点](apps/desktop/src/renderer/app/App.tsx#L153)、features/reports/{cloud-reports.ts,local-reports.ts}，扩展 [cloud-reports.test.ts](apps/desktop/tests/cloud-reports.test.ts#L77)。
  - **改动**　按 14.2 先统一只读运行与尝试参数，再切本地和云端调用方。由工厂注入原生动作，用显式能力替代具体类判断。显式委托实例方法，保留 report 与订阅返回值的 workspaceId、run.id 校验。两端完成透传后移除映射，保留宿主文件归属检查。仅对云端原生预览与保存按双权限提示或禁用，不收窄本地报告及 Web 原有读取。此时保留报告页组件位置。
  - **风险**　改为组合后可能丢失原型方法、误用云端分支，或把原始文件带进渲染层。
  - **验收**　将旧测试中“未预读即失败”改为直接核对跨页动作传给宿主的完整标识。该测试使用模拟宿主，另在原生入口分别验证双权限、缺一项和恶意错配标识。验证本地与云端预览、下载、历史查询、错误归属、撤权及取消。原生路径下分析按钮不得把原件取进渲染层。
  - **回退**　保留显式上下文和授权复核。旧调用者仅在上下文完整时通过兼容转接，否则暂停相应动作，不通过预拉所有用例补齐。

<a id="t38"></a>

- [ ] **T38　统一需求原件读取与完整性校验**　前置 T00。
  - **文件**　crates/server/assets/src/{requirements,lib}.rs，control/src/documents.rs、providers/assistant/files.rs。对照 auth.rs、[turns.rs](crates/server/control/src/providers/assistant/turns.rs#L421)。扩展 tests/integration/{assets/http,assets/documents,server/documents,server/assistant-files,server/role-policy}.mjs。
  - **改动**　由 assets 导出接受现有数据库连接的窄查询接口和内部字段私有的结果，消费结果做校验，失败不给下游字节。先修 get-source，再切另两处。助手仍先释放连接再在阻塞线程验算，保留发送前再授权和[原件锁定检查](crates/server/control/src/providers/assistant/turns.rs#L147)。文档下载仍在校验后记成功审计。T24 不再迁移这段业务判断。
  - **风险**　错用缺陷权限会误拒普通下载。错误 ID 回落首件会返回另一份材料。
  - **验收**　多件精确取第二件，传错 ID 不回落。覆盖缺项、错位、摘要不符、跨域、无权、归档写限制及有无采集回执的缺陷附件。逐入口对照格式与原有审计行为。仅文档入口断言 requirement.download，助手失败不外呼。
  - **回退**　可退回各自读取实现，保留三处失败即拒绝的校验。未能验证的入口暂停返回原件，保留原文件和摘要。

<a id="t42"></a>

- [ ] **T42　补建缺陷详情时承接原有复测选择**　前置 T00。
  - **文件**　改 control/src/defects.rs。对照 defects/query_views.rs 和 crates/server/assets/src/quality.rs。扩展 tests/integration/server/{manual,defects}.mjs 及 tests/integration/runtime/full-stack.mjs。
  - **改动**　在首次 INSERT 的 selected_retest 值中使用作用域明确的最大有效复测 ID，保留重复键不改值和后续显式覆盖。复用 manual.mjs 的已关闭样例接入控制台更新。存量空值单列核查，缺依据时保留。
  - **风险**　重开和从未选择均可能为空。全量回填或改成读时 COALESCE 会篡改用户选择。
  - **验收**　资产入口登记手动和自动复测，分别覆盖通过已关闭、未通过仍开放、从未复测、已有详情和重开后再次改号。对照控制台返回的任务或手动标识与资产历史，不能混用 jobId 和 attemptId。保留关闭须显式满足通过条件、旧 revision 和无权限拒绝，拒绝不改变成功审计或业务记录。
  - **回退**　撤回首次插入的初始化语句，保留已写入的合法关联、旧回执与全部历史，不批量清空。

<a id="t49"></a>

- [ ] **T49　把录制正常结束改成停止采集、交付、确认后关闭**　前置 T00。
  - **文件**　apps/desktop 下 recorder/{browser,main}.mjs、src-tauri/src/recording.rs、src/shared/bridge.ts、src/renderer/{ipc/recording.ts,features/recording/RecordingWorkspace.tsx,app/App.tsx}。复用 ipc/draft-transport.ts、features/recording/draft-model.ts。扩展 tests/{recorder.test.mjs,recording-transport.test.ts,renderer-feedback.fixture.tsx} 与仓库 tests/e2e/desktop/renderer-feedback.spec.ts。
  - **改动**　① 在原通道加可重复调用的结束准备动作，同时冻结步骤和事件，迟到写操作按 denied 返回。保留会话核验，按 16 条读到空，所有正常退出共用同一个结束 Promise。② 每次变更跟踪最新 put 的结果，分开保存与列表刷新错误。没有待存变更的空草稿可直接离开。按[已有串行队列](apps/desktop/src/renderer/ipc/draft-transport.ts#L13)确认，失败保留冻结快照，复制用新 ID、预期修订 0。③ 确认保存后再关闭导出，重新[读取切换目标](apps/desktop/src/renderer/features/recording/RecordingWorkspace.tsx#L905)。新建、复制和 [App 导航](apps/desktop/src/renderer/app/App.tsx#L800)及[打开报告](apps/desktop/src/renderer/app/App.tsx#L459)均接入，不能等卸载再启动。
  - **风险**　一次全返可能超[帧上限](apps/desktop/src-tauri/src/recording.rs#L223)。冻结与保存分次调用，不跨 IPC 持有宿主锁。[宿主](apps/desktop/src-tauri/src/recording.rs#L412)在导出落盘前已清录制器，不能保证导出失败可用原会话重试。撤权或[工作区已变](apps/desktop/src-tauri/src/main.rs#L522)时不能跨域补写。
  - **验收**　按第 49 条从子进程、宿主、渲染桥到本机草稿核对 ID、顺序及保存版本。补同 ID 连写、回复晚到、列表刷新失败、冲突另存失败再重试、原稿不被覆盖、切回原稿读最新版本、导出失败但草稿已保存。保留队列及步骤容量限制、隐藏输入值，异常卸载不承诺找回未交付批次。
  - **回退**　先结束可正常关闭的会话，冲突保留快照并提供另存。成组撤录制器、宿主、渲染端协议变更，不删已确认草稿或脚本，不将导出成功当成保存确认。

<a id="t50"></a>

- [ ] **T50　让选择源缺失与版本冲突走不同恢复路径**　前置 T00。
  - **文件**　apps/desktop 下 src-tauri/src/recording/choices.rs、src/renderer/features/recording/{source-choices,AnnotationDataPanel}.tsx。对照 src-tauri/src/recording.rs、src/renderer/ipc/{recording,local-query}.ts、RecordingWorkspace.tsx、RecordingStepList.tsx。扩展 choices.rs 测试和 tests/renderer-feedback.fixture.tsx、仓库 tests/e2e/desktop/renderer-feedback.spec.ts。
  - **改动**　在本机 entry 区分错误原因，按操作保持可变 query、replace 的原错误约定。选择源实际通过[本地表桥](apps/desktop/src/renderer/ipc/recording.ts#L56)调用。将 ready 绑定 identity 和 retry。重建中和失败时保留逻辑查询键，独立标记暂不可用，停用过期读取器的查询和确认，迟到创建立即关闭。用户重试成功后刷新原条件，显式重新确认才写入。
  - **风险**　表已主动关闭和自然过期都会表现为缺失。脱离来源生命周期的自动重试会将旧选择应用到新数据。
  - **验收**　将[现有失败场景](apps/desktop/src-tauri/src/recording/choices.rs#L445)扩为错误码断言。分别核对宿主真实返回和渲染交互，含工作区选项、[列绑定](apps/desktop/src/renderer/features/recording/AnnotationDataPanel.tsx#L230)、重建又失败再重试、换源、卸载、旧回复及筛选页码。重建不重放可变写入，重新确认只追加一次。
  - **回退**　恢复旧错误映射，保留来源重选入口与版本检查。不延长期限，不把已失效表重新登记为有效。

<a id="t52"></a>

- [ ] **T52　隔离离线导出容量错误，保证本机队列与关闭状态一起提交**　前置 T00。保留 T15 的索引职责和 Agent 自身停机路径。
  - **文件**　crates/runtime/agent/src/{lib,offline,profile,journal}.rs。对照 ipc.rs、offline/desktop.rs 与平台 sync_dir。扩展对应 Rust 单测及 tests/integration/runtime/agent.test.mjs。
  - **改动**　① 常驻 supervise 识别 record.package 与容量错误，登记 retry[id] 及 30 秒 disk_retry，next_claim 取较晚值，防止[迟到领取回复](crates/runtime/agent/src/lib.rs#L194)缩短它。保留 Ok(false) 在线结算、[恢复命令](crates/runtime/agent/src/ipc.rs#L493)及[单次 CLI](crates/runtime/agent/src/offline.rs#L109)显式失败。② persist 在独占成功后才登记清理，先关句柄再尽力删未改名临时文件，保留原错误。③ 先按尝试核对正式文件与报告，已改名则保留并按平台补同步。文件成功后复用[有条件关闭](crates/runtime/agent/src/journal.rs#L256)，与队列写入用同一连接和事务，核对行数。旧行已有报告或回执时先比对，不符停止，符合只补缺步。事务内不做文件操作或外呼。
  - **风险**　通用 persist 还写租约、凭据和 nonce。保留权限及替换顺序，禁止按目录扫删。[Windows 的目录同步](crates/platform/native/src/windows.rs#L102)不能提供与 Unix 相同的验证。对已持久化的 pending 保留原请求身份和重放条件。
  - **验收**　逐点注入容量、权限和完整性错误，含队列写后关闭前失败、提交结果未知、旧报告已同步、退避中收到领取回复及 Recover。验证其他任务续租，退避时不重复导出，到期按原尝试恢复，不重复 START，不抹去 proof 或回执。另测令牌替换和[12 秒停机等待](crates/runtime/agent/src/lib.rs#L446)，不要求在停机内等完 30 秒退避。
  - **回退**　停新领、恢复空间，按已有截止时间受控停止。保留未决 journal、正式文件、队列和回执，切换到可读当前库的兼容版本。若 T15 已交付则保留其索引。不得以强制排空、删队列或重发任务为回退前提。

<a id="stage-2"></a>

### 17.3 阶段 2 · 统一重试、归档、查询和结算

涉及历史数据的验收先在隔离环境中用合成记录复核。重试接口还需覆盖 [CLI 的实际调用](apps/cli/src/main.rs)（原第 428 行）。

<a id="t04"></a>

- [ ] **T04　统一串行任务的推进和重试资格**　前置 T00。
  - **文件**　[crates/server/plans/src/lib.rs](crates/server/plans/src/lib.rs#L410)、新增同目录 sequential.rs、[control/src/jobs.rs](crates/server/control/src/jobs.rs#L125)，对照 runtime.rs 与 console_plans.rs 的领取和取消条件。扩展 crates/server/plans/tests/mysql.rs。
  - **改动**　在 plans/src/lib.rs 声明 sequential 模块并公开供 control 使用的最小函数，传入原事务。tick 先筛候选，改用只锁运行行的领取或定位后单独锁运行并跳过占用项，再按矩阵序锁定相关任务及尝试。jobs.rs 只改 retry 分支，先按工作区定位，再按相同顺序锁定，重读前驱当前代次、权限、后继与取消状态。任何后继离开 WAITING 拒绝原地重试，向调用方提示另建运行。已有异常只列出待核查记录。
  - **风险**　直接在原“先锁任务”代码后追加运行锁会引入反序。正常非串行任务也不能被新规则误挡。
  - **验收**　在 [managed-case.mjs](tests/integration/runtime/managed-case.mjs#L183) 用 plans/create 后触发多行矩阵，覆盖推进前后、后继已领取、并发、末项与非串行对照。原 plans/tests/mysql.rs 只检验推进，另从 HTTP/CLI 直接调重试。失败重试不留下永久不可领取的 QUEUED。被拒时没有新尝试和成功回执。
  - **回退**　暂时禁止串行前驱原地重试，保留正常调度与历史代次。不得自动把已执行过的后继改回 WAITING。

<a id="t05"></a>

- [ ] **T05　让归档与原地重试相互排斥**　前置 T04。
  - **文件**　[control/src/jobs.rs](crates/server/control/src/jobs.rs#L148)、[reports/document.rs](crates/server/control/src/reports/document.rs#L120)、[providers/assistant/tasks.rs](crates/server/control/src/providers/assistant/tasks.rs#L83)。扩展 tests/integration/runtime/managed-case.mjs 和 server/assistant-tasks.mjs。
  - **改动**　在 T04 的运行锁内读取归档记录、取消状态、当前 fence 和容量，已进入归档流程即拒绝重新排队。手动及自动归档在同一运行锁下复核任务和分析状态。保留手动分析的同键重放，给自动分析增加第 05 条的归档复核。重试只收 fencingToken，无请求键，重复请求按当前状态拒绝并查运行核实。归档代码由 T06 一次搬迁。
  - **风险**　只看 ARCHIVED 会遗漏排队、清理或失败等待恢复期间。只查候选而不在锁内复核仍有竞争。
  - **验收**　互换重试与归档先后顺序，分别加入活动分析和过期代次。两个互斥操作不能同时提交，失败侧不增加快照、任务或成功事件。覆盖先手动归档再自动出首版文档、已归档重提、FAILED 重排及手动分析同键回放。历史异常只读核对。
  - **回退**　保留有归档记录即拒绝重试的防护，必要时暂停新归档。原有证据、状态和未完成租约留给恢复路径。

<a id="t06"></a>

- [ ] **T06　拆分归档轮询和报告生成**　前置 T05、T01。
  - **文件**　[control/src/reports/document.rs](crates/server/control/src/reports/document.rs#L119) → 新增 reports/archive.rs，在 reports.rs 注册，更新 [maintenance.rs 的 worker](crates/server/control/src/maintenance.rs#L508)。扩展 tests/integration/server/assistant-tasks.mjs 和 tests/integration/distributed/retention.mjs。
  - **改动**　将 T05 的归档条件、queue_archive、retire 和归档候选段整体移入 archive.rs。文档保留 build、save、生成轮询。从共同条件生成归档、报告两个谓词，移除字符串替换。自动入队与清理领取都先筛选、再锁运行复核，清理再锁归档行，避免先持归档锁再等运行。沿用事务外删目录。领取后取回本次 lease_until，逐个 cleaned_at 写回和最终状态更新均核对当前 CLEANING 及相同未过期租期。清理、入队、报告各自提交和报错，候选失效有界跳过。
  - **风险**　INCOMPLETE 只允许出报告。[现有最终更新](crates/server/control/src/reports/document.rs#L225)只检查 CLEANING，旧领取者可能覆盖续领者。文件删除无法随事务回滚，锁外只处理已确认不可再用的快照。
  - **验收**　启用自动归档，按 ID 构造第 06 条三条记录。让首次清理超过五分钟并被再次领取，旧领取者不能覆盖新状态。中断后按相同存储键恢复，重复轮询无重复文档或错误的已归档状态。T01 的元数据清理仍独立。
  - **回退**　停用自动归档领取，保留手工查询、报告生成与 T05 防护。已领取项按原租约恢复，不伪造 cleaned_at。

<a id="t07"></a>

- [ ] **T07　统一当前运行结果和通知可见性**　前置 T00。用未归档单任务独立复现。T05 完成后再交叉核对拒绝重试时通知无变化。
  - **文件**　control/src 新增 run_query.rs，修改 lib.rs、[console_plans.rs](crates/server/control/src/console_plans.rs#L595)、[reports.rs](crates/server/control/src/reports.rs#L45)、reports/ci.rs、dashboard.rs、[notifications.rs](crates/server/control/src/notifications.rs#L99)。扩展 tests/integration/runtime/managed-case.mjs 与 server/notifications.mjs。
  - **改动**　迁入最终尝试关联、阶段和可空结果表达式，保留 reports::status 兼容入口。复用不依赖分组别名的完成条件，为 RUN_FINISHED 排除存在非终态任务的运行。不要将含 t.cancelled 的分组表达式直接拼入通知子查询。统一投递、列表、详情、统计和读标记的可见范围，未完成时隐藏原完成通知。[mark](crates/server/control/src/notifications.rs#L337) 目前按账号和 ID 更新，写入时也要复核范围，保留邀请接受及 agent-seen 的各自条件。将阶段与结果变化纳入修订判断，保留通知 ID、投递顺序和已读状态。
  - **风险**　查询分组变化可能混淆任务与运行。重新创建通知会造成重复投递，隐藏期间批量已读可能误标。
  - **验收**　按第 07 条验证失败、重排队、领取、执行和再次完成。中间阶段不显示通过，单条和批量已读不触及隐藏项。若两次读取之间已完成重试且计数相同，原通知结果与修订应更新，[跨页概览](apps/web/src/features/notifications/transport.ts#L28)应重读，旧序号不重复提醒。另核对 CI 单任务和看板排除调试运行。
  - **回退**　保留终态判定。若通知查询异常，暂时不展示无法确认终态的结果，保留原记录和序号，不重新投递。

<a id="t32"></a>

- [ ] **T32　恢复报告完成后的再次观察**　前置 T31 的适配器能力接口。可独立验证订阅，跨通知场景在 T07 合并后复核。
  - **文件**　[apps/web/src/features/reports/ReportPage.tsx](apps/web/src/features/reports/ReportPage.tsx#L1222)、新增同目录 useReportSubscription.ts，复用 adapters.ts 的 observeReportHeader，扩展 tests/e2e/browser/pages/reports.spec.ts。
  - **改动**　只提取订阅 Hook。首次读取、窗口聚焦、可见性变化和流回调统一处理。保留[手动 restart](apps/web/src/features/reports/ReportPage.tsx#L598)、诊断分支仅更新 generation 的约定及本地 subscribeHeader。终态只停当前子订阅，复查读到非终态时新建一份。同次 focus 与 visibilitychange 合并请求，成功刷新明细，覆盖已完成的重试。其余组件留给 T21。
  - **风险**　旧回调覆盖新运行，重复聚焦叠加连接，更新导致筛选或选中尝试被清空。
  - **验收**　完成后在别处重试，聚焦看到运行中并自动更新到再次完成。两次都读到完成时明细也能更新。连续聚焦只有一个观察者，卸载、撤权和切换工作区后旧回调无效。
  - **回退**　关闭有问题的自动重连，保留受授权的有限轮询或显式刷新。确保页面能退出旧状态，保留 T31 的上下文。

<a id="t33"></a>

- [ ] **T33　统一模型请求到期和结算**　前置 T00。与 T06 在 maintenance.rs 中分开修改各自的后台调用。
  - **文件**　control/src/providers/{calls,review}.rs、providers.rs、[maintenance.rs](crates/server/control/src/maintenance.rs#L483)。在 calls.rs 暴露窄范围到期函数给现有调用者。对照 assistant/{turns,tasks}.rs，不迁移其结算。扩展 tests/integration/server/{providers,workspace-generation}.mjs。
  - **改动**　仅使 workspace_generations 的生成、连接测试、同键重放、改配置前清理与后台到期使用相同界限。沿原顺序锁目标后另取数据库时间，deadline 大于判定时刻且仍为 RUNNING 才允许正常结算。相等或更晚转 FAILED / AI_GENERATION_EXPIRED，受影响行数为零时读取胜出终态。保留 CANCELLED 仅补一次已确认用量及过期未知费用预占。外部调用仍在事务外。
  - **风险**　条件更新零行后返回旧值、覆盖取消结果或重复扣费。费用未确认时过早释放预占。
  - **验收**　在隔离夹具设定截止时间，并以固定时间验证相等分支，不用超过 [20 秒请求时限](tests/integration/server/workspace-generation.mjs#L32)的等待来造例。互换清理、取消、配置变动与结算顺序，核对重放终态、输出、已用金额、预占与审计，撤权后无输出和重发。
  - **回退**　保留到期拒绝条件。暂停有歧义的自动结算，按原请求键和已确认用量核对账本，禁止重发或批量重置终态。

<a id="t39"></a>

- [ ] **T39　让原件预览与位置反查一一对应**　前置 T00。
  - **文件**　crates/server/assets/src/{import,lib}.rs，control/src/documents/citations.rs，tests/integration/server/documents.mjs。对照 apps/web/src/features/resources/RequirementLinks.tsx。
  - **改动**　仅多件有重合前缀时调用 import.rs 的格式判断，沿用旧候选序号计数器，不能用去重后的 lines.len()。预览与反查共用结果。若仍无法唯一判定，在已有预览文本标明位置歧义，保留历史反查表，只拒绝该位置的新建链。保留[历史引用按被引版本取位置](crates/server/control/src/documents/citations.rs#L150)和[资产入口按完整键建链](crates/server/assets/src/requirements.rs#L170)，不拒绝整份导入或回写旧版本。
  - **风险**　若长名排在前面，最后覆盖位置可能属于短名候选。只删错行、采用首次编号或压紧剩余行号，都可能改变已经打开的表单所指的键。
  - **验收**　第 39 条两种顺序另加第三个无关锚点，检查旧号、重复空号和新显示号。覆盖同名拒绝、混合格式、歧义、旧版引用、[完整键重放与解绑再建](tests/integration/assets/journey.rs#L174)。T53 另测超过 25,000 的位置。
  - **回退**　撤回展示调整，对有前缀冲突的组合保留建链保护，已存 case_links 继续按原键读取。

<a id="t40"></a>

- [ ] **T40　按解析器产出次序生成助手摘录**　前置 T00。与 T39 共改 import.rs，后合并者沿用前项的定位键。
  - **文件**　crates/server/assets/src/import.rs，control/src/providers/assistant/files.rs 新增模块内取材测试，tests/integration/server/assistant-files.mjs。对照 providers/assistant/turns.rs。
  - **改动**　在 Extraction 的单原件模式记录成功插入顺序，更新构造点及测试夹具。复用原键和值，不复制整份正文。保留 prepare_import 输出、解析预算、Materials::bound 与直接上传分支。
  - **风险**　同时改变持久化排序会扩大差异。字节切片必须停在合法字符边界。
  - **验收**　解析层核对 12 行和段落夹表格。材料层核对含键及换行的 UTF-8 前缀、恰好达限、跨原件分配和截断标志。最后检查模型请求的脱敏与总量限制，未勾选文件不进入请求。直接上传、历史 anchors、diff 不变。
  - **回退**　撤销顺序收集及摘录组装改动，保留 T38 校验和 T39 归属判断，无需回写版本或对话。

<a id="t41"></a>

- [ ] **T41　复用当页同一发布的两类执行历史**　前置 T00。
  - **文件**　crates/server/assets/src/requirements.rs，tests/integration/assets/journey.rs、tests/integration/runtime/full-stack.mjs。
  - **改动**　在 take(size) 后用发布 ID 记录首个输出下标。首次沿原连接、工作区、发布和历史分页读两类历史。命中时只复制该项的 automated 和 manual，不跨 push 或 await 持有数组引用。保留原连接查询的多行结果、排序和分页，逐链接重算 impact。
  - **风险**　把影响状态一并缓存会串用锚点。重复克隆整个历史集合会增加内存。
  - **验收**　固定数据比较完整响应，含同一尝试关联多件产物或缺陷。计数只取 trace 及版本读取的 SQL，单发布 100 条为 4 次，全异为 202 次，空页为 2 次。并发追加单测同一发布首读复用，单独记录耗时和内存。响应体仍逐条包含历史。
  - **回退**　删除请求内复用，恢复逐项读取，保留等价断言。若无可解释收益，记录数据后暂缓。

<a id="t45"></a>

- [ ] **T45　向 V1 数据集校验传递剩余诊断预算**　前置 T00。
  - **文件**　packages/compiler/src/{editor.mjs,validate.ts}、packages/contracts/src/dataset.ts，packages/compiler/tests/{datasets,diagnostics}.test.ts。对照 [diagnostics.ts](packages/compiler/src/diagnostics.ts#L43)，不改仅转导出的 compiler/src/dataset.ts。
  - **改动**　editor.mjs 的调用与末端裁剪共用常量 12。analyze 可选上限缺省时保持完整，显式无效值须拒绝。仅对 V1 传正的剩余条数，不向 validateDataset 传零。按第 45 条分别在重复键和列校验内提前结束，保留非托管与导入原有调用语义。
  - **风险**　全局提前返回可能跳过依赖验证或生成不完整的成功结果。按行交错检查会改变首批错误次序。
  - **验收**　分别比对原始前 12 条和 safeDiagnostics 脱敏结果。覆盖 11、12、13、15 条、前序占 11 或 12 条、多个数据集、零和 NaN 参数。只在 validateDataset 层统计达限后的行值访问，允许第一轮行键遍历及独立结构检查。合法产物不变，无效输入不出包。
  - **回退**　撤回可选预算与提前退出，恢复完整校验，保留原末端安全过滤、条数限制和错误阻止出包行为。

<a id="t48"></a>

- [ ] **T48　将脚本受理与写回交给同一业务任务**　前置 T00。提供单个业务任务完成信号给 T09，任务登记和停止通知由 T09 统一实现。
  - **文件**　control/src/skills.rs 的 workspace 执行分支与同模块 Rust 测试，核对 skills/sandbox.rs、[记录表](database/mysql/migrations/0043_analysis/up.sql#L149)及 [worker](crates/server/control/src/maintenance.rs#L504)。本项不改历史迁移或常驻轮询。
  - **改动**　身份、版本、输入校验及回执和审计插入仍在原事务。将池创建的事务、回执 ID 和自有执行参数交给业务任务，由它提交后调用一次原 sandbox::run，再按 ID 和 RUNNING 条件落 DONE 或 FAILED 并核对影响行数。请求端保留[输出前复核](crates/server/control/src/skills.rs#L443)。写回不确定时只核对该 ID，不返回成功。只记录必要标识与错误类别。
  - **风险**　[15 秒执行与 5 秒清理](crates/server/control/src/skills/sandbox.rs#L101)未覆盖任务调度、kill 等待及数据库写回。表中没有持有者、租约或截止字段，不能仅凭年龄断定执行已停止。不得存入脚本输入、代码和输出。
  - **验收**　用可控执行结果和数据库夹具分别阻塞提交、执行、写回，取消请求等待者后核对回执和执行次数。覆盖提交错误、沙箱不可用、影响零行、结算错误及撤权。CONTEXT 不参与更新，[uses](crates/server/control/src/skills.rs#L64)仍计记录数。进程停止由 T09 联测，不把未知结果记作完成。
  - **回退**　停止新脚本受理，按剩余停机预算等候已交接任务，撤回外层封装时同步处理 T09 的登记点。保留已有终态和待核对记录，无法确证的 RUNNING 只列出回执 ID 核查，不自动补写或重跑。

<a id="stage-3"></a>

### 17.4 阶段 3 · 服务职责、数据升级和停止路径

**数据库链**　T23 只改变初始化，T36 接管清单和原文件位置，T08 接管中断恢复，T10 才增加业务字段。四项分开核对，避免把结构变化与迁移器变化混在一次比对中。

<a id="t23"></a>

- [ ] **T23　让迁移命令只初始化数据库**　前置 T00。
  - **文件**　[apps/server/src/bin/veriq-admin.rs](apps/server/src/bin/veriq-admin.rs#L29)、[control/src/lib.rs](crates/server/control/src/lib.rs#L204)、新增 database.rs，修改 maintenance.rs 的迁移函数签名及调用，扩展 tests/integration/distributed/schema.sh。
  - **改动**　先匹配管理命令。抽取仅数据库入口，复用 [Limits::configured()?.api、UTC、READ COMMITTED 及超时](crates/server/control/src/lib.rs#L212)。Migrate 跳过 Unix reap、引擎、存储、站点和 OAuth 初始化，仅传池给迁移实现。保留 [GET_LOCK 后的 close_on_drop](crates/server/control/src/maintenance.rs#L166)，包括错误路径。doctor、初始化账号、证据处置仍按各自原入口工作。此时不移动旧迁移数组。
  - **风险**　遗漏时区、隔离级别或锁等待参数，或让互斥锁与 DDL 使用不同连接。
  - **验收**　无效站点地址不影响纯数据库迁移，HTTP 仍验证地址。并发迁移只有持锁者写入。doctor 仍检查版本、表数、授权视图、列指纹和存储。
  - **回退**　把调用接回原 App 初始化，保留同一迁移实现及数据库锁。已完成的版本不重复执行。

<a id="t36"></a>

- [ ] **T36　统一 MySQL 迁移与灾备测试的有序输入**　前置 T23，已独立保存当前 1–47 版输入与摘要。
  - **文件**　新增 database/mysql/versions.tsv、crates/server/control/build.rs 和 src/migrations.rs。迁出 [maintenance.rs 的版本数组与执行入口](crates/server/control/src/maintenance.rs#L6)，同步 lib.rs、[recovery.sh](tests/integration/distributed/recovery.sh#L40)及 [configuration.test.mjs](tests/contracts/control/configuration.test.mjs#L24)。
  - **改动**　按 13.3 登记组成文件，首版六个输入各登记一次。仅首版允许多行，版本 2 起各一行，与迁移目录逐项核对。构建时嵌入有序字节，灾备测试夹具独立读取、拼接、执行和登记。核对[发行包复制范围](distribution/release.mjs#L475)涵盖清单。doctor 继续消费相同版本，检查程序改为核对清单内容和独立摘要。保持全部已登记 SQL 不变。
  - **风险**　换行归一化、遗漏首版分片或只验证文件路径会使升级与空库行为不同。
  - **验收**　逐版比较原始字节、摘要、顺序和最终结构。两条链均拒绝漏项、重复、越界路径与错序。修改清单或任一输入都会触发重新构建。
  - **回退**　在尚未追加新版本时可整体恢复原读取链和测试夹具。若已追加版本，回退实现必须仍识别全部已安装版本。不得改写 schema_versions 以适配旧程序。

<a id="t08"></a>

- [ ] **T08　为未登记的分步 DDL 提供恢复判断**　前置 T36。
  - **文件**　新位置 control/src/migrations.rs，扩展 tests/integration/distributed/{schema,recovery}.sh。以 [0035](database/mysql/migrations/0035_worker_isolation/up.sql#L1)与 [0047](database/mysql/migrations/0047_assistant_notifications/up.sql#L1)为只读参照。
  - **改动**　盘点清单中的非幂等语句，先给这两版建立按语句的前置和完成条件。持锁核对列、类型、位置、约束、索引以及数据前提。完整时补登记，已知部分状态只做剩余步骤。0035 只允许两表均旧、前表已新后表仍旧、两表均新三种已知组合。0047 只认整条 ALTER 前后状态。未建模版本正常升级仍走原执行及登记路径，不为其自动补签或跳过失败。已有异常迹象、前缀不符或结构不明时停止，交人工核对。
  - **风险**　忽略重复字段错误或只比较字段名，会把部分迁移误登记成完整版本。
  - **验收**　模拟 0035 首个 ALTER 后中断、0047 完成但未登记、正常重入和同名异构。前两种恢复结果与全新安装一致，后者被拒绝。重复启动不重放已完成语句。
  - **回退**　停止自动续做，保留只读诊断、当前结构与版本记录。用经过核对的前向修复或一致备份恢复，禁止盲目重放整版。

<a id="t10"></a>

- [ ] **T10　冻结尝试结束时间并兼容历史报告**　前置 T08，并确认已有兼容读端及回退构建。按 T06、T07、T32 的合并进度在当前有效入口修改时间读取，不重复提取模块。
  - **文件**　database/mysql/versions.tsv 和新增 migrations/0048_attempt_closed_at/up.sql（编号被占用则顺延），control/src 下的 migrations.rs、[runtime.rs](crates/server/control/src/runtime.rs#L915)、maintenance.rs、reports.rs、[reports/document.rs](crates/server/control/src/reports/document.rs#L40)，apps/web/src/features/reports/{ReportPage,RunDocument}.tsx，tests/contracts/control/configuration.test.mjs 和 tests/integration/distributed/{retention.sh,retention.mjs}。
  - **改动**　先让界面支持历史未知值，准备与新结构兼容的各角色和回退构建，停止依赖旧指纹的角色后再迁移，doctor 通过后启用新版读写。追加可空 closed_at 及其恢复条件，更新列指纹。覆盖 runtime.rs 原 915、927、1052、1197 和 maintenance.rs 原 405 五处首次关闭写入。报告与文档读取同一结束时间，分别标明从激活和创建起算的耗时。[动态 DTO](packages/contracts/src/api.generated.ts#L7734)已允许 finishedAt 为空，沿用其字段。[build](crates/server/control/src/reports/document.rs#L61) 的 elapsed 单独按可空整数取值，修改 RunDocument 的类型、单项及求和。默认不回填，不改旧文档。
  - **风险**　旧角色会拒绝新版本。历史空值参与 [RunDocument 求和](apps/web/src/features/reports/RunDocument.tsx#L183)可能显示虚假的完整总耗时。
  - **验收**　五处写入均核对首次关闭与重复请求，超时只对 SETTLING 写关闭时间。仅对[有回执、已到期且可退役](crates/server/control/src/retention.rs#L20)的尝试检查清理前中后。INCOMPLETE 等不合格项应被拒绝，不能为测试伪造回执。动态报告和新生成文档的各自耗时保持不变。原有文档可读，未知值不当作零或完整合计。全新安装和升级指纹一致。
  - **回退**　保留列和已写时间，切换到识别新版本且能显示未知耗时的兼容程序。暂停错误回填，不以 updated_at 猜测历史结束时间。

**服务边界链**　T24 保持路由行为搬迁。T25 只处理授权标识，T26 只处理审计写入。两者分别验收，合并时核对 lib.rs 及生成结果。

<a id="t24"></a>

- [ ] **T24　分离身份解析、授权分派和设备管理**　前置 T00。先接收已合并的 T27 查询逻辑，T04 的重试入口只回归不改造。
  - **文件**　[control/src/auth.rs](crates/server/control/src/auth.rs#L235)、lib.rs、device_access.rs，新增 auth/authorized.rs 和 device_access/manage.rs。对照 pools.rs。扩展 tests/integration/server/{role-policy,members,isolation}.mjs。
  - **改动**　整体迁出 authorized，再将 browser、devices 和现有设备子分支汇合到同一个 handle。先按 [方法和路径](crates/server/control/src/auth.rs)（原第 628 行） 联合匹配再转发，避免 POST /devices 命中只按空路径识别的列表。保留 T27 的排序解析和 GET 配额所需的环境权限。按路由列出权限、连接池、事务提交者和外部工作。
  - **风险**　误把管理权限施加于普通读取、丢失 CI 的本人范围、重复提交或将外部请求置于事务内。
  - **验收**　会话、计划令牌、CI 分别验证合法与拒绝路径。成员并发改权、归档工作区、未知设备动作和提交失败均不产生额外业务修改或成功回执。特殊上传与流入口仍走原连接池。覆盖 [assets 提前提交、重建事务与会话更新时间](crates/server/control/src/auth.rs)（原第 580 行），以及[撤销授权仅置取消标记](crates/server/control/src/device_access.rs#L245)，不得提前释放槽位。
  - **回退**　将入口指回旧分派函数，保持同一时间只有一处处理每种请求。保留修复后的排序和重试资格逻辑。

<a id="t25"></a>

- [ ] **T25　让令牌权限键独立于遥测标签**　前置 T24。
  - **文件**　[tools/contract-generator/generate.mjs](tools/contract-generator/generate.mjs#L2696)、control/src/lib.rs，重新派生 routes.rs。对照 crates/server/identity/src/oauth.rs，扩展 [oauth.mjs](tests/integration/server/oauth.mjs#L73)与 tests/contracts/control/openapi.test.mjs。
  - **改动**　用相同路径识别结果分别生成 permission_key 与 route_label。前者保持有效旧令牌字符串，后者只提供脱敏模板。对照[动作模板](tools/contract-generator/generate.mjs#L1472)和各域 dispatch 明确有效动作，不能使用[客户端审计动作](tools/contract-generator/generate.mjs#L928)代替。保持 routes.rs 字面路由优先，非法方法或动作最终拒绝。
  - **风险**　占位符归一、动作遗漏或模板优先级变化可能扩大授权或破坏旧令牌。
  - **验收**　旧令牌在同一工作区的允许和拒绝结果逐项一致。改日志标签不改变权限。替换方法、动作和工作区不能获得额外能力。覆盖 [AI 同路径空对象与配置分派](crates/server/control/src/auth.rs)（原第 564 行）和[报告续流鉴权](crates/server/control/src/reports.rs#L529)。日志中无真实路径参数。
  - **回退**　恢复已比对的旧权限映射及其匹配代码，保留未知操作拒绝和工作区校验。出现未解释的许可差异时停止切换。

<a id="t26"></a>

- [ ] **T26　抽出事务内的审计与待投递写入**　前置 T00，冻结现有事件对照。与 T24、T04 分开合并，迁移路径后复验原事件。
  - **文件**　新增 crates/server/audit-write/{Cargo.toml,src/lib.rs}，修改 control、plans、identity 的 Cargo.toml、根 Cargo.lock 及各自的 [control 写入](crates/server/control/src/lib.rs#L534)、[plans 写入](crates/server/plans/src/lib.rs#L177)、[identity 兑换](crates/server/identity/src/redemption.rs#L253)。扩展 crates/server/plans/tests/mysql.rs 与 tests/integration/server/invitations.mjs。
  - **改动**　先接入 control、plans，再接 identity。调用者传入已有连接和事件内容。保留 control、plans 原键及 [identity 分别由数据库生成的两个 UUID](crates/server/identity/src/redemption.rs#L253)，沿用各自错误映射和提交点。delivery、intelligence 的仅审计路径不迁移。
  - **风险**　把两种审计误删成一条、重复入队或引入独立提交会破坏历史追踪及原子性。
  - **验收**　通过 [managed-case.mjs](tests/integration/runtime/managed-case.mjs#L183) 的 HTTP plans/create 核对两层事件及对应 outbox。plans/tests/mysql.rs 直调只验领域层。逐入口比对目标、操作和原请求键。模拟 outbox 写入失败时，业务和对应审计一起回滚。新增库无反向业务依赖。
  - **回退**　按消费者逐个恢复原写入函数，保持单一写入路径。所有调用者都退出后再移除新增依赖。不要重放已提交事件。

**停止和性能链**　先固定退出与重连行为，再优化空闲流。SQLite 的索引可以独立实施。性能项先记录同条件基线，只有收益和正确性均通过才扩大使用。

<a id="t09"></a>

- [ ] **T09　为 HTTP 和后台角色接入有界停止**　前置 T00。停止机制可先做，联验时接收 T01、T06、T33 的后台领取点和 T48 的单个业务任务完成信号。
  - **文件**　apps/server/src/{main,lib,shutdown}.rs，control/src/{lib,notifications,reports,jobs,maintenance,employees,otlp}.rs、providers/assistant/{turns,tasks}.rs、skills.rs、skills/sandbox.rs。对照 [standalone 信号](deploy/standalone/start.sh#L34)、crates/server/intelligence/src/lib.rs，扩展 tests/integration/distributed/{isolated-api.mjs,verify.sh}及 tests/integration/deployment/standalone.sh。
  - **改动**　Unix 覆盖 SIGTERM、SIGINT，按角色传递同一停止信号。先撤就绪并停止接单，每个新领取点检查停止，关闭 SSE，等待已登记任务。T48 的任务在移交前纳入跟踪，停止与登记互斥，已停止受理则不移交，未提交事务回滚。只等完成信号，不二次启动、扫描或代写回执。以 [stop.sh 的 60 秒](deploy/standalone/stop.sh#L16)为外层约束，整个进程共享更短的截止点，为释放资源留余量。[编译超时 90 秒、租约 120 秒](crates/server/control/src/maintenance.rs#L280)，超出预算时停止子进程，保留原代次与租约恢复条件。一次性命令不接入常驻循环。
  - **风险**　只退出监听器会留下长流或后台工作，过早终止又可能丢失未确认的回执。
  - **验收**　[standalone.sh](tests/integration/deployment/standalone.sh#L13)用 sleep 替代进程，只检查脚本。[真实角色](tests/integration/distributed/verify.sh#L33)分别在空闲、长流、写入、编译、脚本执行与回执写入、模型调用期间停止，核对无新领取、实际退出状态和总时间、无遗留子进程。重启后只按原协议恢复，不重复发送模型调用。
  - **回退**　先停止流量和新任务，再切回最后验证过的角色启动方式。保留未完成租约及恢复记录，不以强行标成功代替收尾。

<a id="t16"></a>

- [ ] **T16　降低空闲通知流的重复读取**　前置 T07、T09，已记录同账号多连接下的空闲查询基线。
  - **文件**　[control/src/notifications.rs](crates/server/control/src/notifications.rs#L343) 的 revision、stream 及必要的本地变更通知点。扩展 tests/integration/server/{notifications,stream}.mjs。
  - **改动**　分别统计会话复核、投递与聚合开销。先复用 T07 的查询和修订语义。若空闲重复聚合是主要开销，再合并同进程同账号的唤醒信号，仅合并唤醒，不共享投递事务、游标或会话。会话检查继续按现有节奏，重投递和统计才允许降频。先约定跨实例延迟上限，定时复核不超过该上限。首次连接、重连和有满批 100 条待处理时不因空闲退避延迟下一批。无收益或时限不可达就保留原轮询。
  - **风险**　跨实例写入、撤权、邀请失效和重试后的修订可能被漏掉。共享授权内容会造成会话间串用。
  - **验收**　固定数据量和连接数比较空闲 SQL 次数、锁等待与可见延迟。核对跨实例投递、计数不变但修订改变、重连、退出及撤权。只发送原修订信号。未证明收益不得记为已提速。
  - **回退**　切回原来的定期核对频率，保留 T07 的过滤和 T09 的停止处理。取消进程内合并，不删除收件箱或投递游标。

<a id="t15"></a>

- [ ] **T15　评估并按收益补齐活动任务索引**　前置 T00，确认待升级日志的版本和可读取新版的恢复程序。
  - **文件**　新增 database/sqlite/runtime/migrations/0007_active_slots/state.sql，更新 [crates/runtime/agent/src/journal.rs](crates/runtime/agent/src/journal.rs#L76) 的版本上限、加载分支、active 查询对照和[旧版本夹具](crates/runtime/agent/src/journal.rs#L308)。
  - **改动**　先在隔离副本比较带 LEFT JOIN 的原查询及候选索引，含升级耗时、读写成本及文件增长。仅有净收益时对 slot 增加与活动查询同谓词的非唯一部分索引，设置 user_version 为 7。保留 [occupied_slot 唯一约束](database/sqlite/runtime/migrations/0003_slot_release/state.sql#L6)。由新库反构旧库的测试必须去掉新索引或改用真实旧输入。录制数据库不变。
  - **风险**　遗漏已释放但仍在 SETTLING 的任务、旧测试残留索引或旧二进制拒绝新库。
  - **验收**　覆盖空库、v3、v6 升级和重复开启。按 slot 非降序比较，同槽只比集合。RUNNING 与已释放 SETTLING 均可见，两个占用任务仍互斥。递增 CLOSED 历史后比较实际打包 SQLite 的查询计划、读页数及写入成本。
  - **回退**　升级前可停止发版。升级后只能换用支持 v7 的兼容版本，必要时用后续迁移移除索引，不回写旧版本号、不删除活动日志。

<a id="stage-4"></a>

### 17.5 阶段 4 · 查询、公开入口和界面

<a id="t21"></a>

- [ ] **T21　统一 Web 构建入口，按需拆分报告页**　前置 T20。入口验收独立交付。仅报告组件搬迁需接收 T31、T32、T10 的结果。
  - **文件**　apps/web 下的 src/{desktop.ts,desktop-adapters.ts,transport/control.ts}、vite.desktop.config.ts、tsconfig.desktop.json、package.json、desktop-validators.mjs 及 14.2 的报告组件。apps/desktop/src/renderer/{src.tsx,ipc/adapters.ts,ipc/local-query.ts,features/recording/services.ts}，scripts/check_ts_boundaries.mjs，apps/desktop/tests/{renderer-feedback.vite.ts,cloud-reports.test.ts,build/standalone.test.ts}。
  - **改动**　先按 14.1 一次构建三个入口，保留旧转导出、样式和共享依赖。把源映射、声明及测试别名同步切换。在空目录验证 dist-desktop/types 下的 desktop.d.ts、desktop-adapters.d.ts 和 transport/control.d.ts。仅在 14.2 所列状态能独立拥有和测试时，再单独迁移相应组件，不因文件长一次搬五处。直接复用 T31 的上下文、T32 的 Hook 与 T10 的时间处理。
  - **风险**　同一窗口加载两份 api.ts，宿主安装次序发生变化，或组件换位后重复订阅和丢失筛选。
  - **验收**　从干净构建和增量构建分别验证，同一实例接收视图及适配器请求。纯转换入口不挂载视图。旧导出、编辑器、验证器及样式均正常。[test:renderer](apps/desktop/package.json#L39) 的 [standalone 测试](apps/desktop/tests/build/standalone.test.ts#L15)仅查验证器。另在 build:renderer 生成产物后，用禁用源码别名的消费夹具从三个公开入口导入，验证安装一次宿主、视图和适配器同走该实例。
  - **回退**　先回退组件搬迁，保留既有行为修复。入口故障则成组恢复旧 exports、构建配置、调用方和别名，避免同窗口混用新旧模块。

<a id="t43"></a>

- [ ] **T43　校正录制创建键，在自动发布前识别已发布候选**　前置 T00。Web 可独立改。桌面沿用 T21 的适配器入口和 T49 的保存确认。先交付下述创建键修正，再串联 T44 桌面创建、T28 试跑与 T14 正式计划。
  - **文件**　apps/web/src/features/resources/{ResourceEditorView.tsx,i18n.ts}，对照 adapters.ts。apps/desktop/src/renderer/features/recording/{draft-model.ts,services.ts,RecordingWorkspace.tsx}。扩展 tests/e2e/browser/journeys/case-publish.spec.ts、tests/integration/server/resources.mjs、apps/desktop/tests/{recording-draft.test.ts,renderer-feedback.fixture.tsx} 和 tests/e2e/desktop/renderer-feedback.spec.ts。
  - **改动**　① 录制新建统一生成符合大写格式的资源键，连同 UUID 派生的十六进制字母一起转换。[用例头和 caseKey](crates/server/control/src/resources.rs#L234)共用同一值，编辑已有用例时仍取[原资源键](crates/server/control/src/resources.rs#L246)。保留已有资源键和已发请求，未知结果先按原请求核实，确认未创建后才另建新请求。② Web 按第 43 条提前分支，命中即正常结束，不能把空证明交给发布。③ 桌面沿用 services 的预览与等待，仅在未被本地标记跳过时核对候选。已存在的版本需用户明确选择后才能用于下一步。每次异步返回复核作用域和取消状态。
  - **风险**　[创建指纹](crates/server/control/src/resources.rs#L146)含键和内容。同一个 clientDraftId 改写 pendingCaseCreate 重发会破坏重放。候选查询和发布之间仍可能有竞争，服务端原检查必须保留。
  - **验收**　独立核对四类新建键与旧稿、结果未知及重放。再对比第 43 条的预览、校验、发布次数，覆盖桌面标记命中和未写入。相同证明同人重放只记一次发布，换证明仍冲突。拒绝、取消和只读核对不能写发布标记或触发套件。
  - **回退**　按端撤回候选检查，保留已创建的合法键、原请求记录与服务端唯一约束。键生成异常时暂停受影响的新建，保留旧稿读取与确认，禁止把已发键批量改回小写。

<a id="t14"></a>

- [ ] **T14　统一计划页面的操作资格**　前置 T00。与 T13 合并时保留未决键及原请求语义。浏览器条件可独立交给 T28，从新录制开始的联验复用 T43 的键生成。
  - **文件**　[apps/web/src/features/runs/ExecutionPlansPage.tsx](apps/web/src/features/runs/ExecutionPlansPage.tsx#L559)、apps/web/src/app/agent-forms/InlineFormRouter.tsx。另核对 [录制创建计划](apps/desktop/src/renderer/features/recording/RecordingWorkspace.tsx#L765) 和 control/src/{console_plans,service_accounts,plan_tokens}.rs。扩展 tests/e2e/browser/{pages/execution-plans,journeys/agent-ci-form,components/management-consistency}.spec.ts 及 tests/integration/server/service-accounts.mjs。
  - **改动**　在原页面内提取一个按操作计算能力的纯函数。创建、编辑、归档同时检查 edit、execute 和工作区状态，预览、触发按执行权限及目标状态检查。按钮、弹窗、深链接和内嵌入口一致使用，保留只读详情。普通与 executionOnly 表单按第 14 条分开判断管理与签发。签发移除 MAINTENANCE，保留历史筛选。Web 与录制端正式计划只提交单项 chromium，对已有不兼容草稿明确提示，不静默替换。暂不搬编辑器。
  - **风险**　误挡合法的只执行身份，或只限制按钮而允许其他入口打开不可提交的表单。
  - **验收**　覆盖 edit 与 execute 四种组合、工作区归档、计划归档、直达链接和已打开时撤权。分别核对管理、执行令牌、注册、历史 MAINTENANCE 筛选、浏览器组合。服务端直接提交被拒后，计划版本、业务状态和成功回执不变。
  - **回退**　保留服务端授权，关闭有分歧的编辑入口，保持合法只读和执行路径可用。不得为兼容界面降低提交权限。

<a id="t28"></a>

- [ ] **T28　按通道收窄桌面操作并分离试跑**　前置 T27、T14 的录制输入校验，T21 的公开入口切换。与 T25 交换路由清单，不等待遥测代码搬迁。试跑可用已保存的草稿验证。新建联验使用 T43 的键，不在服务层二次转换。
  - **文件**　apps/desktop 下新增 src-tauri/operations.json，修改 scripts/generate-operations.mjs、src-tauri/src/operations.rs、src/shared/bridge.ts、src/renderer/ipc/{operation,tauri,adapters,stream}.ts、src/renderer/features/recording/{services.ts,RecordingWorkspace.tsx}，核对 src-tauri/src/artifact/download.rs，更新 12.4 的三个生成物。扩展 tests/agent-stream.test.ts 与宿主操作测试。
  - **改动**　冻结原有效集合，区分云请求、下载、流和本地处理器。先让宿主支持受限的 createDraftTrial 与旧别名，迁移 [UUID 校验](apps/desktop/src-tauri/src/operations.rs#L474)、正文覆盖与调用者。用专用试跑输入替代 RunCreate。[试跑前](apps/desktop/src/renderer/features/recording/RecordingWorkspace.tsx#L667)复用 T14 的浏览器约束，按[服务端](crates/server/assets/src/execution/trial.rs#L24)检查单项 chromium 和可选的 1–100 个唯一行键。让通道类型、路径转换和生成目录来自已批准映射。只预留扩展机制，T17 新增查询时才登记具体操作。
  - **风险**　直接照搬全量平台目录会扩大权限。改名可能跳过幂等键检查或误达正式发布接口。
  - **验收**　按旧名称归一后，新旧权限差集为空。未批准操作、错误通道、错误工作区、非法 UUID、重复标量均被拒绝。保留全部声明的数组值及表单来源检查。两种试跑名称只达 draft-trials。不支持的浏览器和超限行不能进入试跑，旧草稿不被改写。
  - **回退**　只反撤本项映射与适配改动，用保留 T53、T54 等已合入约束的输入重新生成，成组切换兼容的宿主、生成目录和渲染产物。旧试跑名仍必须限定路由及正文。未知命令一律拒绝。

<a id="t17"></a>

- [ ] **T17　替换全量选择查询并一次拆分计划页**　前置 T13、T14、T24、T27 的已迁移入口。服务查询可先做，桌面接入前需 T28。
  - **文件**　control/src/{device_access,console_plans,plan_tokens}.rs，T24 后的 auth/authorized.rs，tools/contract-generator/generate.mjs、packages/contracts/openapi/platform.yaml、apps/desktop/src-tauri/operations.json，apps/web/src/features/runtimes/adapters.ts、features/runs/ExecutionPlansPage.tsx 和 14.3 的 plan-queries.ts、PlanChoices.tsx、PlanEditor.tsx、ServiceAccounts.tsx、TokenIssueDialog.tsx。扩展 tests/e2e/browser/journeys/{execution-plans,agent-ci-form}.spec.ts 和 tests/integration/server/role-policy.mjs。
  - **改动**　设备增加按用途查询。计划复用 readPlanPage 与 [现有分页](crates/server/control/src/console_plans.rs#L84)，签发候选须未归档、已启用并满足 plan_tokens.rs 的资格，已有令牌名称另按可见范围分批回填。再登记必要的客户端查询和宿主许可。切换设备、[令牌名称](apps/web/src/features/runs/ExecutionPlansPage.tsx)（原第 1410 行）与[令牌候选](apps/web/src/features/runs/ExecutionPlansPage.tsx)（原第 1488 行）三处读取，按 14.3 移动组件。移除[选中项与当前候选取交集](apps/web/src/features/runs/ExecutionPlansPage.tsx)（原第 1501 行），提交完整选择。全选仅作用于本页且受总上限约束，排序交给服务端。复用 T13、T14，确认无引用后移除遍历。
  - **风险**　分页后过滤造成错误总数。已失权的已选项泄露名称。签发明文混入共享查询或重试缓存。
  - **验收**　多页数据下，打开时只请求当前页和必要回填，跳页不遍历中间页。跨页选择保留完整 ID，失权项可移除且不泄露详情。提交时资格已变化则拒绝。保留 [Web 的设备 20、单令牌计划 50](apps/web/src/features/runs/ExecutionPlansPage.tsx#L72)。[控制服务](crates/server/control/src/plan_tokens.rs#L29)支持至多 100 个计划，历史读取不截断。覆盖多令牌合计超过 50、已停用计划和内嵌表单。
  - **回退**　先撤新界面调用，再收回仅供其使用的新增许可。保留可兼容的服务端查询。无法可靠核验资格时暂停新增选择，已保存配置仍可查看。

<a id="t34"></a>

- [ ] **T34　区分三个页面的周期含义，修正模型用量说明**　前置 T00，固定同一观察时刻和可比样本。
  - **文件**　apps/web/src/features/ai/{UsageChart.tsx,i18n.ts}、[management-consistency.spec.ts](tests/e2e/browser/components/management-consistency.spec.ts#L2093)。只读对照 AiPage.tsx、components/collection-periods.ts、features/audit/{OperationAudit.tsx,audit-period.ts}、features/quality/dashboard/QualityDashboardPage.tsx 和 control/src/{dashboard,audit_read,providers/history}.rs。
  - **改动**　只给模型用量视图的周期选项或邻近说明提供本地化文案“含当前小时的 24 个小时段”，注明 UTC 整点及附加筛选影响。沿用第 34 条其余页面已有范围，暂不加共享时间模块或修改两个 OpenAPI。
  - **风险**　全局替换 24H 文案会误导其他页面。浏览器自行推断某次服务端的当前时刻可能跨整点。没有精确观察时间时只说明口径。
  - **验收**　按第 34 条核对边界，覆盖整点、跨月和夏令时。模型[列表与趋势分次读取](apps/web/src/features/ai/AiPage.tsx#L233)，只在固定数据、相同观察点和筛选条件下对比所有匹配记录的同一指标合计，不拿当前页计数或并发写入时两份结果作等值断言。
  - **回退**　只撤模型页文案变更，保留既有统计与日期筛选。没有数据库或契约回退步骤。

<a id="t35"></a>

- [ ] **T35　收敛按钮基础行为与业务样式**　前置 T00。T21 若已切换公开入口，按新产物验证桌面样式。
  - **文件**　packages/ui/src/{index.tsx,Button.tsx}、apps/web/src 下的 features/agent/attachments/Attachments.tsx、 components/{Button.tsx,button.css}、styles/web-theme.css、features/resources/datasets/{DatasetFields,DatasetImportRows}.tsx 与 features/agent/conversation/Conversation.tsx。
  - **改动**　共享层导出无样式 ButtonBase 和现有默认 Button。Web 薄封装保留 ghost、尺寸和图标可访问名。先对附件移除按钮显式标记 data-vq-icon-only，文字下载保持普通按钮。按容器逐条迁移，保留尚有调用者的组合主题规则。若删除 workspace-picker 规则，须先核对 SearchCombobox、WorkspaceCombobox、BackgroundTasks 与 AriaRoleCombobox 的同类按钮。无需重写 Tooltip。
  - **风险**　叠加默认样式、丢失 ref 或默认 type 会导致意外提交、焦点丢失和桌面样式回归。
  - **验收**　扩展 tests/e2e/browser/components/{resource-operation-feedback,dataset-excel}.spec.ts 与 tests/e2e/desktop/renderer-feedback.spec.ts，检查两种主题下的提交、禁用、提示和焦点。普通文字按钮移入业务容器不被套用图标样式。
  - **回退**　只恢复出错调用点的旧包装及对应选择器，保留其他已迁移页面和单一公共导出，避免重新加载两套全局默认样式。

<a id="t37"></a>

- [ ] **T37　将助手采样从页面分页接口分离**　前置 T00。T07 的运行汇总与 T33 的结算不阻塞采样提取，合并后复验上下文摘要。
  - **文件**　[control/src/reports/timeline.rs](crates/server/control/src/reports/timeline.rs#L11)、新增 reports/timeline/query.rs、reports.rs、providers/context.rs、providers/assistant/tasks/diagnostics.rs，核对 providers/assistant/{turns,tasks}.rs。通过 [assistant.mjs](tests/integration/server/assistant.mjs#L97)扩展 assistant-tasks.mjs。
  - **改动**　提取有类型的事件、证据筛选和结果投影，保留页面 URL 校验和分页封装。助手每次尝试取至多 31 条，保留前 30 条和 hasMore。[诊断](crates/server/control/src/providers/assistant/tasks/diagnostics.rs#L37)仍先按 ID 倒序取最多两个 AVAILABLE Trace，再核对大小和策略，不补选更早的文件。继续再次鉴权。暂不批量化。
  - **风险**　截断位置变化、跨尝试混排、脱敏字段丢失，以及把对象数下降误认为数据库扫描量下降。
  - **验收**　按第 37 条在查询层比较 0、30、31、100、超过 100 条。一次 report() 采样至多 10×31 个事件，实际进入上下文至多 300 条。核对 [预览](crates/server/control/src/providers/context.rs#L222)和[结算](crates/server/control/src/providers/calls.rs#L237)的 JSON、空值和 contextHash，保留 65536 字节限制。[助手任务场景](tests/integration/server/assistant.mjs#L96)需 VERIQ_TEST_ASSISTANT_RUN 才加载，缺夹具不能记为已覆盖。
  - **回退**　先撤回批量化，保留按尝试的有限读取。若投影不一致，恢复旧查询适配并关闭不确定的诊断扩展，保留再次授权与脱敏。

<a id="t44"></a>

- [ ] **T44　对齐 V2 数据集写入的字段名限制**　前置 T00。Web 与列生成单测独立。桌面新建联验接收 T43 的创建键，T35 只接提示。
  - **文件**　packages/contracts/src/index.ts 增加写入辅助函数。apps/web/src/features/resources/{ResourceEditorView.tsx,datasets/DatasetFields.tsx,datasets/DatasetImportRows.tsx,datasets/dataset-import.ts}、apps/web/src/i18n/locales/common.ts，apps/desktop/src/renderer/features/recording/{annotation-data.ts,AnnotationDataPanel.tsx}。扩展 apps/web/tests/unit/resources/dataset-import.test.ts、tests/e2e/browser/components/dataset-excel.spec.ts、apps/desktop/tests/annotation-data.test.ts。
  - **改动**　在现有校验入口旁组合 Key 和 100 字符判断。接入新增、改名、JSON 重置前及[保存前](apps/web/src/features/resources/ResourceEditorView.tsx#L862)。对 Excel、扁平与包装 JSON 的超长目标列显式报错，避免当成未推导字段跳过。合法结果改名后重检。桌面仅对自动生成的超限目标沿用 column_N 并避重，预览与实际表使用相同结果。保留敏感字段拦截。
  - **风险**　[读写共用定义](packages/contracts/schemas/platform-v1.schema.json#L3929)会影响历史读取。不能全局收紧 Key 或用输入截断代替校验。改名失败不能部分改写行值。
  - **验收**　第 44 条边界覆盖图形、JSON、两种 JSON 导入、Excel、临时表和直接提交。桌面两列同为 100 个字母，加后缀后仍合法、唯一且与预览一致。超限和敏感字段被服务端拒绝时修订不变，旧快照和 160 字符行键仍可读。
  - **回退**　按端撤回写前提示和列生成调整。保留服务端校验、已确认的原列映射和历史文档。无 schema 或数据回填要撤销。

<a id="t46"></a>

- [ ] **T46　分开 Skill 版本操作、整项管理和工作区授权**　前置 T00。
  - **文件**　control/src/skills.rs，apps/web/src/features/agent/SkillLibrary.tsx，tests/e2e/browser/journeys/skill-workspace.spec.ts。对照[列表生成输入](tools/contract-generator/generate.mjs#L1961)和[工作区](contracts/openapi/v1/openapi.yaml#L15324)、[个人库](contracts/openapi/v1/openapi.yaml#L15585)成功响应，目前都未声明逐行结构。
  - **改动**　只给个人库查询增加同 skill_id 且 revision 更高的存在性检查，使用[现有唯一键](database/mysql/migrations/0043_analysis/up.sql#L129)。仅管理查询投影授权行是否存在。按模式输出可选布尔值，同步 Web 局部类型。先部署提供字段的服务，再切按钮。缺字段时提示刷新，只限制依赖该信息的写按钮。无需修改生成文件、授权表或审批状态机。
  - **风险**　按当前页推断最新会误判。对共享列表返回全局最新标记会暴露其他私有版本的存在。不得自动把旧请求换成最新修订。
  - **验收**　用两个账号覆盖旧名称搜索、跨页、未共享、已有授权行、整项停用和工作区停用。整项停用后不能从管理页操作版本，个人库最新行仍能恢复整项。核对 /account/skills 的整项写入与 /skills/{id}/access 的版本操作。同一页面读后新增修订，旧写仍拒绝。无权限和缺授权行的管理更新不改变业务行或成功审计。核对无逐行 SQL 往返。
  - **回退**　先退界面按钮逻辑，再停发可选字段，保留原事务条件和版本记录。旧客户端遇到冲突仍需刷新。

<a id="t47"></a>

- [ ] **T47　提供失效默认版本的移除和对话恢复入口**　前置 T00。与 T46 可独立交付，同批时共用测试夹具。
  - **文件**　apps/web/src/features/agent/AgentPreferences.tsx、conversation/Conversation.tsx。核对 SkillLibrary.tsx、conversation/retry.ts 和 control/src/skills.rs。扩展 apps/web/tests/unit/agent/agent-retry.ts、tests/e2e/browser/journeys/{skill-workspace,conversational-agent}.spec.ts、tests/integration/server/assistant.mjs。
  - **改动**　在设置页单列已选 ID，仅使用有权看到的名称，移除只改草稿并沿用 revision 保存。SkillPicker 的 change 接受 undefined，显式不用传 []。保留[可编辑及执行条件](apps/web/src/features/agent/conversation/Conversation.tsx#L1326)与[确认请求省略版本](apps/web/src/features/agent/conversation/Conversation.tsx#L570)。[摘要](apps/web/src/features/agent/conversation/retry.ts#L112)和[组包](apps/web/src/features/agent/conversation/retry.ts#L137)已区分 [] 与缺省，不另写重试机制。
  - **风险**　[取材](crates/server/control/src/providers/assistant/turns.rs#L384)先于[原回执查询](crates/server/control/src/providers/assistant/turns.rs#L435)。上次结果未知时改为空数组会形成新请求，必须先核对会话历史，不能自动切换并重发。
  - **验收**　从[已有设置夹具](tests/e2e/browser/journeys/skill-workspace.spec.ts#L54)和[重试夹具](apps/web/tests/unit/agent/agent-retry.ts#L123)分别覆盖删除、仅取消共享、跨页、保存冲突及空目录。普通流式消息测试缺省、[]、指定版本和同意图重试。确认提案不带该字段。新请求因无权取材被拒时没有新增回合、费用预占或模型请求。
  - **回退**　撤掉新增选择控件，保留已显式保存的用户设置及会话快照。不得为恢复对话重新授权已删版本。

<a id="t51"></a>

- [ ] **T51　在离线历史中标明阶段是否允许普通取消**　前置 T00。独立于 T29 的命令回执与 T31 的证据读取。
  - **文件**　crates/runtime/agent/src/{journal,reports}.rs、offline/desktop.rs，apps/desktop/src/shared/bridge.ts、src/renderer/features/reports/LocalHistory.tsx。扩展 tests/integration/runtime/agent.test.mjs、apps/desktop/tests/renderer-feedback.fixture.tsx、tests/e2e/desktop/renderer-feedback.spec.ts。
  - **改动**　Agent 抽取普通取消所需的阶段及释放判断。[共用查询](crates/runtime/agent/src/reports.rs#L48)多取 phase、released，仅 [history 输出](crates/runtime/agent/src/reports.rs#L80)附布尔值，不暴露原始阶段或改 RunPage。先发生产者再切界面，RUNNING 且字段非 false 才显示，缺字段向旧版兼容，仍由 Agent 裁决。
  - **风险**　资格仅为必要条件，读取后仍可变化。[普通取消](apps/desktop/src/renderer/app/App.tsx#L748)按 runId 指向包，启动取消按 attempt ID 指向准备阶段，不能合并。旧端缺字段时一律隐藏会丢失现有取消入口。
  - **验收**　用 Rust 固定行覆盖第 51 条阶段矩阵和释放标记，再对照[历史](tests/integration/runtime/agent.test.mjs#L98)与[取消](tests/integration/runtime/agent.test.mjs#L922)入口。验证旧端、缺句柄、迟到轮询、双击以及状态变化后的拒绝，最多一次有效转换。不要依赖恰好在两秒轮询间隔内观察到中间态。
  - **回退**　先退按钮判断，再停发可选字段，保留 Agent 的目标、句柄和阶段检查。无需更改本地库。

<a id="t53"></a>

- [ ] **T53　对齐原始行号在预览和建链时的可表示范围**　前置 T00。沿用 T39 的多附件回归样例，单文件分支可单独改。
  - **文件**　packages/contracts/schemas/platform-v1.schema.json、apps/web/src/features/resources/RequirementLinks.tsx、apps/desktop/src/shared/validation.generated.json。对照 tools/contract-generator/generate.mjs、control/src/documents/citations.rs。扩展 apps/desktop/src-tauri/src/operations.rs 的测试、tests/integration/server/documents.mjs、tests/e2e/browser/pages/requirements.spec.ts 和 tests/e2e/browser/journeys/rust-requirements.mjs。
  - **改动**　先放宽[已关联位置读取](packages/contracts/schemas/platform-v1.schema.json#L10079)与写入共用的行号约束。按 12.4 用 apps/desktop/scripts/generate-operations.mjs 更新校验产物、核对操作清单。改 Web 表单正整数检查。保留 sheet 和 cell。宿主不新增许可，服务端仍查实际位置。
  - **风险**　用数组长度作上限或把行号压紧会改变已有定位语义。更新输入前须确认旧读取者能显示历史大行号。
  - **验收**　用第 53 条稀疏行覆盖真实 Web 表单、宿主请求校验和服务端直接调用。25,001 为正文时能建链，同值为空白行时由服务端拒绝。另测重复提交、错版本和越权，核对链接数、成功审计与原键。不假设桌面存在同一表单。
  - **回退**　先撤新增输入范围，保留大行号的兼容读取和旧关联。若必须撤回生成变更，按当前合并输入单独重生成并保留 T28、T54 的改动，不重新编号或删除链接。

<a id="t54"></a>

- [ ] **T54　修正附件请求对象、需求导入约束与文件名读写范围**　前置 T00。按 12.4 合并 T28、T53 的生成输入，T44 不改 schema。
  - **文件**　tools/contract-generator/generate.mjs、packages/contracts/{schemas/platform-v1.schema.json,src/attachment-limits.ts,src/index.ts}，apps/web/src/features/{resources/RequirementsPage.tsx,quality/defects/TestDefectsPage.tsx,quality/defects/messages.ts,agent/attachments/Attachments.tsx} 与 apps/web/src/i18n/locales/common.ts。扩展 tests/contracts/control/openapi.test.mjs、tests/integration/server/{documents,defects,assistant-files}.mjs、apps/desktop/src-tauri/src/operations.rs 的请求校验用例。
  - **改动**　① 在两处生成输入按第 54 条修正，需求 file 或 1–10 个 files 二选一，保留控制服务的 text/plain。缺陷附件可省或为空，保留 manualExecutionId 与 caseExecutionId 二选一。② 先将[需求名称](packages/contracts/schemas/platform-v1.schema.json#L10218)、[原件列表](packages/contracts/schemas/platform-v1.schema.json#L10242)、[缺陷](packages/contracts/schemas/platform-v1.schema.json#L8425)和助手 attachmentDetails 兼容至 255。③ 核实读端与本地保存可用后，按用途将现有写入字段、Web 字符计数与提示同步至 255。受限端先保留 180 并明确提示。按 12.4 重生成，复用[现有桌面生成器](apps/desktop/scripts/generate-operations.mjs#L114)，不手改产物。
  - **风险**　255 是服务端字符上限，不能代替本地路径字节边界。禁止截名或放宽类型与用途。保留[旧版助手 DTO](packages/contracts/schemas/platform-v1.schema.json#L10302)的独立限制。[HTTP 入口](crates/server/control/src/lib.rs#L442)、[缺陷入口](crates/server/control/src/defects.rs#L8)及[桌面](apps/desktop/src-tauri/src/operations.rs#L373)各有总量限制，不能把文件数乘单件上限当作内联成功条件。
  - **验收**　在[缺陷数量断言](tests/contracts/control/openapi.test.mjs#L44)和[需求外层断言](tests/contracts/control/openapi.test.mjs#L383)补内层必填、互斥与未知字段样例。Web、已许可的宿主操作和直接提交分别覆盖第 54 条，另测原名往返、跨用户和跨工作区、总量边界及旧详情。声明校验不代替服务端校验。
  - **回退**　先退受影响端的写入上限和提示，保留长名称读取与已有两种合法上传。生成异常只反撤本项输入并在合并版本上重新生成，保留 T28、T53 的差异以及已上传文件、分块和历史回执。

<a id="stage-5"></a>

### 17.6 阶段 5 · 运行包和跨进程兼容

T18 和 T22 是同一候选版本的两个工作单元。先完成依赖与加载契约，再切换发布位置，禁止在两者之间发布半套装配。T11 可并行开发读取兼容，写入切换放到最后。

<a id="t30"></a>

- [ ] **T30　集中引擎描述并保留独立许可**　前置 T00。与 T25 协调生成器、与 T29 合并锁文件，二者不阻塞版本对照。
  - **文件**　新增 contracts/runtime/engines.json，更新 tools/contract-generator/generate.mjs、crates/contracts/worker/src/lib.rs，派生 engine.rs 和 packages/runner-worker/src/engine.generated.ts。调用者包括 control/src/{lib,service_accounts}.rs、crates/runtime/agent/src/{lib,inventory}.rs、apps/supervisor/src/supervisor.rs、apps/desktop/src-tauri/src/enrollment.rs、packages/runner-worker/src/{main,execution}.ts 及 distribution/{release,platform,platform.test,lifecycle}.mjs。对照 apps/cli/src/enroll.rs、apps/desktop/src-tauri/src/update.rs，同步 Agent、Tauri 清单和两份 Cargo.lock。
  - **改动**　登记版本、平台别名、浏览器路径和修订。迁移正反映射、[服务账号兼容判断](crates/server/control/src/service_accounts.rs#L271)、[库存内嵌浏览器检查](crates/runtime/agent/src/inventory.rs#L215)及[发布路径校验](distribution/release.mjs#L159)。保留 [CLI 登记版本](apps/cli/src/enroll.rs#L70)和服务端对两种输入的兼容。核对 [platform.mjs](distribution/platform.mjs#L6) 与更新包名。宿主和服务端各自决定是否允许。[旧安装树复验](distribution/lifecycle.mjs#L158)按已知历史修订校验 macOS 链接，保留 browserLink 限制。
  - **风险**　把支持的平台误当成获准平台、改变历史发布身份，或让安装后的验证器依赖源码目录。
  - **验收**　对四个平台逐项比对注册、调度、库存、握手与发布映射。加入同主版本不同补丁、修订、缺文件及未知平台样本。核对 tests/integration/runtime/browser-crash.mjs 的实际目录。独立发行包验收由 T22 执行一次。
  - **回退**　恢复上一套匹配的版本表、生成物及依赖，保留历史 ID。未经核实的新引擎停止分配任务，已有运行不重绑。

<a id="t18"></a>

- [ ] **T18　消除 Worker 与 SDK 对相邻目录的依赖**　前置 T02。与 T30 并行，先完成源码侧核对，再交给 T22。
  - **文件**　packages/runner-sdk 下的 package.json、src/{managed.mjs,managed.d.mts,evidence.ts,redaction.mjs,redaction.d.mts}、tests/distribution.ts，packages/runner-worker 下的 package.json 和 src/{execution,capture}.ts，packages/compiler/{package.json,src/control.mjs}、pnpm-lock.yaml。
  - **改动**　按 15.3 声明 SDK 依赖和两个子路径，托管分支才动态导入 managed。将 T02 已验证的纯逻辑提取一次，SDK 与 Worker 复用。编译器虚拟输入回到本包解析范围，显式声明 Playwright 类型来源。用直接指向 ./src/*.mjs 的字符串导出及相邻 .d.mts，使[现有边界检查](scripts/check_ts_boundaries.mjs#L99)能解析。补齐手工构建的测试包对 .mjs 和声明的复制。
  - **风险**　普通路径提前注册全局加载钩子、测试包漏文件、开发机能解析但隔离 Worker 不能解析。
  - **验收**　两个调用方的类型和导出一致，源码中不再通过相邻目录加载 SDK。普通路径不触发托管钩子，托管路径执行原校验，编译诊断位置不变。复用 T02 的合成样例验证迁移等价。T22 通过后方可发布。
  - **回退**　与 T22 成组恢复包声明、已验证布局、编译器入口和锁文件。即使退回旧布局，仍保留 T02 的原位安全修复。

<a id="t22"></a>

- [ ] **T22　固定发行文件范围和 SDK 唯一位置**　前置 T18 的源码侧验收与 T30 的版本对照。
  - **文件**　[distribution/products.json](distribution/products.json#L15)、[release.mjs](distribution/release.mjs#L242)、[archive.test.mjs](distribution/archive.test.mjs#L49)、lifecycle.test.mjs。对照 [隔离入口](deploy/linux/isolation/guest.mjs#L72)及 apps/supervisor/src/supervisor.rs。自有包的交付清单由本任务统一维护。
  - **改动**　在 distribution/products.json 为 compiler、runner-worker、runner-sdk、contracts 逐包登记确切相对路径，覆盖 package.json、运行模块、编译所需类型及 [contracts 的动态 schema](packages/contracts/src/validators.ts#L4)。不放行整个 src 目录。保持第三方资源、依赖版本冲突检查、许可证和软件物料清单。三个产品移除 SDK 顶层重复登记，按依赖只铺设一份。把旧路径探测改为从真正 Worker 位置解析。保留编译、编辑器、校验器、浏览器、许可证与签名检查。
  - **风险**　递归去重受访问顺序影响，收窄文件范围可能漏掉动态入口。安装管理工具缺少引擎清单时也会失效。
  - **验收**　在隔离暂存区比较 server、runtime、desktop 三种产品。按[实际产品平台](distribution/platform.mjs)（原第 85 行）验收，server 只验 Linux x64，[有界面 Chromium](distribution/release.mjs#L530)只要求 desktop。交换遍历顺序和增加无关测试文件后比较自有运行文件路径和摘要，不能要求整包哈希相等。SDK 仅一个位置，普通与托管分支均可用，CLI 仍无需浏览器。保留篡改拒绝和升级恢复验证。
  - **回退**　拒绝不完整候选版本，恢复与当前数据格式兼容的整套已验证产品。不得通过额外复制第二份 SDK、跳过验签或放宽加载目录来恢复。

<a id="t11"></a>

- [ ] **T11　跨编译、执行和报告传递稳定的步骤引用**　前置 T00 即可先修展示。引用接入与 T37 合并到同一查询入口，启用写入须 T22 验收且全链读取兼容。
  - **文件**　control/src/{runtime.rs,reports/timeline.rs,reports/timeline/query.rs}、apps/web/src/features/reports/DiagnosticAttemptEvents.tsx。协议阶段涉及 packages/runner-sdk/src/{execute-step.ts,managed.mjs}、packages/runner-worker/src/protocol.ts、crates/contracts/worker/src/lib.rs、apps/supervisor/src/{protocol,supervisor}.rs、crates/runtime/agent/src/{reports,executor,transport}.rs。只读对照 15.2 的编译与快照入口。
  - **改动**　按 15.2 分两次交付。第一步让无法确定历史位置的记录仅显示序号。第二步复用[已有编译树与断言位置](packages/contracts/src/compiled.ts#L18)，按冻结计划派生引用并扩展读端。不改历史脚本，不传原始路径或自由文本。部署兼容读取后再切 SDK 和 Worker 写入。
  - **风险**　旧读端拒绝未知字段，扩展后请求超限，执行序号与计划引用混淆，或泄露断言原值。仅引擎版本相同不能证明控制服务、Supervisor 和 Agent 均已升级。
  - **验收**　扩展 Rust 协议、Supervisor 和 tests/integration/runtime/managed-case.mjs。覆盖准备失败、嵌套步骤、前后断言、条件清理、历史记录、截断与未知引用。云端和本机核对事件顺序、状态及业务判定，[本机无元数据](tests/integration/runtime/agent.test.mjs#L132)仍显示序号。验证去掉可选定位不改变通过和重试结论，保留[整体请求 262144 字节上限](crates/server/control/src/runtime.rs#L820)。在 T22 的发行验证入口中补新格式场景，不另建发行链。
  - **回退**　先关闭新格式写入，保留新旧格式兼容读取。旧消息或无法解析的事件只显示可靠序号，已持久化的事件和映射不修改。

<a id="coverage"></a>

### 17.7 共用文件交接与覆盖核对

下表是交接说明，只引用已列任务，不增加另一组待办。

| 容易重复改造的位置 | 首次改动 | 后续交接和禁止重复的工作 |
| --- | --- | --- |
| 测试发现和入口图 | T19 移动 control 测试，T20 负责枚举策略 | T13、T27 按合并进度只扩展同一份转换用例，T19 接手时连同新增断言一起移动。T21 只补多入口映射。保留 tests/integration/server/providers.mjs 和 assistant.mjs 对辅助场景的加载，避免重复登记 |
| jobs.rs 和 reports/document.rs | T04 建立唯一重试锁顺序，T05 在锁内加归档复核 | T06 复用已验证的归档条件，拆分轮询并补租期复核。T01 负责元数据，T06 负责物理目录。T10 只改文档的时间读取 |
| maintenance.rs | T01、T06、T33 分别负责过期清理、归档、模型到期的调用点。T48 不改轮询 | T23 只调整数据库初始化，T36 独占迁移清单搬迁。T08 在新文件加恢复，T10 才增加字段及更新指纹。T09 在各领取点接入停止信号并负责有界收尾 |
| 通知、运行查询和时间线 | T07 统一结果与可见性，T37 提取有类型的时间线读取 | T16 只调整唤醒策略。T11 在迁移后的查询层加入步骤引用。T34 核对看板既有区间，不改运行状态或统计 SQL |
| ReportPage.tsx 和桌面报告 | T31 改参数和适配器，T32 提订阅 Hook，T10 处理时间空值 | T21 独立切换构建入口，确有必要时才按 14.2 搬迁相应组件。不得重建历史映射或二次安装宿主传输 |
| ExecutionPlansPage.tsx 和设备查询 | T13 管未决键，T14 管能力，T27 管排序，T24 管分派 | T17 合并使用已有能力并完成一次组件拆分。先移除全量调用者，再清理已无引用的辅助函数。T28 提供操作映射机制，T17 只登记实际所需的新查询，审批缺失时保留当前宿主拒绝行为 |
| 生成器、清单和锁文件 | T27 对齐设备排序查询和控制服务声明，T25 改权限映射，T28 改宿主映射，T30 改引擎输入 | T17 只登记必要查询。T34 仅改模型页说明，不改生成器。按各自输入合并后重新生成，比较变更集是否只含预期差异。共享锁文件按最终依赖解析，不能用一方的整份产物覆盖另一方 |
| Worker、SDK 与发布包 | T02 先阻止敏感内容交付，T30 给出版本映射，T18 抽取函数并声明依赖 | T22 负责唯一的装配路径和产品级验收。T11 复用该入口验证新旧格式。T18 的源码验收允许 T22 开始，整套通过后两者才允许交付 |
| 需求文档与助手附件 | T38 统一字节读取及校验，T39 负责键归属 | T40 沿用现有原件校验接口和 T39 保留的键，只改提取顺序。T41 在 requirements.rs 只改 trace。T37 的时间线查询与原件摘录独立，T42 只接管缺陷首次建详情 |
| 平台 schema 与控制服务生成输入 | T53 负责 RequirementLocation，T54 负责需求导入、上传对象与名称。T44 在现有 TS 入口组合写入判断 | T39 保留旧有效编号，T53 不重新解析来源。T54 不改 T38 的原件读取。与 T28 按 12.4 合并输入，只生成一次最终版本。回退时仅反撤本项输入再生成，保持其他变更与宿主许可 |
| 资源编辑与数据集 | T43 管录制创建键与候选核对，T44 管 V2 字段名，T45 管托管 V1 诊断预算 | T43 不重做 T13 的请求键。ResourceEditorView 按发布与写入检查分别合并。T35 只接收 T44 的提示。T11 和 T45 如同时触及 validate.ts，分别核对步骤定位与诊断前缀，保留双方样例 |
| Skill 与会话 | T48 管执行和结算，T46 管列表行资格，T47 管已选 ID | T09 在接收 T48 任务时登记并有界等待，避免二次启动。T46 与 T47 复用工作区夹具，前者仅改版本行，后者操作独立已选区及对话选择 |
| 桌面录制与本机历史 | T49 管正常结束，T50 管临时表缺失，T51 管取消资格，T52 管导出错误 | T49、T50、T51 共用桌面交互夹具，分别验证关闭、选择代次与历史提示。T51 沿用现有普通取消命令，不依赖 T29 回执或 T31。T52 与 T15 共用 journal 夹具，索引由 T15 单独评估 |
| 录制新建、试跑和正式计划 | T21 迁移适配器入口，T43 修一次新建键，T49 负责草稿保存确认 | T14 的浏览器条件可先交给 T28。T28 只改试跑输入和映射。T44 只改自动列键。最后用 T43 的新键串联新建、发布、试跑与正式计划，T14、T28 无需反过来等整项 T43 才能开发 |

**覆盖核对**　[T00](#t00) 仅负责基线，不占问题编号。下面按问题顺序反查每个主责任务所属阶段。各列中的数字就是同号任务，按 T 加两位数字检索即可定位。

| 问题范围 | 阶段 0 | 阶段 1 | 阶段 2 | 阶段 3 | 阶段 4 | 阶段 5 |
| --- | --- | --- | --- | --- | --- | --- |
| 01–10 | — | 01、02、03 | 04、05、06、07 | 08、09、10 | — | — |
| 11–20 | 19、20 | 12、13 | — | 15、16 | 14、17 | 11、18 |
| 21–30 | — | 27、29 | — | 23、24、25、26 | 21、28 | 22、30 |
| 31–37 | — | 31 | 32、33 | 36 | 34、35、37 | — |
| 38–42 | — | 38、42 | 39、40、41 | — | — | — |
| 43–48 | — | — | 45、48 | — | 43、44、46、47 | — |
| 49–54 | — | 49、50、52 | — | — | 51、53、54 | — |
| **问题数** | **2** | **13** | **11** | **10** | **14** | **4** |

**收尾判定**　六个阶段合计覆盖 54 条问题，含原 37 条和新增 17 条。以每个任务下记录的证据判断完成情况。性能方案若因无收益而暂缓，单独记录测量和暂缓理由。缺少平台验证或兼容演练的项保持未完成。只有在原入口的静态引用、动态加载、生成输入、测试别名和发行清单均已迁移后，才移除过渡实现。

<a id="review"></a>

### 17.8 逐条复核索引

左列链接到问题与源码证据，右列链接到唯一负责实施的任务。01–37 保留原复核结论，38–54 给出本次确认的成立条件、反例或撤回的改法。仅有源码能证明的分支差异计入问题。表中未增加待办，所有验收均留待实施。

| 问题 | 对照源码后的结论或修正 | 任务 |
| --- | --- | --- |
| [01](#issue-01) | 保留外键阻塞判断。区分删行和清载荷对评分的影响，分开四类后续过期记录的失败范围。 | [T01](#t01) |
| [02](#issue-02) | 反例限定为双方已登记的值。分开解析失败和清洗失败，沿用整包缺失的处理方式。 | [T02](#t02) |
| [03](#issue-03) | 补登出二次读取和替换文件场景，区分首次拒绝与远端已撤销。 | [T03](#t03) |
| [04](#issue-04) | 限定串行计划，覆盖推进前后和末项。自动重试与人工重试分别验收。 | [T04](#t04) |
| [05](#issue-05) | 撤回手动重试已有请求键的假设。补首份文档生成时自动分析与归档的互斥。 | [T05](#t05) |
| [06](#issue-06) | 候选按运行 ID 取首条。补清理超期后再次领取和旧结果迟到。 | [T06](#t06) |
| [07](#issue-07) | 保留未结束误报通过的判断。隐藏完成通知是建议策略，恢复原序号不代表再次投递。 | [T07](#t07) |
| [08](#issue-08) | 区分正常升级、两条独立 ALTER 和单条复合 ALTER。不自动补签未建模版本。 | [T08](#t08) |
| [09](#issue-09) | 补助手响应、后台结算和子进程。用外层停止等待时间约束总预算。 | [T09](#t09) |
| [10](#issue-10) | 核对五处关闭写入。只有满足退役条件的样本才能做清理前后对照。 | [T10](#t10) |
| [11](#issue-11) | 取消新增持久映射。先停止不可靠的动作匹配，后续复用冻结计划，保护结算与重试语义。 | [T11](#t11) |
| [12](#issue-12) | 复用已计算的窗口终点。固定窗口的修复不改变其他等待模式。 | [T12](#t12) |
| [13](#issue-13) | 区分计划请求头与工作区请求体。移除假设存在的按键查状态接口。 | [T13](#t13) |
| [14](#issue-14) | 区分计划编辑、服务账号管理和执行令牌签发，补浏览器及令牌用途校验。 | [T14](#t14) |
| [15](#issue-15) | 确认索引谓词缺口。是否新增索引取决于完整查询和写入成本对照。 | [T15](#t15) |
| [16](#issue-16) | 确认重复查询。保留浏览器已有的标签页协调，只有服务端收益可证才改变唤醒方式。 | [T16](#t16) |
| [17](#issue-17) | 复用现有计划分页。补启用状态、跨页选择、分批回填和不同入口的上限。 | [T17](#t17) |
| [18](#issue-18) | 保留隐含依赖判断。明确运行依赖、导出形式和声明，避免中间版本另建路径。 | [T18](#t18) |
| [19](#issue-19) | 限定为发现入口缺口。独立转换测试与有环境依赖的分组分开安排。 | [T19](#t19) |
| [20](#issue-20) | 流式接收解决固定缓冲限制，仍保留名称索引及包导出目标检查。 | [T20](#t20) |
| [21](#issue-21) | 一个构建输出三个入口，增加禁用源码别名的验证。组件搬迁不阻塞入口交付。 | [T21](#t21) |
| [22](#issue-22) | 覆盖四个自有包和动态资源。验收按产品、平台及运行文件范围比较。 | [T22](#t22) |
| [23](#issue-23) | 迁移跳过无关初始化，保留池配置及持有命名锁的物理连接生命周期。 | [T23](#t23) |
| [24](#issue-24) | 方法与路径一起分派。保留特殊权限、重新开启事务和提交后会话更新。 | [T24](#t24) |
| [25](#issue-25) | 区分业务动作、审计动作和遥测标签。旧令牌授权等价是切换条件。 | [T25](#t25) |
| [26](#issue-26) | 纠正请求键唯一性假设。只抽取成对写入，不增投递开关或去重逻辑。 | [T26](#t26) |
| [27](#issue-27) | 保留已有四字段组合，按可见值排序。不重写其他表偏好，不扩大桌面权限。 | [T27](#t27) |
| [28](#issue-28) | 按宿主实际入口枚举通道，区分三种专用下载和试跑，补输入限制。 | [T28](#t28) |
| [29](#issue-29) | 更正 REJECTED 的解释。处理失败时仍可能已有部分变更，禁止自动重试。 | [T29](#t29) |
| [30](#issue-30) | 分离版本映射和平台许可。覆盖旧安装树、登记别名和发行平台。 | [T30](#t30) |
| [31](#issue-31) | 跨页反例限定桌面云报告。本地只复用上下文，不扩大原件读取权限。 | [T31](#t31) |
| [32](#issue-32) | 保留诊断、本地订阅和手动重启，补回到前台时已经再次结束的场景。 | [T32](#t32) |
| [33](#issue-33) | 修复生成与连接测试的到期判定。保持助手调度、取消及费用预占各自的语义。 | [T33](#t33) |
| [34](#issue-34) | 保留三种统计口径，只修正模型用量说明。验收按相同观察时刻比较。 | [T34](#t34) |
| [35](#issue-35) | 用附件文本按钮和图标按钮核对选择器。按实际调用点迁移，保留仍在用的样式。 | [T35](#t35) |
| [36](#issue-36) | 区分灾备测试建库与生产恢复。共享前者的版本输入，保留独立的历史摘要校验。 | [T36](#t36) |
| [37](#issue-37) | 保留 Trace 候选筛选次序、上下文摘要和字节上限。只限定每次采样的对象数。 | [T37](#t37) |
| [38](#issue-38) | 有摘要但字节不符时可确认分歧。缺字段的现行错误码未统一，三入口的授权、原件选择和审计仍各有边界。 | [T38](#t38) |
| [39](#issue-39) | 保留旧位置表最后生效的编号。只拦截有歧义的位置写入，不全局拒绝历史读取或按完整键建链。 | [T39](#t39) |
| [40](#issue-40) | 只保证选中原件的解析次序。材料分配与最终请求各有预算，不推断工作簿视觉顺序或模型结果。 | [T40](#t40) |
| [41](#issue-41) | 仅当页同一发布复用。保留多行连接和分页，2＋2U 是查询次数，未承诺响应体、时延或一致性快照。 | [T41](#t41) |
| [42](#issue-42) | 无详情时首次补建才触发，含未通过仍开放的场景。区分 API 返回字段与 Web 详情展示，历史并未删除。 | [T42](#t42) |
| [43](#issue-43) | 以 Web 强制校验分支为证。桌面先修创建键，区分已有草稿与本地标记跳过，确认版本存在不代表本次调用成功。 | [T43](#t43) |
| [44](#issue-44) | 通用 Key、V2 字段和行键分开。补 JSON 两种导入路径、桌面列重名后缀及导入报错后实际可用的改正方式。 | [T44](#t44) |
| [45](#issue-45) | 限制只适用于托管编辑器的 V1 诊断。保留结构校验、整图遍历与 V2 语义，未宣称端到端内存或耗时改善。 | [T45](#t45) |
| [46](#issue-46) | 仅个人库判断最新修订，只有管理列表需要授权行标志。共享和申请可创建授权，已有授权仍需核对整项启用状态。 | [T46](#t46) |
| [47](#issue-47) | 删除与取消共享分开。修复的是配置移除和显式选择，不回写历史快照，不自动用新请求补发。 | [T47](#t47) |
| [48](#issue-48) | 保留取消等待导致回执滞留的判断。撤销按年龄自动改 UNKNOWN 的方案，不新增扫描或状态。 | [T48](#t48) |
| [49](#issue-49) | 限定已入队且可入稿的事件。原稿冲突时另存不能等待原稿成功。草稿、脚本导出、强制卸载分别验收。 | [T49](#t49) |
| [50](#issue-50) | 补上缺表错误码之外的旧读取器问题。保持逻辑查询键，重建不能自动重放选择或可变表写入。 | [T50](#t50) |
| [51](#issue-51) | 确认误显，未推断重复取消会生效。投影只提供必要条件，缺字段保留旧入口，启动取消分开校验。 | [T51](#t51) |
| [52](#issue-52) | 限定常驻离线容量错误。区分临时文件、正式文件、队列及回执，兼顾迟到领取、旧半完成行和有界停机。 | [T52](#t52) |
| [53](#issue-53) | 非空数量不能限制原文行号。补入桌面已有的请求校验链，保留位置反查与旧关联。 | [T53](#t53) |
| [54](#issue-54) | 互斥作用于单个对象，批内可混用。补标题、键和实际读字段，分开处理字符数、请求总量与本地路径限制。 | [T54](#t54) |

**结论边界**　这是针对关键调用链的静态审查，未逐行穷尽每个平台和全部分支。不能据此推断已经发生泄露、生产事故、具体延迟或吞吐量下降。每条验收项均为后续验证建议。修复时应保留服务端授权、事务内复核、历史证据、原有槽位唯一约束和发布入口检查。
