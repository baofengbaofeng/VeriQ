# Privacy Standard

Define how sensitive information in user data, evidence, logs and backups is handled and retained, reducing leakage and
compliance risk.

## 1. Data Classification (Handle by Class at Implementation Time)

| Class | Examples | Requirements |
| --- | --- | --- |
| Secret | Passwords, tokens, Cookies, keys, connection strings | Not in logs/frontend artifacts/offline packages; vault or secret reference |
| Restricted evidence | Trace, screenshots, response bodies, artifacts that may contain business data | Workspace-authorized download; separate access control; configurable retention period |
| Structured results | Step/assertion results, Run outcome | Isolated by Workspace; imports carry a source identifier |
| Operational logs | Audit, access, maintenance tasks | English messages; redacted; searchable with a retention policy |
| Account profile | Email, display name | Minimal necessary; deactivation/deletion flow is explicit |

## 2. Collection Minimization

- Collect only the fields the feature needs; never "capture everything first and filter later".
- AI calls send only the task-relevant, permitted and redacted context; never send secrets, raw evidence or an entire
  Workspace's data. Provider keys are used only to authenticate to approved endpoints. Sent content is bounded by budgets
  and review. A conversational Agent's sessions are open only to the owner who is currently authorized, and private
  conversations must not enter the Workspace-shared AI history. See
  [AI Provider ADR](https://github.com/baofengbaofeng/VeriQ-Knowledge/blob/dev/架构设计与决策记录/README.md#adr-015) and
  [Workspace Authorization](./security-standard.md#3-workspace-authorization).
- The frontend and desktop must not cache plaintext secrets in copyable, locally unprotected storage.
- During online execution, static row bodies and HTTP mapping values enter controlled execution-process memory only
  through authorized channels; they must not be written into generated source, downloaded artifacts, the working
  directory, IPC persistent caches, SQLite, logs or local reports. Screenshots, Traces or other evidence that may echo
  this data and cannot be reliably redacted must be prohibited from collection for the task. Download permission does
  not authorize such collection. See
  [Evidence and Recovery for Online Tasks](https://github.com/baofengbaofeng/VeriQ-Knowledge/blob/dev/对外接口与集成契约/README.md).

## 3. Access Control

- Downloads of evidence and raw artifacts must verify current Workspace membership and the corresponding permission. Raw
  Attempt evidence additionally requires separate verification of `MANAGE_ENVIRONMENT` and the Attempt association.
  Never bypass authorization via URL. See
  [Raw Evidence ADR](https://github.com/baofengbaofeng/VeriQ-Knowledge/blob/dev/架构设计与决策记录/README.md#adr-014).
- Service account tokens are scoped to the minimum; do not impersonate an automation identity with a personal session.
- Unauthorized cross-space access and direct cross-space references must be rejected and audited. Explicitly authorized
  cross-space operations may be performed only under an approved specification. When copying a published dataset, verify
  the current source Workspace download permission and the target Workspace edit permission, and produce an independent
  target draft. See
  [Resource Documents and DSL Contract](https://github.com/baofengbaofeng/VeriQ-Knowledge/blob/dev/对外接口与集成契约/README.md).

## 4. Retention and Deletion

- Server-side raw evidence and expirable artifacts use configurable retention periods and are cleaned up within bounds
  through authenticated maintenance interfaces. Operational logs must have a retention policy, and minimum audit records
  are retained under the existing operations protocol. Active tasks, shared or pinned references, and data that does not
  meet cleanup conditions must not be blindly deleted by age. See
  [Server Operations](https://github.com/baofengbaofeng/VeriQ-Knowledge/blob/dev/部署发布与运维恢复/README.md).
- Local evidence and caches use bounded local maintenance. Preserve the scene when there is active or isolated occupancy,
  an unknown stop, a pending upload, or unknown reference relationships. See
  [Local Persistence and Maintenance](https://github.com/baofengbaofeng/VeriQ-Knowledge/blob/dev/质量验证与发布验收/README.md).
- Cleanup failures must be observable; never disguise a cleanup failure as a business `PASSED`.
- After user/space deactivation or revocation: block new access; already-downloaded offline copies cannot be guaranteed to
  be remotely erased, and product copy and specifications must state this truthfully.
- Sensitive data in backups is protected as strongly as production; tests must not use unredacted production dumps.

## 5. Display and Export

- The UI shows saved secrets only as masks or metadata. An authorized issuance flow delivers a new token to the operator
  only for that instance, and the delivered value does not enter persistent client storage, logs or later queries. See
  [Security Standard](./security-standard.md#4-keys-and-sensitive-data).
- Historical offline export packages must not contain passwords, Cookies, device tokens or other secrets. Authentication
  data may include only public adapter metadata and exact credential version references. This rule only constrains the
  historical compatibility scope; see
  [Production Route Scope](https://github.com/baofengbaofeng/VeriQ-Knowledge/blob/dev/对外接口与集成契约/README.md) and
  [Offline Package ADR](https://github.com/baofengbaofeng/VeriQ-Knowledge/blob/dev/架构设计与决策记录/README.md#adr-016).
- Report display must avoid putting full authentication headers or Cookies into readable fields.

## 6. Checklist

- [ ] New fields are classified; secrets do not enter prohibited channels
- [ ] Evidence/artifact downloads are authorized
- [ ] A retention period and cleanup path exist, or an existing maintenance task is explicitly reused
- [ ] Export/log/AI paths are minimized and redacted
