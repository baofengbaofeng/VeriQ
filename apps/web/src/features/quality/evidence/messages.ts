export const qualityEvidenceMessages = {
    "Enable connection hint": ["勾选后可使用此连接采集证据。", "Allow evidence collection through this connection."],
    "Source captured": ["已采集", "Captured"],
    "Waiting for source evidence": ["等待采集", "Waiting for capture"],
    "Source capture failed": ["采集失败，请检查证据连接", "Capture failed. Check the evidence connection"],
    "Partial log results": ["日志不完整", "Partial log results"],
    "Test data sensitivity": ["测试数据敏感性", "Test data sensitivity"],
    "Manage test data sensitivity in the Web console": [
        "请前往网页版的工作区设置，在证据源中管理测试数据敏感性。",
        "Manage test data sensitivity under Evidence sources in the Web console’s Workspace settings.",
    ],
    "Test data contains sensitive information": ["测试数据包含敏感信息", "Test data contains sensitive information"],
    "Test evidence raw warning": [
        "默认不勾选。Playwright 在测试成功和失败时都会保留 Trace，截图等证据保留原始业务内容。T" +
            "race 可能包含页面文字、表单输入、网络请求和响应。可下载证据的成员可能看到这些内容，文" +
            "件也会占用更多存储空间。系统可按授权查询数据库验证业务状态。启用 AI 分析后，选" +
            "取的证据可能发送给工作区配置的模型提供方，请确认符合组织的数据安全要求。",
        "Off by default. Playwright retains a trace for passing and failing tests. " +
            "Screenshots and other evidence preserve business data. " +
            "Traces may include page text, form input, network requests and responses. " +
            "Members who can download evidence may see this information. Files also use more storage. " +
            "Authorized database checks may verify business state. " +
            "AI analysis may send selected evidence to the workspace model provider. " +
            "Check your organization’s data policy.",
    ],
    "Test evidence sensitive guidance": [
        "使用真实姓名、联系方式、订单或财务数据时请勾选。系统将对执行结果脱敏，并" +
            "停止采集可能暴露原文的 Trace、截图、视频和下载文件。任务执行时或当前工作区启用保护时，系" +
            "统禁止查询业务数据库进行错误定位，也不会在 AI、Agent、技能或报告分析中使用历史数据库证据。" +
            "部分问题将无法进行数据层验证。两种模式均保护托管凭证和密钥，请勿将密钥直接写在用例中。",
        "Enable this for real names, contact details, orders or financial data. " +
            "Results are redacted and raw traces, screenshots, videos and downloads are suppressed. " +
            "When protection applies to the original attempt or the current workspace, database " +
            "diagnostics are blocked. AI, Agent, skills and reports cannot use earlier database " +
            "evidence. Some findings may remain unverified. Both modes protect managed credentials and " +
            "keys. Never enter secrets directly in test cases.",
    ],
    "Test evidence policy scope": [
        "勾选后立即保存，取消勾选需再次确认。设置对新领取的执行任务和新签发的离线包生效。已" +
            "开始的任务、已签发的离线包和历史证据不会改变。",
        "Checking the box saves immediately. Clearing it requires confirmation. " +
            "Changes apply to new attempts and newly issued offline packages. " +
            "Active attempts, existing offline packages and historical evidence are unchanged.",
    ],
    "Disable sensitive data protection?": ["确认取消敏感数据保护？", "Disable sensitive data protection?"],
    "Confirm raw test evidence": [
        "新任务和新签发的离线包将保留 Playwright Trace 和原始业务证据。有" +
            "下载权限的成员可能看到表单输入、页面内容和网络响应。请确认测试数据不含敏感信息。托" +
            "管凭证和密钥仍受保护。",
        "New attempts and newly issued offline packages will retain Playwright traces and original " +
            "business evidence. Members with download access may see form input, page content and " +
            "network responses. Confirm the test data is safe to share. " +
            "Managed credentials and keys remain protected.",
    ],
    "Disable protection": ["确认取消保护", "Disable protection"],
    "Test evidence policy saved": ["测试数据敏感性设置已保存", "Test data sensitivity saved"],
    "Database evidence details": ["数据证据详情", "Database evidence details"],
    "Evidence rows": ["证据数据行", "Evidence rows"],
    "No database evidence recorded.": ["暂无数据证据", "No database evidence recorded."],
    "No matching evidence rows.": ["没有匹配的证据行。", "No matching evidence rows."],
    "The recorded result was truncated.": ["记录的结果已截断。", "The recorded result was truncated."],
    "Snapshot ID": ["快照 ID", "Snapshot ID"],
    "Evidence confirmed": ["符合预期", "Confirmed"],
    "Evidence mismatch": ["与预期不一致", "Mismatch"],
    "Evidence insufficient": ["证据不足", "Insufficient"],
    "Evidence observed": ["数据库观测", "Observed"],
    "Verification result": ["验证结果", "Verification result"],
    "Evidence object": ["证据对象", "Evidence object"],
    "Attempt ID": ["尝试 ID", "Attempt ID"],
    "Request time": ["请求时间", "Request time"],
    "Evidence time": ["取证时间", "Evidence time"],
    Execute: ["执行", "Execute"],
    "Select a target and a rule to record a new evidence snapshot.": [
        "选择核验目标和核验规则，执行后将生成新的证据快照。",
        "Select a target and a rule to record a new evidence snapshot.",
    ],
    "Verify database state": ["核验数据库状态", "Verify database state"],
    "Choose a named check or an approved observation.": [
        "选择一项已配置的核验规则或已批准的观测。",
        "Choose a named check or an approved observation.",
    ],
    "Verification rule": ["核验规则", "Verification rule"],
    "Each target lists the connection name, attempt ID and table name.": [
        "每行依次显示连接名称、尝试 ID 和数据库表名。",
        "Each target lists the connection name, attempt ID and table name.",
    ],
    "Verification target": ["核验目标", "Verification target"],
    "Database observation": ["数据库观测", "Database observation"],
    "Insufficient database evidence": ["证据不足", "Insufficient database evidence"],
    "Expected value differs": ["与预期不一致", "Expected value differs"],
    "Expected value confirmed": ["符合预期", "Expected value confirmed"],
    "Database evidence": ["数据库证据", "Database evidence"],
    "Workspace environment not found": ["未找到工作区环境", "Workspace environment not found"],
    "Invalid database evidence policy": ["数据库证据策略无效", "Invalid database evidence policy"],
    "Cannot read the configured database": ["无法读取已配置的数据库", "Cannot read the configured database"],
    "Allow observations of the approved fields without applying a rule.": [
        "允许读取已批准的字段并记录观测结果。",
        "Allow observations of the approved fields without applying a rule.",
    ],
    "Allow read-only exploration": ["允许只读探索", "Allow read-only exploration"],
    "Evidence object count": ["证据对象数量", "Evidence object count"],
    "Double-click a cell to edit the object, or select its rule count to manage verification rules.": [
        "双击单元格可编辑对象，点击规则数量可管理验证规则。",
        "Double-click a cell to edit the object, or select its rule count to manage verification rules.",
    ],
    "Evidence objects": ["证据对象", "Evidence objects"],
    "Verification rules": ["验证规则", "Verification rules"],
    "Save verification rule": ["保存验证规则", "Save verification rule"],
    "Save evidence object": ["保存证据对象", "Save evidence object"],
    "Choose the fields available as evidence for this object.": [
        "配置可用于取证的字段范围。",
        "Choose the fields available as evidence for this object.",
    ],
    "Remove {{name}} and its verification rules from this connection?": [
        "从此连接移除“{{name}}”及其全部验证规则？",
        "Remove {{name}} and its verification rules from this connection?",
    ],
    "Manage the verification rules for {{name}}.": [
        "在末行添加“{{name}}”的规则，双击已有规则的任一数据单元格即可编辑。",
        "Add a rule for {{name}} in the last row, or double-click any data cell to edit an existing rule.",
    ],
    "Add at least one evidence object.": ["请至少添加一个证据对象。", "Add at least one evidence object."],
    "No evidence objects.": ["暂无证据对象", "No evidence objects."],
    "Verification rules for {{name}}": ["查看“{{name}}”的验证规则", "Verification rules for {{name}}"],
    "This object already exists.": ["该证据对象已存在。", "This object already exists."],
    "Enter up to 32 distinct returned fields.": [
        "请填写至多 32 个互不重复的返回字段。",
        "Enter up to 32 distinct returned fields.",
    ],
    "Choose distinct masked fields from the returned fields.": [
        "脱敏字段须来自返回字段，且不能重复。",
        "Choose distinct masked fields from the returned fields.",
    ],
    "Keep fields used by verification rules available and unmasked.": [
        "请保留现有规则使用的字段，并保持这些字段未脱敏。",
        "Keep fields used by verification rules available and unmasked.",
    ],
    "This rule name already exists.": ["此连接中已有同名规则。", "This rule name already exists."],
    "Add verification rule": ["添加验证规则", "Add verification rule"],
    "Remove rule": ["移除规则", "Remove rule"],
    "Add evidence object": ["添加证据对象", "Add evidence object"],
    "Remove object": ["移除对象", "Remove object"],
    "Choose the workspace environment whose Runs may use this source.": [
        "选择可在运行中使用此来源的工作区环境。",
        "Choose the workspace environment whose Runs may use this source.",
    ],
    "Enter the schema containing the approved objects.": [
        "填写包含已批准对象的数据库模式。",
        "Enter the schema containing the approved objects.",
    ],
    "Database schema": ["数据库模式", "Database schema"],
    "Enter the replica set name if configured.": [
        "使用副本集时，填写其名称。",
        "Enter the replica set name if configured.",
    ],
    "Replica set": ["副本集", "Replica set"],
    "Enter the MongoDB authentication database if required.": [
        "如果需要，填写 MongoDB 认证数据库名。",
        "Enter the MongoDB authentication database if required.",
    ],
    "Authentication database": ["认证数据库", "Authentication database"],
    "Use a dedicated account with read-only access.": [
        "填写具有只读权限的专用账号。",
        "Use a dedicated account with read-only access.",
    ],
    "Database password": ["数据库密码", "Database password"],
    "Database username": ["数据库用户名", "Database username"],
    "Enter the database name or Oracle service.": [
        "填写数据库名称或 Oracle 服务名。",
        "Enter the database name or Oracle service.",
    ],
    "Database or service name": ["数据库或服务名称", "Database or service name"],
    "Database port": ["数据库端口", "Database port"],
    "Enter the hostname or IP address reachable from VeriQ.": [
        "填写 VeriQ 服务可访问的主机名或 IP 地址。",
        "Enter the hostname or IP address reachable from VeriQ.",
    ],
    "Database host": ["数据库主机", "Database host"],
    "Choose the engine used by the evidence source.": [
        "选择此证据来源使用的数据库引擎。",
        "Choose the engine used by the evidence source.",
    ],
    "Database engine": ["数据库引擎", "Database engine"],
    "Expected value": ["预期值", "Expected value"],
    "Rule field": ["规则字段", "Rule field"],
    "Rule object": ["规则对象", "Rule object"],
    "Rule name": ["规则名称", "Rule name"],
    "Enter the exact tenant value for this object.": [
        "填写该对象对应的确切租户值。",
        "Enter the exact tenant value for this object.",
    ],
    "Tenant value": ["租户值", "Tenant value"],
    "Set both tenant fields to restrict every read to one tenant.": [
        "同时填写租户字段和租户值，可将每次读取限定在一个租户内。",
        "Set both tenant fields to restrict every read to one tenant.",
    ],
    "Tenant field": ["租户字段", "Tenant field"],
    "List returned fields whose values must be hidden.": [
        "填写返回字段中需要隐藏值的字段名。",
        "List returned fields whose values must be hidden.",
    ],
    "Masked fields": ["脱敏字段", "Masked fields"],
    "Separate approved field names with commas.": [
        "填写允许返回的字段名，用英文逗号分隔。",
        "Separate approved field names with commas.",
    ],
    "Returned fields": ["返回字段", "Returned fields"],
    "Enter the field used to match the execution identifier.": [
        "填写与该次执行的标识或冻结输入匹配的字段名。",
        "Enter the field used to match the execution identifier.",
    ],
    "Correlation field": ["关联字段", "Correlation field"],
    "Enter one exact table or collection name.": [
        "填写一个完整的表名或集合名。",
        "Enter one exact table or collection name.",
    ],
    "Table or collection": ["表或集合", "Table or collection"],
    "Configure read-only evidence for one environment.": [
        "配置一个环境的只读数据库证据来源。",
        "Configure read-only evidence for one environment.",
    ],
    "Database endpoint": ["数据库地址", "Database endpoint"],
    "Search database connections": ["搜索数据库连接", "Search database connections"],
    "Add database connection": ["添加数据库连接", "Add database connection"],
    "Database connections": ["数据库连接", "Database connections"],
    "Database connection": ["数据库连接", "Database connection"],
    "Evidence sources": ["证据来源", "Evidence sources"],
    "Log connections": ["日志连接", "Log connections"],
    "Git repositories": ["Git 仓库", "Git repositories"],
    "Add log connection": ["添加日志连接", "Add log connection"],
    "Add Git repository": ["添加 Git 仓库", "Add Git repository"],
    "Edit evidence connection": ["编辑证据连接", "Edit evidence connection"],
    "Edit connection {{name}}": ["编辑连接 {{name}}", "Edit connection {{name}}"],
    "Test connection": ["测试连接", "Test connection"],
    "Test connection {{name}}": ["测试连接 {{name}}", "Test connection {{name}}"],
    "Cannot read the configured log source": ["无法读取已配置的日志来源", "Cannot read the configured log source"],
    "Git evidence is unavailable": ["无法读取 Git 仓库证据", "Git evidence is unavailable"],
    "Connection credential unavailable": ["连接凭据不可用", "Connection credential unavailable"],
    "Connection changed during the operation": [
        "连接配置已变更，请重新测试",
        "Connection changed during the operation",
    ],
    "Check EVIDENCE_TARGET_CONFIG_INVALID": [
        "服务端的证据来源授权配置不完整。请管理员检查 VERIQ_EVIDENCE_TARGETS 的格式、主机指纹文件和证书路径",
        "The target configuration is invalid. Ask an administrator to check " +
            "VERIQ_EVIDENCE_TARGETS, known hosts and certificate paths",
    ],
    "Check EVIDENCE_DATABASE_DRIVER_MISSING": [
        "当前服务未包含此数据库驱动。请管理员部署支持该数据库引擎的服务版本",
        "The database driver is missing. Ask an administrator to deploy a server build that supports this engine",
    ],
    "Check EVIDENCE_SSH_MISSING": [
        "服务端找不到 SSH 客户端。请管理员检查 SSH 客户端的安装和可执行路径",
        "SSH client not found. Ask an administrator to check the SSH installation and executable path on the server",
    ],
    "Check EVIDENCE_SSH_CONNECT_FAILED": [
        "SSH 会话失败。请核对主机、端口、用户名、私钥和主机指纹",
        "The SSH session failed. Check the host, port, username, private key and host key",
    ],
    "Check EVIDENCE_SSH_READ_FAILED": [
        "远程日志读取命令失败。请检查日志路径、读取权限及远程主机上的 tail 命令",
        "The remote log command failed. Check the log path, read permissions and availability of " +
            "tail on the remote host",
    ],
    "Check EVIDENCE_CONNECTION_DISABLED": [
        "该连接已停用，未发起测试。请编辑连接，核对目标和凭据，勾选“启用连接”并保存后重试",
        "This connection is disabled. No test ran. Edit the connection, verify its settings, " +
            "select “Enable connection”, save and retry",
    ],
    "Check TARGET": ["请检查当前工作区的访问权限和本地文件路径", "Check workspace permissions and the local file path"],
    "Check EVIDENCE_ENVIRONMENT_UNAVAILABLE": [
        "关联环境已归档或不存在。请编辑连接，选择当前工作区的可用环境后保存",
        "The linked environment is archived or missing. Edit the connection and select an active workspace environment",
    ],
    "Check EVIDENCE_CREDENTIAL_MISMATCH": [
        "保存的凭据与认证方式不匹配。请编辑连接，核对认证方式并重新保存凭据",
        "The saved credential does not match the authentication method. " +
            "Edit the connection and save the correct credential",
    ],
    "Check VAULT_UNAVAILABLE": [
        "服务无法读取已保存的凭据。请管理员检查密钥配置，必要时重新保存凭据",
        "VeriQ could not read the saved credential. Ask an administrator to check the encryption " +
            "key and save the credential again if needed",
    ],
    "Check EVIDENCE_CHECK_TIMEOUT": [
        "连接检查超时。请确认服务端能访问目标，检查网络和目标负载后重试",
        "The check timed out. Verify access from the VeriQ server and check the target’s load before retrying",
    ],
    "Check EVIDENCE_SOURCE_LIMIT": [
        "证据来源返回的数据超过限制。请缩小查询范围或减少返回内容后重试",
        "The response exceeded the size limit. Narrow the query or reduce the response size and retry",
    ],
    "Check EVIDENCE_LOG_NOT_FOUND": [
        "服务端找不到日志文件。请核对绝对路径，确认日志目录已挂载且文件未被轮转移走",
        "Log file not found on the server. Check the absolute path, directory mount and log rotation",
    ],
    "Check EVIDENCE_LOG_ACCESS_DENIED": [
        "服务端无权读取日志。请检查服务账号对目录的访问权限和文件的读取权限",
        "Log access denied. Check directory access and file read permissions for the service account",
    ],
    "Check EVIDENCE_LOG_INVALID_FILE": [
        "日志路径未指向可直接读取的普通文件。请使用真实绝对路径，避开目录和符号链接",
        "The log path must point directly to a regular file. Use an absolute path without symlinks",
    ],
    "Check EVIDENCE_SEARCH_AUTH_FAILED": [
        "Elasticsearch 拒绝认证（HTTP 401）。请核对认证方式，更新 API 密钥或用户名和密码",
        "Elasticsearch rejected authentication (HTTP 401). " +
            "Check the authentication method and update the API key or sign-in credentials",
    ],
    "Check EVIDENCE_SEARCH_ACCESS_DENIED": [
        "Elasticsearch 拒绝查询（HTTP 403）。请检查账号或 API 密钥对指定索引的读取权限",
        "Elasticsearch denied the query (HTTP 403). Check index read permissions for the account or API key",
    ],
    "Check EVIDENCE_SEARCH_NOT_FOUND": [
        "Elasticsearch 找不到索引或查询地址（HTTP 404）。请核对服务地址和索引名称",
        "Elasticsearch could not find the index or search endpoint (HTTP 404). Check the URL and index names",
    ],
    "Check EVIDENCE_SEARCH_RATE_LIMITED": [
        "Elasticsearch 已限流（HTTP 429）。请降低查询频率，稍后重试",
        "Elasticsearch limited requests (HTTP 429). Reduce the request rate and try later",
    ],
    "Check EVIDENCE_SEARCH_SERVER_ERROR": [
        "Elasticsearch 或网关返回服务异常（HTTP 5xx）。请检查集群健康状态和网关日志",
        "Elasticsearch or its gateway returned HTTP 5xx. Check cluster health and gateway logs",
    ],
    "Check EVIDENCE_SEARCH_CA_INVALID": [
        "无法读取或解析 Elasticsearch 的 CA 证书。请管理员检查证书路径、权限和 PEM 格式",
        "Cannot load the Elasticsearch CA certificate. Check its location, permissions and PEM format",
    ],
    "Check EVIDENCE_SEARCH_CONNECT_FAILED": [
        "无法与 Elasticsearch 建立 HTTPS 连接。请检查域名解析、端口、网络和证书链",
        "Could not connect to Elasticsearch over HTTPS. Check DNS, port, network access and the certificate chain",
    ],
    "Check EVIDENCE_SEARCH_SHARD_FAILED": [
        "Elasticsearch 查询存在失败的分片。请检查索引和分片健康状态后重试",
        "One or more Elasticsearch shards failed. Check index and shard health before retrying",
    ],
    "Check EVIDENCE_DATABASE_TLS": [
        "数据库 TLS 握手失败。请核对服务端证书和连接加密配置",
        "Database TLS handshake failed. Check the server certificate and TLS settings",
    ],
    "Check EVIDENCE_DATABASE_REFUSED": [
        "数据库拒绝建立连接。请确认服务已启动，并核对监听地址和端口",
        "The database refused the connection. Verify that the service is running and listening on " +
            "the configured host and port",
    ],
    "Check EVIDENCE_DATABASE_NOT_FOUND": [
        "数据库不存在。请核对数据库名称及目标实例",
        "Database not found. Check the database name and target instance",
    ],
    "Check EVIDENCE_DATABASE_ACCESS_DENIED": [
        "数据库拒绝访问。请核对只读账号对目标数据库的连接和查询权限",
        "Database access denied. Check the read-only account’s connection and query permissions",
    ],
    "Check EVIDENCE_DATABASE_AUTH_FAILED": [
        "数据库身份验证失败。请核对用户名，重新保存密码后重试",
        "Database authentication failed. Verify the username, save the password again and retry",
    ],
    "Check source LOCAL": [
        "服务端无法读取本地日志。请检查文件路径、挂载状态和服务账号权限",
        "Cannot read the local log. Check the path, mount and service account permissions",
    ],
    "Check source SSH": [
        "无法通过 SSH 读取日志。请核对主机、端口、私钥、主机指纹和远程文件读取权限",
        "Cannot read logs over SSH. Check the host, port, private key, host key and remote file permissions",
    ],
    "Check source ELK": [
        "未获得有效的 Elasticsearch 查询结果。请检查服务地址、索引和返回格式",
        "Invalid Elasticsearch search result. Check the endpoint, indices and response format",
    ],
    "Check source GIT": [
        "无法读取 Git 仓库或分支。请核对仓库地址、分支名称、认证方式和仓库读取权限",
        "Cannot read the Git repository or branch. Check the URL, branch, authentication method and read access",
    ],
    "Check source DATABASE": [
        "数据库连通性检查未通过。请核对地址、端口、数据库名称和只读账号凭据",
        "The database health check failed. Verify the host, port, database name and read-only credentials",
    ],
    "Check SESSION": [
        "登录已失效。请重新登录后再测试连接",
        "Your session expired. Sign in again to test the connection",
    ],
    "Check PERMISSION": [
        "当前账号无权测试该连接。请确认当前工作区及管理权限",
        "Access denied. Check the workspace and your management permissions",
    ],
    "Check MISSING": [
        "当前工作区中找不到该连接。请刷新列表，确认连接仍然存在",
        "Connection not found in this workspace. Refresh the list and verify that the connection still exists",
    ],
    "Check CHANGED": [
        "测试期间连接配置已更改。请刷新列表并重新测试",
        "The connection changed during the check. Refresh the list and test it again",
    ],
    "Check SETTINGS": [
        "连接配置无效。请编辑连接，检查必填字段、地址和认证方式后保存",
        "Invalid connection settings. Review required fields, address and authentication settings, then save",
    ],
    "Check BUSY": [
        "连接检查服务暂时不可用。请稍后重试，若持续出现请管理员检查服务状态",
        "The connection check service is unavailable. Retry later or ask an administrator to check service health",
    ],
    "Check NETWORK": [
        "未能获取 VeriQ 的检查结果。请检查网络和服务状态后重试",
        "No check result received from VeriQ. Check the network and service status and retry",
    ],
    "Check UNKNOWN": [
        "未能确认连接状态。请检查连接设置，若仍有问题请管理员查看服务日志",
        "Could not confirm connectivity. Review the connection settings or ask an administrator to " +
            "check the server logs",
    ],
    "Connection check passed.": ["连接检查通过。", "Connection check passed."],
    "Connection check passed at commit {{commit}}.": [
        "连接检查通过，分支指向提交 {{commit}}。",
        "Connection check passed at commit {{commit}}.",
    ],
    "Evidence connection saved.": ["证据连接已保存。", "Evidence connection saved."],
    "Evidence connection table": ["证据连接表", "Evidence connection table"],
    "All log connection types": ["所有日志连接类型", "All log connection types"],
    "No evidence connections.": ["暂无证据连接。", "No evidence connections."],
    "No matching evidence connections.": ["没有匹配的证据连接。", "No matching evidence connections."],
    "Search log connections": ["搜索日志连接", "Search log connections"],
    "Search Git repositories": ["搜索 Git 仓库", "Search Git repositories"],
    "Log details": ["日志信息", "Log details"],
    "Choose the authentication method required by your Elasticsearch cluster.": [
        "选择 Elasticsearch 集群要求的认证方式。",
        "Choose the authentication method required by your Elasticsearch cluster.",
    ],
    "Local files": ["本地文件", "Local files"],
    Elasticsearch: ["Elasticsearch", "Elasticsearch"],
    "SSH log files": ["SSH 日志文件", "SSH log files"],
    "Git repository": ["Git 仓库", "Git repository"],
    "Connection name": ["连接名称", "Connection name"],
    "Connection type": ["连接类型", "Connection type"],
    "Repository role": ["仓库用途", "Repository role"],
    "Save connection": ["保存连接", "Save connection"],
    "Enable connection": ["启用连接", "Enable connection"],
    "Enter a name to identify this connection.": [
        "填写便于识别的连接名称。",
        "Enter a name to identify this connection.",
    ],
    "Credential configured": ["已配置凭据", "Credential configured"],
    Credential: ["凭据", "Credential"],
    "No saved credential": ["未保存凭据", "No saved credential"],
    "Elasticsearch authentication": ["Elasticsearch 认证方式", "Elasticsearch authentication"],
    "Elasticsearch API key": ["API Key", "API Key"],
    "Username and password": ["用户名和密码", "Username and password"],
    "Elasticsearch username": ["Elasticsearch 用户名", "Elasticsearch username"],
    "Enter the Elasticsearch read-only account name.": [
        "填写 Elasticsearch 只读账号的用户名。",
        "Enter the Elasticsearch read-only account name.",
    ],
    "Enter a credential for this connection.": ["填写该连接的凭据。", "Enter a credential for this connection."],
    "Enter a new credential to rotate it or change the destination.": [
        "轮换凭据或更改连接目标时，请填写新凭据。",
        "Enter a new credential to rotate it or change the destination.",
    ],
    "Access token": ["访问令牌", "Access token"],
    "SSH private key": ["SSH 私钥", "SSH private key"],
    "Show private key": ["显示私钥", "Show private key"],
    "Hide private key": ["隐藏私钥", "Hide private key"],
    "SSH host": ["SSH 主机", "SSH host"],
    "SSH port": ["SSH 端口", "SSH port"],
    "SSH username": ["SSH 用户名", "SSH username"],
    "Enter an SSH hostname the VeriQ server can reach.": [
        "填写 VeriQ 服务端可访问的 SSH 主机名。",
        "Enter an SSH hostname the VeriQ server can reach.",
    ],
    "Enter a port from 1 through 65535.": ["填写 1 至 65535 之间的端口。", "Enter a port from 1 through 65535."],
    "Enter the SSH account name.": ["填写 SSH 账号名称。", "Enter the SSH account name."],
    "Log file paths": ["日志文件路径", "Log file paths"],
    "Enter one absolute file path the VeriQ server can read per line.": [
        "每行填写一个 VeriQ 服务端可读取的文件绝对路径。",
        "Enter one absolute file path the VeriQ server can read per line.",
    ],
    "Enter one absolute file path on the SSH host per line.": [
        "每行填写一个 SSH 主机上的文件绝对路径。",
        "Enter one absolute file path on the SSH host per line.",
    ],
    "Elasticsearch URL": ["Elasticsearch URL", "Elasticsearch URL"],
    "Elasticsearch indices": ["Elasticsearch 索引", "Elasticsearch indices"],
    "Enter an HTTPS origin the VeriQ server can reach. Omit the path.": [
        "填写 VeriQ 服务端可访问的不含路径的 HTTPS 源地址。",
        "Enter an HTTPS origin the VeriQ server can reach. Omit the path.",
    ],
    "Enter one Elasticsearch index per line.": [
        "每行填写一个 Elasticsearch 索引。",
        "Enter one Elasticsearch index per line.",
    ],
    "The connection type is fixed when the connection is created.": [
        "连接类型在创建时确定。",
        "The connection type is fixed when the connection is created.",
    ],
    "Choose source code for application code or knowledge for documentation.": [
        "存放应用代码时选源代码仓库，存放文档时选知识库仓库。",
        "Choose source code for application code or knowledge for documentation.",
    ],
    "Choose how VeriQ authenticates when reading this repository.": [
        "选择 VeriQ 读取此仓库时使用的认证方式。",
        "Choose how VeriQ authenticates when reading this repository.",
    ],
    "Paste the complete OpenSSH private key, including its first and last lines.": [
        "粘贴完整的 OpenSSH 私钥，包括首行和末行。",
        "Paste the complete OpenSSH private key, including its first and last lines.",
    ],
    "Enter a token with read access to this repository.": [
        "填写具有此仓库读取权限的访问令牌。",
        "Enter a token with read access to this repository.",
    ],
    "Git authentication": ["Git 认证方式", "Git authentication"],
    "No authentication": ["无需认证", "No authentication"],
    "HTTPS token": ["HTTPS 令牌", "HTTPS token"],
    "SSH key": ["SSH Key", "SSH key"],
    "Git username": ["Git 用户名", "Git username"],
    "Enter a Git username if the HTTPS host requires one.": [
        "如果 HTTPS 主机需要用户名，请填写 Git 用户名。",
        "Enter a Git username if the HTTPS host requires one.",
    ],
    "Enter a Git username if it is not in the SSH URL.": [
        "SSH URL 未包含用户名时，可填写 Git 用户名。",
        "Enter a Git username if it is not in the SSH URL.",
    ],
    "Enter an SSH repository URL the VeriQ server can reach.": [
        "填写 VeriQ 服务端可访问的 SSH 仓库 URL。",
        "Enter an SSH repository URL the VeriQ server can reach.",
    ],
    "Enter an HTTPS repository URL the VeriQ server can reach. Omit credentials.": [
        "填写 VeriQ 服务端可访问的 HTTPS 仓库 URL，地址中请省去凭据。",
        "Enter an HTTPS repository URL the VeriQ server can reach. Omit credentials.",
    ],
    Branch: ["分支", "Branch"],
    "Enter the exact Git branch name.": ["填写确切的 Git 分支名。", "Enter the exact Git branch name."],
    "Source code repository": ["源代码仓库", "Source code repository"],
    "Knowledge repository": ["知识库仓库", "Knowledge repository"],
    "Repository URL": ["仓库 URL", "Repository URL"],
    "Repository ref": ["仓库引用", "Repository ref"],
    "Log source": ["日志来源", "Log source"],
    "System logs": ["系统日志", "System logs"],
    "System log table": ["日志记录", "Log records"],
    "Search system logs": ["搜索系统日志", "Search system logs"],
    "System log level": ["级别", "Level"],
    "System log service": ["服务", "Service"],
    "System log message": ["消息", "Message"],
    "No system logs.": ["暂无系统日志。", "No system logs."],
    "No matching system logs.": ["没有匹配的系统日志。", "No matching system logs."],
    "Recollect system logs": ["重新采集", "Recollect"],
    "Matched {{matched}} logs and saved {{saved}}.": [
        "匹配 {{matched}} 条日志，保存 {{saved}} 条。",
        "Matched {{matched}} logs and saved {{saved}}.",
    ],
    "Matched {{matched}} logs and saved {{saved}}. 1 source failed.": [
        "匹配 {{matched}} 条日志，保存 {{saved}} 条。1 个来源采集失败。",
        "Matched {{matched}} logs and saved {{saved}}. 1 source failed.",
    ],
    "Matched {{matched}} logs and saved {{saved}}. {{count}} sources failed.": [
        "匹配 {{matched}} 条日志，保存 {{saved}} 条。{{count}} 个来源采集失败。",
        "Matched {{matched}} logs and saved {{saved}}. {{count}} sources failed.",
    ],
    "Repair context": ["修复上下文", "Repair context"],
    "Repository excerpt SOURCE": ["源代码仓库摘录", "Source code repository excerpt"],
    "Repository excerpt KNOWLEDGE": ["知识库仓库摘录", "Knowledge repository excerpt"],
    "Repository excerpt commit": ["提交", "Commit"],
    "View system logs": ["查看系统日志", "View system logs"],
    "System logs in repair context": ["已关联的系统日志", "Correlated system logs"],
    "Repair action INSPECT_CORRELATED_LOGS": [
        "检查与原始运行关联的系统日志。",
        "Inspect system logs correlated with the source run.",
    ],
    "Repair action COLLECT_SYSTEM_LOGS": ["通过运行报告采集系统日志。", "Collect system logs from the run report."],
    "Repair action VERIFY_DATABASE_STATE": [
        "核验原始执行关联的数据库状态。",
        "Verify database state for the original execution.",
    ],
    "Repair action CHECK_SOURCE_REF": ["检查配置的源代码仓库引用。", "Review the configured source repository ref."],
    "Repair action CHECK_KNOWLEDGE_REF": [
        "检查配置的知识库仓库引用。",
        "Review the configured knowledge repository ref.",
    ],
} as const;
