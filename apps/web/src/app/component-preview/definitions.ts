import { libraryNotes } from "./library-definitions";
type Notes = readonly [purpose: string, interaction: string, style: string, alignment: string, states: string];
type Definition = { zh: Notes; en: Notes };

/**
 * Keep the contract for each numbered example independent of its position in the navigation.
 */
export const definitions = {
    ...libraryNotes,
    "VQ-C195": {
        zh: [
            "组织一组关联页面。",
            "点击标题展开或收起，选择子项跳转至对应示例。",
            "当前分组用强调色，箭头随展开状态转向。",
            "图标与文字垂直居中，文字靠左，箭头靠右，子项缩进。",
            "默认展开，折叠后子项退出键盘顺序。",
        ],
        en: [
            "Group related pages.",
            "Toggle the heading and follow a child link to its example.",
            "Accent the current group and rotate its chevron on collapse.",
            "Vertically center the icon and label. Align text left and chevron right. Indent children.",
            "Expanded initially. Collapsed links leave the tab order.",
        ],
    },
    "VQ-C196": {
        zh: [
            "在按钮下方提供一组操作。",
            "点击展开，用方向键移动，回车选择，Esc 关闭。",
            "菜单底色不透明，悬停背景距两侧内边缘各 6px，选项内左右再留 6px。",
            "菜单左缘对齐按钮，按钮文字居中，菜单项左对齐。",
            "选择后收起并将焦点移回按钮。禁用时无法打开。",
        ],
        en: [
            "Offer actions below a trigger.",
            "Open the menu, navigate with arrows, select with Enter or dismiss with Escape.",
            "Leave 6px on each side of the hover background and 6px inside each option.",
            "Align the left edges. Center the trigger text and left-align menu items.",
            "Selection closes the menu and returns focus to the trigger. Disabled triggers stay closed.",
        ],
    },
    "VQ-C197": {
        zh: [
            "按名称查找样例。",
            "输入关键词，清空后恢复占位符。",
            "放大镜和输入框共用边框。",
            "图标垂直居中，关键词与占位符左对齐。",
            "没有匹配项时保留关键词并在下方提示。",
        ],
        en: [
            "Find examples by name.",
            "Type a query and clear it to restore the placeholder.",
            "The search icon shares the field border.",
            "Center the icon vertically and align the query and placeholder left.",
            "Keep the query visible when there are no matches.",
        ],
    },
    "VQ-C198": {
        zh: [
            "翻阅分页表格。",
            "直接选择页码或使用首尾、前后翻页。",
            "当前页使用蓝底白字，圆角 8px。",
            "整行及按钮文字水平、垂直居中，按钮间距 2px。",
            "首尾页禁用越界操作，单页时仅有一个页码。处理中锁定全部按钮。",
        ],
        en: [
            "Page through a table.",
            "Jump to a number or use the first, previous, next and last buttons.",
            "The current page has white text on blue with an 8px radius.",
            "Center the row and each label on both axes. Leave 2px between buttons.",
            "Disable out-of-range actions at either end. Show one number for one page and disable all " +
                "buttons while busy.",
        ],
    },
    "VQ-C199": {
        zh: [
            "在紧凑列表下方切换页码。",
            "选择数字跳页，使用前后按钮逐页浏览。",
            "当前页底色透明，品牌色文字下方留 3px 再绘制下划线。",
            "按钮组居中，页码在最窄 24px 的按钮内居中。",
            "单页时首尾操作禁用，处理中保留当前页标记并禁止操作。",
        ],
        en: [
            "Navigate a compact list.",
            "Select a page or move one page at a time.",
            "Mark the current page with accent text and a 3px underline offset on a transparent fill.",
            "Center the group and the digits inside buttons at least 24px wide.",
            "Disable navigation at the limits and preserve the current mark while busy.",
        ],
    },
    "VQ-C201": {
        zh: [
            "在当前页面只读查看附件。",
            "打开示例，最大化或还原窗口，按 Esc 关闭。",
            "文件内容在浏览器内处理。普通窗口按文件类型限制宽高，图片和视频按原始比例适配。",
            "类型徽章和文件名靠左，下载、窗口和关闭按钮靠右。页码、大小及文件专属操作在右下角。",
            "加载和错误提示在正文区居中，可重试或下载。",
        ],
        en: [
            "Read an attachment in place.",
            "Open the sample, maximize or restore, then press Escape to close.",
            "Render locally in the browser. Limit window dimensions by file type and fit images and " +
                "videos to their aspect ratio.",
            "Show the type badge and filename at the top left, common actions at the top right, and " +
                "page, size and file controls at the bottom right.",
            "Center loading and error states and offer retry or download.",
        ],
    },
    "VQ-C200": {
        zh: [
            "说明字段的必填要求和填写方式。",
            "点击标签聚焦输入框，悬停或聚焦问号查看提示。",
            "必填项标星。切换选项时同步更新必填状态，新出现的控件也要关联说明。校验失败时显示错误。",
            "星号在标签左侧，标签、控件和提示沿同一左边线排列。",
            "默认可填写，禁用时不可输入，错误说明与控件关联。",
        ],
        en: [
            "Explain a required field.",
            "Click the label to focus the input. Hover or focus the question mark for help.",
            "Keep required markers in sync. Associate hints with revealed fields and show errors inline.",
            "Align the label, input and hint to the left, with the marker before the label.",
            "Editable by default. Disabled fields block edits and invalid fields reference their error.",
        ],
    },

    "VQ-C001": {
        zh: [
            "展示需要等待的操作。",
            "点击等待提示，约 1.4 秒后原弹窗显示结果。等待期间不能关闭。",
            "等待和结果弹窗同为 420 × 252px，四边内边距 24px。空间受限时按 5∶3 等比缩小。",
            "标题靠左，加载环居中，说明单行居中、多行靠左。",
            "等待时锁定关闭入口，成功后显示绿色标记和确认按钮。",
        ],
        en: [
            "Show a pending operation.",
            "Start the demo. After 1.4 seconds the same dialog shows the result. Dismissal is locked while waiting.",
            "Waiting and result dialogs share a 420 × 252px frame with 24px padding. " +
                "Keep the 5:3 ratio in smaller windows.",
            "Left heading, centered ring and single line. Longer text aligns left.",
            "Dismissal is locked until the green success mark and acknowledgement appear.",
        ],
    },
    "VQ-C002": {
        zh: [
            "在弹窗中执行一个明确的操作。",
            "选择收藏或取消收藏，关闭弹窗时保留选择。",
            "常规高度 240px，宽度按 5∶3 计算。四边内边距 24px，行间距 8px，长说明单独滚动。",
            "标题左对齐，单行说明居中，多行靠左，操作按钮靠右。",
            "重新打开时可撤销上次操作，取消按钮保持原状态。",
        ],
        en: [
            "Offer a single action in a dialog.",
            "Add or remove the favorite. Cancel leaves the example unchanged.",
            "Use a 240px height and a 5:3 frame with 24px padding and 8px row gaps. " +
                "Long descriptions scroll independently.",
            "Left heading, centered single line, left-aligned wrapping and right-aligned actions.",
            "Reopen the dialog to reverse the previous action.",
        ],
    },
    "VQ-C003": {
        zh: [
            "收集少量表单信息。",
            "留空保存可查看校验提示。再次打开可查看已保存的名称。",
            "四边内边距 24px，高度随表单内容调整。标签左侧标星，提示放在输入框下方。",
            "标签、输入值与提示左对齐，星号在标签前。",
            "空名称提交后标出无效字段，保存有效名称后关闭弹窗。",
        ],
        en: [
            "Collect a short form.",
            "Save an empty name to see validation. Reopen to see the saved name.",
            "Use 24px padding and fit the height to the form. " +
                "Mark required fields with an asterisk and show hints below inputs.",
            "Labels, inputs and hints align left, with a leading asterisk.",
            "An empty submission marks the field invalid. Saving a valid name closes the dialog.",
        ],
    },
    "VQ-C004": {
        zh: [
            "移除记录前核对后果。",
            "确认后移除样例，可随时恢复。按 Esc 取消。",
            "常规尺寸 400 × 240px，四边内边距 24px。按 5∶3 等比缩小，长说明滚动时按钮保持可见。",
            "标题靠左，短说明居中，长说明从左侧换行。",
            "取消保留记录，移除后禁用入口并显示恢复按钮。",
        ],
        en: [
            "Confirm the consequences of removal.",
            "Confirm to remove the sample, then restore it. Escape cancels.",
            "Use a 400 × 240px frame with 24px padding. Keep the 5:3 ratio in smaller windows. " +
                "Only long descriptions scroll.",
            "Left heading, short text centered and wrapped text left aligned.",
            "Cancel keeps the record. Removal disables the trigger and offers Restore.",
        ],
    },
    "VQ-C005": {
        zh: [
            "保留页面上下文并编辑备注。",
            "拖动左边缘调宽，关闭后再打开保留草稿。清除前需确认。",
            "右侧贴边，默认宽度和最小宽度均为 425px。视口达到 1920px 时推开正文。",
            "标题与字段左对齐，关闭按钮在右上，备注从左上角换行。",
            "打开、关闭或调宽均保留草稿，确认清除后文本框变空。",
        ],
        en: [
            "Edit notes alongside the current page.",
            "Drag the left edge to resize. Reopen to resume the draft. Clearing requires confirmation.",
            "Opens on the right at its minimum width of 425px. At 1920px the drawer pushes the main content.",
            "Title and fields align left, close sits top right and notes wrap from the top left.",
            "The draft survives closing and resizing. Confirming Clear empties the field.",
        ],
    },
    "VQ-C006": {
        zh: [
            "对比完整列表的有数据、空结果和加载状态。",
            "点击状态表头切换排序方向，行号随顺序更新。",
            "保留表头和边框，空态与加载态各占一行。",
            "名称和 ID 靠左，单元格垂直居中，空提示与加载环跨列居中。",
            "默认同时展示数据、空结果和加载中。失败时显示错误和重试。",
        ],
        en: [
            "Compare populated, empty and loading lists.",
            "Toggle the Status header to reverse sorting and renumber rows.",
            "Headers and borders stay visible. Empty and loading states take one row each.",
            "Names and IDs start left. Cells align middle. Empty and loading rows center across columns.",
            "Rows, empty and loading appear together. Failure offers a retry.",
        ],
    },
    "VQ-C007": {
        zh: [
            "逐项核对一条记录。",
            "可选取和复制值，不提供行操作或排序。",
            "字段名在左，值在右。单元格悬停仍保持透明。",
            "字段名左对齐且不折行，值靠左，两列相隔 8px，长标识符可换行。",
            "读取时显示加载环，无记录时显示提示，失败可重试。",
        ],
        en: [
            "Inspect one record field by field.",
            "Select and copy values. Rows have no actions or sorting.",
            "Labels on the left, values on the right. Cells remain transparent on hover.",
            "Left aligned, with an 8px gap. Keys stay on one line and long IDs can wrap.",
            "A spinner precedes details. Empty results show a message. Failures allow retry.",
        ],
    },
    "VQ-C008": {
        zh: [
            "查找并导出分页记录。",
            "「查看全部」清空搜索和筛选，保留每页条数并回到首页。下" +
                "载将全部匹配记录的授权列保存为 XLSX，文件名含下载时间。",
            "每页默认 10 行，每列最窄 100px，左右固定列之间的内容可横向滚动。",
            "搜索文字靠左，行操作固定在右，空提示与加载环在表体居中。",
            "加载时保留表头，零匹配显示空提示，请求失败可重试。",
        ],
        en: [
            "Find and export paginated records.",
            "All resets search, filters and page. Keep page size. " +
                "Download permitted columns for all matches as an XLSX file with a timestamp in its name.",
            "Defaults to 10 rows. Each column is at least 100px wide. " +
                "Middle columns scroll between fixed edge columns.",
            "Search starts left, actions pin right and status rows center in the body.",
            "Loading keeps headers. Zero matches show a message. Retry a failed query.",
        ],
    },
    "VQ-C009": {
        zh: [
            "标记已就绪的状态。",
            "点击切换状态，对比就绪和暂停。标签本身只读。",
            "绿色文字和浅绿或深绿底色，圆角 6px，无前导圆点。",
            "标签内文字垂直居中，左右各留 7px，与切换按钮中线对齐。",
            "就绪为绿色，暂停为琥珀色，文字与底色同时更新。",
        ],
        en: [
            "Identify a ready state.",
            "Use Change status to compare ready and paused. The tag itself is read-only.",
            "Green text on a light or dark green tint with a 6px radius and no dot.",
            "Text centers vertically with 7px side padding. The button shares the centerline.",
            "Ready is green. Paused is amber. Both label and fill change.",
        ],
    },
    "VQ-C010": {
        zh: [
            "用于消息内或低优先级的辅助操作。",
            "点击或按空格激活。",
            "透明背景和边框，品牌色文字，高 36px，左右各 12px。",
            "文字在透明热区内双向居中，左右各留 12px。",
            "悬停显示浅底，处理中加载环原位替换文字，按钮宽度不变。禁用时不能点击。",
        ],
        en: [
            "Offer a low-priority action within a message.",
            "Click or press Space to activate.",
            "Transparent fill and border with brand text, 36px tall with 12px side padding.",
            "The label centers inside the hit area with 12px side insets.",
            "Hover adds a tint. A ring replaces the label without resizing the button. Disabled blocks clicks.",
        ],
    },
    "VQ-C011": {
        zh: [
            "在紧凑空间中执行常用操作。",
            "悬停或聚焦查看名称，点击或按回车激活。",
            "32 × 32px 点击区域，16px 图标，无边框和阴影。",
            "16px 图标在方形区域内双向居中，名称显示在提示中。",
            "悬停或聚焦可见提示，禁用时无法触发。",
        ],
        en: [
            "Fit a frequent action in a compact space.",
            "Hover or focus for its name. Click or press Enter to activate.",
            "A 16px icon in a 32 × 32px target without a border or shadow.",
            "The 16px glyph centers on both axes. The tooltip names it.",
            "Hover or focus reveals the name. Disabled blocks it.",
        ],
    },
    "VQ-C012": {
        zh: [
            "从少量固定选项中选择一项。",
            "展开后用方向键移动，回车选定，Esc 收起。",
            "外框高 36px，左右各 12px。菜单与选项各留 6px，选中勾靠右。",
            "当前值靠左垂直居中，箭头靠右，长选项在可用区域内显示。",
            "无选择时显示占位文字，展开后标记当前值，禁用时不能展开。",
        ],
        en: [
            "Choose one option from a short list.",
            "Open, move with arrow keys, press Enter to select or Escape to close.",
            "36px tall with 12px side padding. The menu and its options each add 6px per side. " +
                "The check sits on the right.",
            "Value starts left and centers vertically, leaving room for the arrow at right.",
            "A placeholder indicates no choice. Opening marks the value. Disabled prevents opening.",
        ],
    },
    "VQ-C013": {
        zh: [
            "从服务端分页结果中查找记录。",
            "输入 DEMO-08 搜索，选定后可继续搜索或展开更多结果。",
            "输入框和展开按钮共用 36px 高的外框，左右各留 12px，每批 5 项。",
            "输入值和候选项靠左，展开按钮靠右，加载环在列表内居中。",
            "选择状态后展开列表查看加载、无匹配或错误。失败可重试。",
        ],
        en: [
            "Find a record in server-paged results.",
            "Search for DEMO-08, select it, then search again or load more.",
            "The input and toggle share a 36px frame with 12px side padding. Five options load per batch.",
            "Query and options align left. The trigger sits right and the ring centers inside the list.",
            "Open the list to inspect loading, no matches or an error with retry.",
        ],
    },
    "VQ-C014": {
        zh: [
            "切换同级内容。",
            "左右方向键移动焦点，回车或空格切换面板。",
            "激活项使用品牌色下划线，相邻页签间隔 32px。",
            "文字在 36px 高的按钮内居中，行高 20px，左右无内边距。",
            "焦点和选中项可以不同，选中项保留 2px 底线。",
        ],
        en: [
            "Switch between peer views.",
            "Move focus with Left and Right. Enter or Space activates the panel.",
            "A brand underline marks the active tab. Tabs are spaced 32px apart.",
            "Text centers in a 36px button with a 20px line and no side padding.",
            "Focus may move independently. A 2px line stays on the selected item.",
        ],
    },
    "VQ-C015": {
        zh: [
            "用姓名首字符识别账号。",
            "悬停查看完整姓名，空名称显示问号。",
            "默认直径 32px，首字符居中。",
            "单个字符在圆内水平、垂直居中，不换行。",
            "有姓名时取首字符，无姓名时用问号占位。",
        ],
        en: [
            "Identify an account by its initial.",
            "Hover to read the full name. An empty name falls back to a question mark.",
            "A centered initial in a 32px circle by default.",
            "One character centers on both axes inside the circle.",
            "A missing name replaces the initial with a question mark.",
        ],
    },
    "VQ-C016": {
        zh: [
            "提供不占用正文空间的短提示。",
            "悬停约 300ms 或用 Tab 聚焦，移开或失焦后隐藏。",
            "深色圆角气泡配同色箭头，白色 12px 文字。",
            "触发文字居中，提示沿触发器中线定位，长句在气泡内换行。",
            "默认隐藏，悬停或聚焦显示，移开、失焦或按 Esc 收起。",
        ],
        en: [
            "Explain a control without adding inline text.",
            "Hover for 300ms or focus with Tab. Move away or blur to hide.",
            "Dark rounded bubble, matching arrow and white 12px text.",
            "Trigger text centers. The bubble anchors to it and wraps long text.",
            "Hidden initially. Hover or focus opens it. Leave, blur or Escape closes it.",
        ],
    },
    "VQ-C017": {
        zh: [
            "编辑 JSON 样例草稿。",
            "修改内容后打开对比修改页签，查看与原文的差异。",
            "Monaco 编辑区高 390px，12px 等宽字体，随主题切换配色。",
            "行号靠右，等宽源码靠左，缩进和换行按原文保留。",
            "可编辑时输入更新草稿，只读时保留选择与复制。",
        ],
        en: [
            "Edit a JSON draft.",
            "Change a value, then open Compare changes to inspect the difference.",
            "A 390px Monaco editor with themed syntax and 12px monospace text.",
            "Line numbers align right and monospace code starts left, preserving indentation.",
            "Editing changes the draft. Read-only still permits selection and copy.",
        ],
    },
    "VQ-C018": {
        zh: [
            "核对原始 JSON 和当前草稿。",
            "先到源码编辑器修改文本，返回后滚动查看差异。",
            "等宽 12px 字体，用不同底色标注新增和删除。",
            "行号贴近代码区，变更行按原始缩进左对齐。",
            "默认比较当前草稿，切到有修改可直接查看增删行。",
        ],
        en: [
            "Review the original JSON against the draft.",
            "Edit the source first, then return and scroll through the differences.",
            "12px monospace with separate insertion and deletion highlights.",
            "Line numbers sit beside left-aligned code with its original indentation.",
            "Compare the current draft or choose Changed for a ready-made diff.",
        ],
    },
    "VQ-C019": {
        zh: [
            "查看不同时间范围内的活动趋势。",
            "点击周期切换数据，悬停或使用方向键查看数值。",
            "绘图区高 250px，蓝色细线搭配渐变填充。",
            "周期栏靠右，按钮文字居中，加载及结果提示在图内双向居中。",
            "正常显示曲线。加载、空结果与报错保留周期栏和绘图区高度。",
        ],
        en: [
            "Compare activity over time.",
            "Choose a period, then hover or use arrow keys to inspect values.",
            "A 250px plot with a thin blue line and gradient fill.",
            "Periods align right with centered labels. Status content centers in the plot.",
            "Loading, empty and error replace the curve without moving the periods or resizing the plot.",
        ],
    },
    "VQ-C020": {
        zh: [
            "提示页面首次读取尚未完成。",
            "持续演示等待状态，实际页面在数据或错误到达后移除卡片。",
            "16px 圆角，主题底色和细边框，加载环双向居中。",
            "卡片和圆弧双向居中，无可见文字，状态名供读屏读取。",
            "仅用于首次加载，减少动态效果时静止，就绪后由页面内容替换。",
        ],
        en: [
            "Indicate the first page read.",
            "The demo stays pending. Real pages remove the card on success or error.",
            "A centered spinner on a themed surface with a thin border and 16px corners.",
            "Card and arc center on both axes. The name is for screen readers.",
            "Initial loading only. Reduced motion stops rotation. Content replaces the card.",
        ],
    },
    "VQ-C021": {
        zh: [
            "表示局部区域正在处理。",
            "辅助技术可读取状态，系统开启减少动态效果时停止旋转。",
            "36px 蓝色圆弧，默认每秒转一圈。",
            "圆弧在当前等待区域居中，无可见文字，读屏可获知操作名称。",
            "默认旋转，减少动态效果时静止，完成或失败后移除。",
        ],
        en: [
            "Indicate progress in one region.",
            "The status is announced to assistive technology. Reduced motion stops rotation.",
            "A 36px blue arc rotates once per second by default.",
            "Arc centered within the pending area. Its accessible name identifies the operation.",
            "The arc spins unless reduced motion is enabled. Remove it when work ends.",
        ],
    },
    "VQ-C022": {
        zh: [
            "突出保存、提交等主要操作。",
            "点击、回车或空格触发，松开后恢复常态。",
            "蓝底白字，悬停加深。高 36px，左右各 12px，圆角 8px。",
            "白字双向居中。处理中加载环原位替换文字，按钮宽度不变。",
            "悬停加深，聚焦显示轮廓，处理中和禁用时均阻止重复点击。",
        ],
        en: [
            "Highlight the primary action, such as Save.",
            "Click or press Enter or Space. Release to return to the resting state.",
            "White on blue, darker on hover. 36px tall, 12px side padding and 8px corners.",
            "The centered ring replaces the white label while preserving the button width.",
            "Hover deepens the fill. Focus shows an outline. Busy and disabled block repeat clicks.",
        ],
    },
    "VQ-C023": {
        zh: [
            "用于取消或返回等同组辅助操作。",
            "点击或按回车、空格激活。",
            "主题底色、中性文字和细边框，高 36px，左右各 12px。",
            "文字在描边内居中。处理中加载环原位替换文字，按钮宽度不变。",
            "悬停改变底色，处理中显示加载环，禁用后保持描边。",
        ],
        en: [
            "Offer a supporting action such as Cancel.",
            "Click or press Enter or Space to activate.",
            "Themed surface, neutral text and a fine border. 36px tall with 12px side padding.",
            "A ring replaces the centered label without resizing the button.",
            "Hover changes the fill. Busy adds a ring. Disabled retains the outline.",
        ],
    },
    "VQ-C024": {
        zh: [
            "提示删除、吊销等高风险操作。",
            "点击体验按下状态。真实删除需二次确认。",
            "红色文字和红色调底色，高 36px，左右各 12px。",
            "警示文字双向居中。处理中加载环原位替换文字，按钮宽度不变。",
            "正常和悬停均保留警示色，处理中与禁用时不执行操作。",
        ],
        en: [
            "Flag a destructive action such as revocation.",
            "Press to see the active state. Real deletion requires confirmation.",
            "Red text on a red tint, 36px tall with 12px side padding.",
            "A ring replaces the centered warning label without resizing the button.",
            "Warning color remains on hover. Pending and disabled states block the action.",
        ],
    },
    "VQ-C025": {
        zh: [
            "表明操作条件尚未满足。",
            "无法点击，Tab 会跳过此按钮。",
            "保留按钮尺寸，降低不透明度并显示默认光标。",
            "文字在 36px 高的按钮内居中，禁用前后位置不变。",
            "仅展示禁用态，无激活、悬停操作或键盘焦点。",
        ],
        en: [
            "Show that an action is unavailable.",
            "Clicks have no effect and Tab skips the button.",
            "Regular button dimensions with reduced opacity and the default cursor.",
            "Label centered in a 36px control. Disabling does not move it.",
            "Disabled only. No activation, hover action or keyboard focus.",
        ],
    },
    "VQ-C026": {
        zh: [
            "展示无需特别关注的分类。",
            "只读，状态由调用方传入。",
            "中性灰底，左右内边距 7px，无圆点。",
            "灰色标签文字垂直居中，左右各 7px，上下各 2px。",
            "固定展示普通分类，无选中或禁用交互。",
        ],
        en: [
            "Show a routine category.",
            "Read-only. The caller supplies the state.",
            "Neutral gray surface, 7px side padding and no dot.",
            "Gray label centered vertically, with 7px side and 2px vertical padding.",
            "Static category with no selectable or disabled behavior.",
        ],
    },
    "VQ-C027": {
        zh: [
            "突出当前启用的项目。",
            "仅显示当前状态，不切换选项。",
            "品牌色文字配蓝色调底色，圆角 6px。",
            "启用文案在标签内垂直居中，两侧等距留白。",
            "仅强调当前状态，悬停不改变选中值。",
        ],
        en: [
            "Highlight an active item.",
            "Displays the state without toggling it.",
            "Brand text on a blue tint with 6px corners.",
            "Active text centers vertically with equal side insets.",
            "Highlights the current state. Hover does not select a value.",
        ],
    },
    "VQ-C028": {
        zh: [
            "提示需要核对的状态。",
            "只读，检查操作由旁边的控件触发。",
            "琥珀色文字与底色，垂直内边距 2px。",
            "警告文字垂直居中，左侧无图标占位，左右各 7px。",
            "仅展示待检查状态，保留文字以便区分颜色。",
        ],
        en: [
            "Draw attention to a state needing review.",
            "Read-only. A separate control starts the review.",
            "Amber tones with 2px vertical padding.",
            "Warning text centers vertically with 7px side padding and no icon slot.",
            "Read-only review state, distinguished by text as well as color.",
        ],
    },
    "VQ-C029": {
        zh: [
            "标记失败或异常结果。",
            "展示失败状态，重试由独立操作触发。",
            "红色调底色和高对比文字，圆角 6px。",
            "失败文字垂直居中，标签宽度随文字伸缩。",
            "固定错误态，失败标签本身不提供重试。",
        ],
        en: [
            "Flag an unsuccessful result.",
            "Reports failure. Retry is a separate action.",
            "High-contrast text on a red tint with 6px corners.",
            "Failure text centers vertically. Width follows the label.",
            "Static failure. The tag itself has no retry action.",
        ],
    },
    "VQ-C030": {
        zh: [
            "填写单行必填名称。",
            "点击标签聚焦输入框，最多可输入 80 个字符。",
            "高 36px，左右各 12px，红星在标签左侧，提示在下方。",
            "标签、值、占位符和提示左对齐，单行文字垂直居中。",
            "校验失败时提示变红。只读可复制，禁用不能聚焦。",
        ],
        en: [
            "Enter a required single-line name.",
            "Click the label to focus the field. Type up to 80 characters.",
            "36px tall, 12px side padding, leading red asterisk and a hint below.",
            "Label, value, placeholder and hint start left. Single-line text centers vertically.",
            "Invalid highlights the hint. Read-only permits copy. Disabled prevents focus.",
        ],
    },
    "VQ-C031": {
        zh: [
            "记录多行备注。",
            "回车换行，可拖动底边调整高度。",
            "初始三行，主题边框，宽度跟随容器。",
            "文字从左上角开始，自动折行，提示紧跟文本框下缘。",
            "错误示例保留长备注和提示，只读或禁用时禁止修改。",
        ],
        en: [
            "Write multi-line notes.",
            "Enter adds a line. Drag the bottom edge to resize vertically.",
            "Three initial rows with a themed border and fluid width.",
            "Text wraps from the top left. The hint follows the lower edge.",
            "Invalid retains the long note and hint. Read-only and disabled prevent edits.",
        ],
    },
    "VQ-C032": {
        zh: [
            "输入有范围限制的次数。",
            "使用上下键按 1 递增或递减。示例合法值为 0 至 3。",
            "36px 数字框，下方标明范围。",
            "数字左对齐且垂直居中，右侧保留步进区，范围说明在下方。",
            "默认值为 1，错误样例为 4。只读和禁用时无法步进。",
        ],
        en: [
            "Enter a bounded count.",
            "Up and Down step by one. Valid example values range from 0 to 3.",
            "A 36px numeric field with the range below.",
            "Digits start left and center vertically. Steppers sit right, with the range below.",
            "Starts at 1. Invalid shows 4. Read-only and disabled prevent stepping.",
        ],
    },
    "VQ-C033": {
        zh: [
            "独立选择一个或多个环境。",
            "点击标签或按空格切换当前项，保留其他项。",
            "16px 方框，圆角 6px，选中后显示白色勾。",
            "方框在左，标签紧随其后，二者垂直居中。",
            "可同时对照勾选和未勾选，禁用时保留选择。",
        ],
        en: [
            "Select one or more environments independently.",
            "Click a label or press Space to toggle only that item.",
            "A 16px square with 6px corners and a white check when selected.",
            "Square first, then the label. Both center vertically.",
            "Checked and unchecked appear together. Disabled preserves both.",
        ],
    },
    "VQ-C034": {
        zh: [
            "从互斥状态中选择一项。",
            "点击标签或按方向键切换，原选项自动取消。",
            "16px 圆形控件，选中项带内圆。",
            "圆形标记居左，与右侧说明的垂直中线对齐。",
            "同组只有一项选中，禁用时无法更换。",
        ],
        en: [
            "Choose one mutually exclusive state.",
            "Click a label or use arrow keys to replace the current choice.",
            "A 16px circle with an inner mark when selected.",
            "The circle sits left and shares the label’s vertical center.",
            "One option is selected. Disabled prevents switching.",
        ],
    },
    "VQ-C035": {
        zh: [
            "控制即时生效的二元状态。",
            "点击或按空格切换，右侧状态文字同步更新。",
            "轨道与字号等高，宽度为高度的 2.2 倍。12px 字号下为 26.4 × 12px，白色滑块，开启时显示品牌蓝。",
            "滑块在轨道内垂直居中，状态文字在右侧同一中线上。",
            "开启时滑块靠右，关闭时靠左，禁用时位置不变。",
        ],
        en: [
            "Control an immediate on/off state.",
            "Click or press Space to toggle the switch and its status text.",
            "A 2.2em × 1em track (26.4 × 12px at 12px), with a white thumb and blue active fill.",
            "The thumb centers vertically in its track, level with the state on the right.",
            "On moves right, off moves left and disabled keeps the position.",
        ],
    },
    "VQ-C036": {
        zh: [
            "交付可复制的只读值。",
            "右侧按钮复制完整样例，成功后显示勾。失败时可手动选取。",
            "共用 8px 圆角外框，按钮与输入区用竖线分隔。",
            "值靠左且单行，右侧复制图标与文字居中，间距 6px。",
            "复制成功显示绿色勾，剪贴板不可用时在下方提示手动复制。",
        ],
        en: [
            "Provide a read-only value for copying.",
            "Copy the full sample to see a checkmark. Select the text manually if copying fails.",
            "An 8px radius surrounds both parts. A divider separates the button.",
            "Single-line value at left. Copy icon and text center at right, 6px apart.",
            "Success shows a green check. Clipboard failure offers manual copying below.",
        ],
    },
    "VQ-C037": {
        zh: [
            "在有限空间中识别记录。",
            "悬停或聚焦查看完整 UUID，业务操作保留原值。",
            "等宽显示 UUID 的最后 12 个字符。",
            "说明和等宽短码同排垂直居中，完整值显示在浮层中。",
            "默认缩写，悬停或聚焦展开完整值，失焦后收起。",
        ],
        en: [
            "Identify records in compact layouts.",
            "Hover or focus to read the full UUID. Actions keep its original value.",
            "The final 12 UUID characters appear in monospace.",
            "Label and monospace suffix share a centerline. The overlay holds the full value.",
            "Compact by default. Hover or focus shows the full value. Blur closes it.",
        ],
    },
    "VQ-C038": {
        zh: [
            "在同一类别中切换子视图。",
            "方向键移动焦点，回车或空格切换内容。",
            "横向圆角选项，以独立底色突出选中项。",
            "图标和文字整体双向居中，间隔 6px，左右各 12px，长字省略。",
            "默认弱化未选项，悬停加深，选中项使用独立底色。",
        ],
        en: [
            "Switch subviews within a category.",
            "Arrow keys move focus. Enter or Space switches content.",
            "Horizontal rounded options with a distinct selected surface.",
            "Icon and text center as a unit with a 6px gap and 12px side padding. Long text truncates.",
            "Inactive labels are muted. Hover strengthens them. The selection has its own fill.",
        ],
    },
    "VQ-C039": {
        zh: [
            "告知操作已完成。",
            "点击成功提示，确认后焦点回到入口。",
            "与等待状态保持相同的 420 × 252px 外框和 24px 内边距，超长结果可滚动。",
            "状态图形居中，标题靠左，短结果居中，长结果左对齐。",
            "成功显示绿色标记，确认后关闭并恢复焦点。",
        ],
        en: [
            "Report a completed action.",
            "Open the result and acknowledge it to return focus to the trigger.",
            "Keep the same 420 × 252px frame and 24px padding as the waiting state. Long results scroll.",
            "Centered mark, left heading and centered short result. Long results align left.",
            "Green marks success. Acknowledging closes the dialog and restores focus.",
        ],
    },
    "VQ-C040": {
        zh: [
            "解释失败原因和后续操作。",
            "点击失败提示，阅读重试建议后关闭。",
            "常规尺寸 420 × 252px，四边内边距 24px。说明省略句末句号，超长说明和详情一起滚动，操作按钮保持可见。",
            "红色图形居中，标题左对齐，单行提示居中、多行靠左。",
            "失败时保留纠正建议，确认仅关闭弹窗。",
        ],
        en: [
            "Explain a failure and how to recover.",
            "Open the failure message, review the retry guidance and dismiss.",
            "Use a 420 × 252px frame with 24px padding. Omit the final period. " +
                "Long guidance and details scroll above the actions.",
            "Red mark centered, heading left. Single lines center and wrapped text aligns left.",
            "Failure retains corrective guidance. Acknowledgement only dismisses.",
        ],
    },
    "VQ-C041": {
        zh: [
            "提供浏览器登录和本机工具入口。",
            "点击可体验按钮按下状态，不发起授权或打开本机工具。",
            "纵向间距 12px，登录为蓝色主按钮，本机工具为透明按钮。",
            "说明和报错靠左换行，两枚按钮的文字均双向居中。",
            "初始化时仅登录不可用。登录过程中，加载环原位替换登录文字，两个入口均禁用。失败显示原因。",
        ],
        en: [
            "Offer browser sign-in and local tools.",
            "Press either action to see its active state. No authorization or desktop tool starts.",
            "A vertical 12px gap separates the blue sign-in action and transparent tools action.",
            "Guidance and errors wrap left. Both button labels center on both axes.",
            "Initialization blocks sign-in. During sign-in a ring replaces the label and both actions " +
                "are disabled. Failure shows the cause.",
        ],
    },
    "VQ-C042": {
        zh: [
            "选择桌面端界面语言。",
            "打开语言菜单选择选项，演示只改变当前控件的值。",
            "本机工具显示当前语言，登录页使用圆形地球图标。",
            "语言名称在左侧垂直居中，展开箭头位于右侧。",
            "当前语言回显，展开后可选另一种语言，取消保持原值。",
        ],
        en: [
            "Choose the desktop interface language.",
            "Choose from the language menu. Only the sample value changes.",
            "Desktop tools show the active language. Sign-in uses a circular globe button.",
            "Language starts left and centers vertically, with the arrow on the right.",
            "Opening shows the current choice. Cancel keeps it.",
        ],
    },
    "VQ-C043": {
        zh: [
            "在桌面设置分区之间导航。",
            "点击连接或诊断切换选中项。",
            "透明按钮横向排列，间距 8px，选中项使用品牌浅底色。",
            "分区从左到右排列，按钮文字居中，空间不足时整项换行。",
            "高亮选中项，忙碌时保留当前分区并禁用切换。",
        ],
        en: [
            "Navigate desktop settings sections.",
            "Choose Connection or Diagnostics to update the pressed state.",
            "Ghost buttons with 8px gaps and a tinted selected surface.",
            "Sections flow from the left. Centered buttons wrap as whole items.",
            "Selection stays highlighted while busy disables switching.",
        ],
    },
    "VQ-C044": {
        zh: [
            "在安装版中填写服务端地址。",
            "编辑 URL 只改变样例草稿，不连接服务器。",
            "必填 URL 输入框占满一行，标签上方对齐，圆角 8px。",
            "标签与地址左对齐，上下间距 6px，长地址在框内横向滚动。",
            "可编辑地址，错误样例在字段下方展示格式说明。",
        ],
        en: [
            "Enter a server origin for an installed build.",
            "Edit a draft URL without contacting a server.",
            "A full-width required URL input with a label above and 8px corners.",
            "Label and URL align left with a 6px gap. Long URLs scroll horizontally.",
            "Editable URL. Invalid displays format guidance below the field.",
        ],
    },
    "VQ-C045": {
        zh: [
            "在源码版中选择本机服务。",
            "仅能选择列表内的样例地址，选择后不建立连接。",
            "原生单选下拉框，左侧红星标明必填。",
            "必填标记在标签前，当前地址靠左垂直居中，箭头靠右。",
            "有地址时可切换，空列表无可选值并显示提示。",
        ],
        en: [
            "Pick a local server in a source build.",
            "Only listed sample origins are selectable. No connection is made.",
            "A native single select with a leading required marker.",
            "Required marker first. The URL starts left and centers vertically. Arrow at right.",
            "Switch among available addresses. An empty list displays a message.",
        ],
    },
    "VQ-C046": {
        zh: [
            "核对本机运行环境的诊断值。",
            "可选取文本。示例使用固定值，不读取本机信息。",
            "字段和值两端对齐，值使用等宽字体，行间有细分隔线。",
            "标签靠左，等宽值靠右侧排列，长值可在字符间换行。",
            "加载中显示圆环，无数据展示空提示，失败时可重试。",
        ],
        en: [
            "Inspect desktop runtime details.",
            "Select the sample text. The preview reads no device information.",
            "Labels and monospace values align at opposite edges with thin row dividers.",
            "Keys align left. Monospace values sit at the right and may break within words.",
            "Loading shows a ring. No data shows a message. Errors allow retry.",
        ],
    },
    "VQ-C047": {
        zh: [
            "标出当前页面层级。",
            "点击上级链接返回对应分区，末项表示当前位置。",
            "首页图标、分隔箭头与当前项使用不同颜色。",
            "从左向右排列，图标与文字垂直居中，层级间隔 6px，可换行。",
            "默认展示多级路径，单项仅显示当前位置。",
        ],
        en: [
            "Show the current page hierarchy.",
            "Follow a parent link. The last item indicates the current page.",
            "Home icon, chevrons and highlighted current item.",
            "Left to right, vertically centered, 6px gaps with wrapping.",
            "Compare a trail with a single current item.",
        ],
    },
    "VQ-C048": {
        zh: [
            "通过图标识别一级分区。",
            "方向键移动，回车或空格激活。",
            "16px 图标配 2px 选中线，项间 32px。",
            "图文间距 6px，整体居中，首项左侧无留白。",
            "悬停加深，选中项有底线，移动焦点不切换。",
        ],
        en: [
            "Identify top-level views by icon.",
            "Arrows move. Enter or Space activates.",
            "16px icons, 2px selection line and 32px gaps.",
            "Center each icon and label with a 6px gap. No leading inset.",
            "Hover darkens. The underline stays selected independently of focus.",
        ],
    },
    "VQ-C049": {
        zh: [
            "在网格中切换账号等平级对象。",
            "选择一项查看面板，悬停文字查看提示。",
            "1px 网格间隔，8px 外圆角。",
            "图标与文字相隔 8px，整体居中，长名称单行省略。",
            "选中项有浅底，键盘聚焦显示内轮廓。",
        ],
        en: [
            "Switch peer records such as accounts.",
            "Select a cell to show its panel. Hover a label for its tooltip.",
            "1px gutters and 8px outer corners.",
            "Icon and label center with an 8px gap. Long names truncate.",
            "Selection adds a tint. Keyboard focus draws an inset outline.",
        ],
    },
    "VQ-C050": {
        zh: [
            "将局部操作放在页签旁。",
            "选择详情后点击回到概览。",
            "复用默认页签和次要按钮，横向间距 16px。",
            "页签靠左，操作靠右，文字各自居中，不足时换行。",
            "概览中按钮禁用，详情中可用。",
        ],
        en: [
            "Pair tabs with a local action.",
            "Choose Details, then reset to Overview.",
            "Default tabs and secondary button with a 16px horizontal gap.",
            "Tabs left, actions right. Center labels and wrap when needed.",
            "The reset button is disabled on Overview and enabled on Details.",
        ],
    },
    "VQ-C051": {
        zh: [
            "在窄区域保留多项页签。",
            "横向滚动或按 End 移动到末项，回车激活。",
            "下划线样式，示例最大宽度 320px。",
            "单行不压缩，图文居中，超出部分在页签栏内滚动。",
            "首尾项随滚动进入视野，激活项保留底线。",
        ],
        en: [
            "Keep many tabs within a narrow area.",
            "Scroll or press End to reach the last tab, then Enter.",
            "Line tabs within a 320px example.",
            "No shrinking or wrapping. Center content and scroll horizontally.",
            "Scrolling reveals edge items. The active tab retains its line.",
        ],
    },
    "VQ-C052": {
        zh: [
            "解释读取失败并提供恢复操作。",
            "点击重试后显示完成提示。",
            "使用警报区域和次要按钮。",
            "错误靠左换行，按钮紧随原因，按钮文字居中。",
            "失败展示错误，重试成功后替换为行内结果。",
        ],
        en: [
            "Explain a failed read and offer recovery.",
            "Retry to display completion.",
            "Alert region with a secondary action.",
            "Error wraps from the left. The centered button follows it.",
            "Retry replaces the alert with an inline result.",
        ],
    },
    "VQ-C053": {
        zh: [
            "在当前位置反馈操作结果。",
            "切换默认与报错对比两种提示。",
            "使用状态文字或带背景的警报。",
            "文字从左侧起排，超出宽度换行。",
            "成功以状态播报，失败使用警报。",
        ],
        en: [
            "Report an outcome in place.",
            "Switch between default and error.",
            "Status text or tinted alert.",
            "Left aligned. Wrap at the container edge.",
            "Success announces status. Failure uses an alert.",
        ],
    },
    "VQ-C054": {
        zh: [
            "在本机选择多个文件。",
            "打开文件选择器，可替换选择，不上传文件。",
            "原生文件选择器保留表单边框，按钮和提示随示例语言切换。",
            "按钮在左，文件名同排，字段说明在下方左对齐。",
            "初始未选，选中显示名称或数量，错误显示提示，禁用阻止选择。",
        ],
        en: [
            "Choose multiple local files.",
            "Open the picker to replace the selection. No upload occurs.",
            "Native file picker with localized button and file labels.",
            "Button first, names beside it. Hint below at left.",
            "Compare empty, selected, invalid and disabled.",
        ],
    },
    "VQ-C055": {
        zh: [
            "组合筛选菜单与重置按钮。",
            "打开筛选并选择状态，点击「查看全部」清除。",
            "两级菜单使用不透明主题背景。",
            "筛选按钮左右各留 12px，与排序和下载一致。菜单文字靠左，展开箭头靠右。",
            "在菜单内标记当前条件。仅在无匹配时显示空提示。",
        ],
        en: [
            "Combine filtering and reset.",
            "Pick a status and reset with All.",
            "Two levels with opaque menu surfaces.",
            "Filter, Sort and Download use 12px side padding. Menu text starts left with arrows at right.",
            "Show the selection inside the menu. Only show a separate message for no matches.",
        ],
    },
    "VQ-C056": {
        zh: [
            "在网页中查看 AI 对话。",
            "编辑草稿并模拟发送。样例不连接模型。",
            "含消息区、三行输入区和纯图标工具栏。",
            "用户消息靠右，AI 回复靠左，工具栏图标垂直居中。",
            "可对比加载、空会话、生成过程和读取失败。",
        ],
        en: [
            "Preview an AI conversation on the Web.",
            "Edit a draft and simulate sending locally.",
            "Transcript, three-row composer and icon-only actions.",
            "User right, assistant left. Toolbar icons are vertically centered.",
            "Compare loading, empty history, streaming and read failure.",
        ],
    },
    "VQ-C057": {
        zh: [
            "标识发起提问的员工。",
            "可选择消息文字，悬停头像查看姓名。",
            "蓝色气泡和 32px 头像。",
            "气泡整体靠右，姓名右对齐，气泡内文字靠左并换行。",
            "已发送的消息只读，保留原始换行。",
        ],
        en: [
            "Identify the person who asked a question.",
            "Select the message or hover the avatar.",
            "Blue bubble and 32px avatar.",
            "Bubble and name sit right. Body text wraps from the left.",
            "Sent text is read-only and preserves line breaks.",
        ],
    },
    "VQ-C058": {
        zh: [
            "展示 AI 的回答。",
            "选择文字，切换状态查看生成过程。",
            "机器人头像、名称和 Markdown 正文。",
            "头像居左且顶对齐，正文从名称下方左对齐。",
            "等待显示加载环，生成中显示光标，完成排版，失败显示警报。",
        ],
        en: [
            "Show the assistant’s reply.",
            "Select text or switch generation states.",
            "Bot icon, name and Markdown body.",
            "Avatar top left. Text starts below the name.",
            "Wait with a ring, stream with a caret, then show formatted text or an alert.",
        ],
    },
    "VQ-C059": {
        zh: [
            "输入网页端 AI 草稿。",
            "填写文字或添加文本文件，点击发送仅做本地演示。",
            "输入区圆角 10px，默认三行，最多 8000 字符。",
            "文字从左上起排，行高 20px，附件靠左，操作靠右。",
            "空草稿禁用发送，处理中锁定，失败保留草稿。",
        ],
        en: [
            "Compose a Web AI draft.",
            "Enter text or attach a text file. Simulate sending locally.",
            "10px corners, three initial rows and an 8,000-character limit.",
            "Text top left, 20px line height. Attachments left and actions right.",
            "Empty disables send. Busy locks controls. Failure keeps the draft.",
        ],
    },
    "VQ-C060": {
        zh: [
            "在网页对话中添加文件。",
            "选择非空 TXT、Markdown 或 CSV，不上传。",
            "透明按钮只显示回形针图标。",
            "图标居中，悬停或聚焦查看附件要求。",
            "可用时选择，禁用时锁定，不支持的文件显示错误。",
        ],
        en: [
            "Add files to a Web conversation.",
            "Choose a nonempty TXT, Markdown or CSV file locally.",
            "Transparent button with a paperclip icon.",
            "Centered icon. Hover or focus for file requirements.",
            "Enabled, disabled or invalid file alert.",
        ],
    },
    "VQ-C061": {
        zh: [
            "审阅待发送的附件。",
            "展开列表或逐个移除，悬停查看完整文件名。",
            "紧凑模式先展示两个文件。",
            "名称靠左截断，大小保持单行，移除按钮靠后。",
            "默认可展开，空列表提示无附件，禁用时禁止移除。",
        ],
        en: [
            "Review pending attachments.",
            "Expand, remove or hover for full filenames.",
            "Two initial items in compact mode.",
            "Truncated name left, single-line size and trailing remove action.",
            "Expandable list, empty message or disabled removal.",
        ],
    },
    "VQ-C062": {
        zh: [
            "决定执行后的跟进方式。",
            "切换自动、委派或仅主会话。",
            "下拉按钮用图标表示当前跟进方式。",
            "图标居中，展开菜单查看完整选项。",
            "悬停或聚焦查看当前模式，禁用时无法更改。",
        ],
        en: [
            "Choose how to follow up on a run.",
            "Select automatic, delegated or main conversation only.",
            "The dropdown icon shows the selected follow-up mode.",
            "Centered icon. Open the menu for full option names.",
            "Hover or focus to check the mode. Disabled prevents changes.",
        ],
    },
    "VQ-C063": {
        zh: [
            "提交网页端的 AI 草稿。",
            "点击模拟发送，不创建对话记录。",
            "纸飞机图标配蓝色按钮。",
            "纸飞机图标居中，悬停或聚焦显示发送提示。",
            "可用、悬停和禁用，禁用时透明度降低。",
        ],
        en: [
            "Submit a Web AI draft.",
            "Simulate sending without saving a conversation.",
            "Paper plane on a blue button.",
            "Centered icon. Hover or focus for the Send hint.",
            "Ready, hovered or dimmed and disabled.",
        ],
    },
    "VQ-C064": {
        zh: [
            "核对随消息附带的上下文。",
            "展开或收起字段详情。",
            "摘要配图标，详情区最高 96px。",
            "标题与副标题左对齐，展开按钮在右，详情按键值两列排列。",
            "默认折叠，展开保留摘要，长内容局部滚动。",
        ],
        en: [
            "Inspect the context attached to a message.",
            "Expand or hide details.",
            "Icon summary and a detail area up to 96px high.",
            "Title and subtitle left, toggle right. Key and value columns below.",
            "Collapsed initially. Expanded detail scrolls under the summary.",
        ],
    },
    "VQ-C065": {
        zh: [
            "跟踪 AI 调用工具的步骤。",
            "点击步骤标题折叠或展开摘要。",
            "16px 图标位，状态与名称并列。",
            "步骤名和状态沿基线对齐，详情在下一行左对齐。",
            "运行中旋转，成功显示勾，失败显示叉号与原因。",
        ],
        en: [
            "Track an AI tool step.",
            "Toggle the heading to reveal or hide its summary.",
            "16px symbol slot next to name and status.",
            "Name and status share a baseline. Details align left below.",
            "Running spins, success checks and failure shows a cross with a cause.",
        ],
    },
    "VQ-C066": {
        zh: [
            "在确认前核对执行内容。",
            "确认仅更改预览，可恢复样例。",
            "有边框的提议卡片，底部使用透明操作。",
            "字段和值从左排列，长内容换行，确认按钮靠右。",
            "待确认、禁用和模拟确认完成，均不创建真实任务。",
        ],
        en: [
            "Review an action before confirmation.",
            "Confirm locally or restore the example.",
            "Bordered proposal with a ghost action.",
            "Fields start left and wrap. Confirmation aligns right.",
            "Pending, disabled or simulated confirmation without creating a run.",
        ],
    },
    "VQ-C067": {
        zh: [
            "保留已完成操作的标识和版本。",
            "可选择文字，不能再次提交。",
            "只读回执卡片，标题加粗。",
            "标题和标识左对齐，版本跟随标识，长值可换行。",
            "仅展示已保存结果，待确认内容使用提议卡片。",
        ],
        en: [
            "Keep the saved identity and revision.",
            "Select the text without resubmitting.",
            "Read-only card with a bold title.",
            "Title and ID left. Revision follows and long values wrap.",
            "Completed result only. Pending actions use proposals.",
        ],
    },
    "VQ-C068": {
        zh: [
            "在桌面端查看 AI 对话。",
            "输入草稿并模拟操作，不调用宿主。",
            "消息区、四行输入区与图标操作。",
            "用户气泡靠右，AI 回答靠左，图标在按钮内居中。",
            "切换加载、空记录、生成中或读取失败，失败可重试。",
        ],
        en: [
            "Inspect the desktop conversation.",
            "Draft and simulate locally without host calls.",
            "Transcript, four-row composer and icon actions.",
            "User right, assistant left. Icons center in buttons.",
            "Loading, empty, streaming or failed history with retry.",
        ],
    },
    "VQ-C069": {
        zh: [
            "编辑桌面端消息。",
            "输入多行文字或选择文本附件，发送只做演示。",
            "四行文本框、跟进菜单和发送图标。",
            "草稿从左上开始，附件在输入区下方，操作组靠右。",
            "空草稿不可发送，处理中禁用，报错保留文字。",
        ],
        en: [
            "Edit a desktop message.",
            "Enter multiple lines or attach text and simulate sending.",
            "Four rows, follow-up menu and send icon.",
            "Draft starts top left. Files below, actions at right.",
            "Blank disables send, busy locks input and errors preserve text.",
        ],
    },
    "VQ-C070": {
        zh: [
            "向桌面端草稿添加附件。",
            "点击图标选择文本文件，文件仅暂存在示例中。",
            "透明回形针图标按钮。",
            "图标在按钮内双向居中，名称由提示和辅助标签提供。",
            "禁用时无法选择，文件无效时显示警报。",
        ],
        en: [
            "Attach a file to the desktop draft.",
            "Choose a text file for this sample only.",
            "Transparent paperclip button.",
            "Centered icon with tooltip and accessible name.",
            "Disabled prevents selection. Invalid files raise an alert.",
        ],
    },
    "VQ-C071": {
        zh: [
            "通过图标发送桌面端草稿。",
            "点击模拟发送，不产生对话记录。",
            "蓝底白色纸飞机图标。",
            "16px 图标双向居中，无可见文字，读屏名称为发送。",
            "按下时高亮，禁用时降低透明度且无法提交。",
        ],
        en: [
            "Send a desktop draft with an icon.",
            "Simulate sending without saving a turn.",
            "White paper plane on blue.",
            "Centered 16px glyph with Send as its accessible name.",
            "Press to highlight the button. Disabled dims and prevents submission.",
        ],
    },
} as const satisfies Record<`VQ-C${number}`, Definition>;
