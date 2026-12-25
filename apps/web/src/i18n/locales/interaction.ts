/**
 * Native navigation, editor keyboard hints, and newly added real states use a separate small set of entries, and the
 * operation descriptions are written according to the current control and actual permission behavior; dates,
 * technical enums, user names, and business parameters keep their original values and must not be changed by display
 * translation.
 */
export const interactionMessages: Record<string, readonly [string, string]> = {
    Code: ["编码", "Code"],
    Provider: ["提供方", "Provider"],
    Model: ["模型", "Model"],
    Object: ["对象", "Object"],
    "Case name": ["用例名称", "Case name"],
    "Version name": ["版本名称", "Version name"],
    "Execution ID": ["执行 ID", "Execution ID"],
    "Run ID": ["运行 ID", "Run ID"],
    "Execution plans require Chromium.": ["执行计划仅支持 Chromium。", "Execution plans require Chromium."],
    "Select Chromium to replace the incompatible browser selection.": [
        "当前浏览器选择不受支持，请选择 Chromium 替换。",
        "Select Chromium to replace the incompatible browser selection.",
    ],
    "No eligible execution devices.": ["没有符合执行计划条件的设备。", "No eligible execution devices."],
    "Revoked devices are excluded in the desktop app.": [
        "桌面端仅显示未撤销的设备。",
        "Revoked devices are excluded in the desktop app.",
    ],
    "Retry this trigger?": ["重试本次触发？", "Retry this trigger?"],
    "Retry this trigger": ["重试本次触发", "Retry this trigger"],
    "The last result is unknown. Retry with the original request ID.": [
        "上次触发结果未知，使用原请求标识重试。",
        "The last result is unknown. Retry with the original request ID.",
    ],
    "This plan has changed. Review its current revision before retrying with the original request ID.": [
        "计划已变更，请核对当前版本后再使用原请求标识重试。",
        "This plan has changed. Review its current revision before retrying with the original request ID.",
    ],
    "After changing your password, sign in again with the new password.": [
        "修改密码后，请使用新密码重新登录。",
        "After changing your password, sign in again with the new password.",
    ],
    "Enter the account details and choose a platform role.": [
        "填写账号信息并选择平台角色。",
        "Enter the account details and choose a platform role.",
    ],
    "Choose which audit records to include in the chart and table.": [
        "选择要在图表和表格中显示的审计记录。",
        "Choose which audit records to include in the chart and table.",
    ],
    "Narrow the call history by caller, purpose, status, date or cost.": [
        "按调用人、用途、状态、日期或费用筛选调用记录。",
        "Narrow the call history by caller, purpose, status, date or cost.",
    ],
    "Choose the sources, outcomes and dates to include in the report list.": [
        "选择报告列表要显示的来源、结果和日期范围。",
        "Choose the sources, outcomes and dates to include in the report list.",
    ],
    "Filter defects by status, original execution type or registration date.": [
        "按状态、原始执行类型或登记日期筛选缺陷。",
        "Filter defects by status, original execution type or registration date.",
    ],
    "Filter manual tests by assignee, status or date.": [
        "按执行人、状态或日期筛选人工测试。",
        "Filter manual tests by assignee, status or date.",
    ],
    "Record the result of this step and what you observed.": [
        "记录此步骤的执行结果和实际观察情况。",
        "Record the result of this step and what you observed.",
    ],
    "Choose a name you can find in your conversation history.": [
        "输入一个方便在历史记录中查找的会话名称。",
        "Choose a name you can find in your conversation history.",
    ],
    "Choose which model the Agent uses for this workspace.": [
        "选择 Agent 在此工作区使用的模型。",
        "Choose which model the Agent uses for this workspace.",
    ],
    "Review the browser and device combinations for this plan.": [
        "查看此计划的浏览器与执行设备组合。",
        "Review the browser and device combinations for this plan.",
    ],
    "Review the resources and execution settings used by this plan.": [
        "查看此计划使用的资源与执行设置。",
        "Review the resources and execution settings used by this plan.",
    ],
    "Check the result of this plan trigger.": ["查看本次计划触发的结果。", "Check the result of this plan trigger."],
    "Create a service account for issuing execution plan tokens.": [
        "创建用于签发执行计划令牌的服务账号。",
        "Create a service account for issuing execution plan tokens.",
    ],
    "Enter the device code and choose who may use the device.": [
        "输入设备代码，并选择可以使用该设备的人员。",
        "Enter the device code and choose who may use the device.",
    ],
    "Review the registration, sharing and trust details for this device.": [
        "查看此设备的登记信息、共享范围和信任状态。",
        "Review the registration, sharing and trust details for this device.",
    ],
    "Create a service account for enrolling execution devices.": [
        "创建用于登记执行设备的部署服务账号。",
        "Create a service account for enrolling execution devices.",
    ],
    "Choose the workspace or members who may use this device.": [
        "选择可以使用此设备的工作区或成员。",
        "Choose the workspace or members who may use this device.",
    ],
    "Set the trust status for this device.": ["设置此设备的当前信任状态。", "Set the trust status for this device."],
    "Choose whether this device may receive workspace credentials.": [
        "设置此设备是否可以接收工作区凭证。",
        "Choose whether this device may receive workspace credentials.",
    ],
    "Name the resource to create its first draft.": [
        "为资源命名并创建初始草稿。",
        "Name the resource to create its first draft.",
    ],
    "Choose the source for the new dataset copy.": [
        "选择新数据集要复制的来源。",
        "Choose the source for the new dataset copy.",
    ],
    "Choose the fixed case version and its execution settings.": [
        "选择固定用例版本并设置执行参数。",
        "Choose the fixed case version and its execution settings.",
    ],
    "Set the element key and how the test should locate the element.": [
        "设置元素 Key 和测试中定位此元素的方式。",
        "Set the element key and how the test should locate the element.",
    ],
    "Set the field name and the type of value it holds.": [
        "设置数据集字段的名称和值类型。",
        "Set the field name and the type of value it holds.",
    ],
    "Set the value to use for this request entry.": [
        "设置此请求条目使用的值。",
        "Set the value to use for this request entry.",
    ],
    "Configure this item for the selected test step.": [
        "配置当前测试步骤中的此项规则。",
        "Configure this item for the selected test step.",
    ],
    "Review the action and checks configured for this step.": [
        "查看此步骤设置的动作和检查项。",
        "Review the action and checks configured for this step.",
    ],
    "Configure the model connection, pricing and spending limits.": [
        "设置模型连接、价格和费用限额。",
        "Configure the model connection, pricing and spending limits.",
    ],
    "Enter a sample name and save it to update the preview.": [
        "输入样例名称并保存，以更新预览。",
        "Enter a sample name and save it to update the preview.",
    ],
    "Set the workspace role and access status for {{email}}.": [
        "设置 {{email}} 的工作区角色和访问状态。",
        "Set the workspace role and access status for {{email}}.",
    ],
    "View the full value of this resource field.": [
        "查看此资源字段的完整内容。",
        "View the full value of this resource field.",
    ],
    "Set the repository location and access details for collecting source evidence.": [
        "设置采集源代码证据所需的仓库地址与访问方式。",
        "Set the repository location and access details for collecting source evidence.",
    ],
    "Set the log source and access details for collecting execution logs.": [
        "设置采集执行日志所需的日志来源与访问方式。",
        "Set the log source and access details for collecting execution logs.",
    ],
    "Review the reference and status of this credential version.": [
        "查看此凭证版本的引用和状态。",
        "Review the reference and status of this credential version.",
    ],
    "Review the configuration of this authentication adapter version.": [
        "查看此认证适配器版本的配置。",
        "Review the configuration of this authentication adapter version.",
    ],
    "Inspect the evidence captured during this execution.": [
        "查看本次执行采集的证据内容。",
        "Inspect the evidence captured during this execution.",
    ],
    "The result will appear here when the operation finishes.": [
        "操作完成后，结果会显示在这里。",
        "The result will appear here when the operation finishes.",
    ],
    "Discuss tests and analyze workspace results with the Agent.": [
        "与 Agent 讨论测试并分析工作区的执行结果。",
        "Discuss tests and analyze workspace results with the Agent.",
    ],
    "Operation feedback": ["操作反馈", "Operation feedback"],
    "Time zone": ["时区", "Time zone"],
    "Search time zones": ["搜索时区", "Search time zones"],
    "No matching time zones": ["没有匹配的时区", "No matching time zones"],
    Theme: ["主题", "Theme"],
    "Light theme": ["浅色主题", "Light theme"],
    "Dark theme": ["深色主题", "Dark theme"],
    "First page": ["首页", "First page"],
    "Last page": ["尾页", "Last page"],
    "Main navigation": ["主要导航", "Main navigation"],
    "Version difference": ["版本差异", "Version difference"],
    Kind: ["类型", "Kind"],
    "状态 / Status": ["状态", "Status"],
    Saved: ["已保存", "Saved"],
    "Compilation validated": ["编译校验通过", "Compilation validated"],
    "Use Ctrl+M (Control+Shift+M on macOS) to switch between editing with Tab and moving keyboard focus.": [
        "使用 Ctrl+M（macOS 上为 Control+Shift+M）切换 Tab 的缩进和焦点导航功能。",
        "Use Ctrl+M (Control+Shift+M on macOS) to switch between editing with Tab and moving keyboard focus.",
    ],
    "Toggle Tab key navigation": ["切换 Tab 键焦点导航", "Toggle Tab key navigation"],
    "Move keyboard focus out of the source editor": [
        "将键盘焦点移出源码编辑器",
        "Move keyboard focus out of the source editor",
    ],
    "Press Ctrl+M (Control+Shift+M on macOS), then Tab to leave the source editor.": [
        "按 Ctrl+M（macOS 上为 Control+Shift+M），再按 Tab 离开源码编辑器。",
        "Press Ctrl+M (Control+Shift+M on macOS), then Tab to leave the source editor.",
    ],
    "Use Move up and Move down to reorder rows with the keyboard.": [
        "可使用上移和下移按钮通过键盘调整行顺序。",
        "Use Move up and Move down to reorder rows with the keyboard.",
    ],
    "Press Space to pick up a row, arrow keys to move, Space to drop, or Escape to cancel.": [
        "按空格选中拖动行，使用方向键移动，再按空格放下，或按 Escape 取消。",
        "Press Space to pick up a row, arrow keys to move, Space to drop, or Escape to cancel.",
    ],
    "Moving row {{position}}": ["正在移动第 {{position}} 行", "Moving row {{position}}"],
    "Over row {{position}}": ["位于第 {{position}} 行上方", "Over row {{position}}"],
    "Outside the list": ["已移出列表", "Outside the list"],
    "Reordering finished": ["排序已完成", "Reordering finished"],
    "Reordering cancelled": ["已取消排序", "Reordering cancelled"],
    "Move row {{position}} up": ["上移第 {{position}} 行", "Move row {{position}} up"],
    "Move row {{position}} down": ["下移第 {{position}} 行", "Move row {{position}} down"],
    "{{kind}} resource": ["{{kind}} 资源", "{{kind}} resource"],
    "{{kind}} version": ["{{kind}} 版本", "{{kind}} version"],
    "No execution plans yet.": ["尚无执行计划。", "No execution plans yet."],
    "Your role or the archived Workspace allows read-only plan access.": [
        "当前角色或已归档工作区仅允许只读访问执行计划。",
        "Your role or the archived Workspace allows read-only plan access.",
    ],
    "No published versions available.": ["尚无可用的已发布版本。", "No published versions available."],
    "No resources available.": ["尚无可用资源。", "No resources available."],
    "Loading resources…": ["正在加载资源…", "Loading resources…"],
    "Loading versions…": ["正在加载版本…", "Loading versions…"],
    "Loading tokens…": ["正在加载令牌…", "Loading tokens…"],
    "No tokens issued for this account.": ["此账号尚未签发令牌。", "No tokens issued for this account."],
    "No service accounts yet.": ["尚无服务账号。", "No service accounts yet."],
    none: ["无", "none"],
    allowed: ["已允许", "allowed"],
    disabled: ["已禁用", "disabled"],
    offline: ["离线", "offline"],
    revoked: ["已吊销", "revoked"],
    "Please sign in": ["请先登录", "Please sign in"],
    "Report access changed. Reload after signing in or confirming Workspace access.": [
        "报告访问权限已变化，请登录或确认工作区权限后重新加载。",
        "Report access changed. Reload after signing in or confirming Workspace access.",
    ],
    "Report stream is unavailable.": ["报告数据流不可用。", "Report stream is unavailable."],
};
