# Security Standard

Define the security baseline for authentication and authorization, key handling, desktop IPC, supply chain and
fail-closed behavior. Implementation details follow the specifications and ADRs; this document constrains
"must/prohibited" behavior.

## 1. Threat Model Highlights (Default Assumptions for Implementation)

- An attacker may hold guessed or leaked resource IDs from another Workspace.
- Renderer/frontend code is untrusted; high-privilege capabilities must not be exposed directly to the UI layer.
- The service independently verifies submissions and checks current authorization before side effects. See the
  [server submission validation standard](coding-standard.md#51-server-submission-validation).
- Historical offline packages may be tampered with. Failed signature verification must be rejected. Offline
  compatibility scope and revocation state are handled in Section 7.
- A malicious or compromised process on the local Runtime may try to read the credential store. IPC must follow least
  privilege; local credential protection and the explicit file-mode exception for explicitly managed headless Linux
  services are covered in Section 4.
- Logs and error responses are common leakage surfaces.

## 2. Authentication, Sessions and Tokens

- Employee login identities are separate from service account identities; service tokens may grant only the declared
  Workspace/plan/maintenance operation scope.
- "Knowing the planId means the right to execute" is prohibited; all trigger interfaces must authenticate and authorize.
- Session revocation, user deactivation and token rotation must take effect immediately for subsequent requests.
- Passwords use mature hash libraries (such as argon2); custom hashing or plaintext storage is prohibited.
- Device tokens, API tokens and refresh credentials must not be written into frontend build artifacts, the repository, or
  issue/PR bodies.

## 3. Workspace Authorization

- Workspace is the resource and authorization boundary. Every resource read/write, bulk operation, reference resolution,
  SSE/event stream, evidence download, export, import, Runtime claim/upload/credential resolution must verify
  `workspace_id` and the corresponding authorization. Employee entry points check the current membership state and
  permissions; service and device entry points verify the current account, token purpose and scope, and when a device is
  involved also verify the device binding and related owner authorization. See
  [Runtime Enrollment ADR](https://github.com/baofengbaofeng/VeriQ-Knowledge/blob/dev/架构设计与决策记录/README.md#adr-009) and
  [External Plan Trigger ADR](https://github.com/baofengbaofeng/VeriQ-Knowledge/blob/dev/架构设计与决策记录/README.md#adr-018).
- A system administrator is not an implicit space member and does not implicitly have the right to dispatch work to
  someone's private device.
- A personal Runtime is private by default; sharing requires explicit owner authorization. After revocation, subsequent
  claim/download/upload must be blocked.
- Cross-space IDOR-type defects are treated as high severity: tests must cover negative cases.
- Every conversational Agent session request must verify the current Workspace membership and session ownership.
  `/agent/settings` is authorized by Workspace: current members may read, and writes require the `MANAGE_WORKSPACE`
  permission. The model receives only bounded, permitted session content and redacted resource projections. Saving a plan
  or dispatching work requires user confirmation, and the server verifies the current proposal, operation permission and
  revision. Conversational confirmation binds to the `expectedProposalId` the user has reviewed, and an unconfirmed old
  proposal must not be replaced by a new one for execution. Model output cannot serve as confirmation or auto-publish
  assets. For sessions, settings and confirmation APIs see the
  [OpenAPI contract](../../packages/contracts/openapi/platform.yaml).

## 4. Keys and Sensitive Data

- Keys, passwords, Cookies and device tokens must not enter offline packages, static resource directories, or
  client-downloadable plaintext configuration.
- The configuration UI may create/update/revoke credential references, and saved secrets must not be read back in
  plaintext. An authorized issuance flow delivers a new token to the operator only at issuance time. The interface holds
  the delivered value temporarily and must not write it to persistent client storage, history or logs. Later queries
  return metadata only. See [External Scheduling Integration](https://github.com/baofengbaofeng/VeriQ-Knowledge/blob/dev/对外接口与集成契约/README.md).
- Logs, traces and error responses must be redacted; never print Authorization headers, Cookies or connection-string
  passwords.
- Local credentials are protected by the system vault by default, and large payloads use an approved encryption envelope
  with the key stored in the vault. When the vault is locked, unavailable or failing, fail closed; plaintext fallback is
  prohibited. The only shipped-service exception is the
  [explicit managed file mode](https://github.com/baofengbaofeng/VeriQ-Knowledge/blob/dev/开发使用与接入指南/README.md); the applicable
  identity, directory, volume and protection boundaries are in
  [Release Standard](./release-standard.md#2-native-and-cross-platform-requirements).
- AI Provider keys are used only to authenticate to approved endpoints; Provider keys, business credentials and other
  secrets must not enter the model context, history, audit or ordinary errors. See
  [AI Provider ADR](https://github.com/baofengbaofeng/VeriQ-Knowledge/blob/dev/架构设计与决策记录/README.md#adr-015).
- Test fixtures use fake data or dedicated test keys; never commit real production credentials.

## 5. Control Plane and Execution Plane

- The control service runtime does not need Node/Chrome; do not embed browser execution in the control-plane process for
  convenience.
- Artifact upload paths are generated and validated by the server; reject arbitrary file paths and path traversal.
- Maintenance and trigger interfaces: restricted identity, bounded batches, idempotent; no unauthenticated internal
  backdoor routes.

## 6. Tauri and Local IPC

- Restrict Tauri capabilities and CSP. Check caller, command, scope and parameters in the native host.
- Prohibited: renderers spawning directly, arbitrary disk reads, access to device tokens/master keys, or opening an
  unauthenticated local HTTP control port.
- A UI crash must not allow the unattended Agent permission model to be bypassed; closing a window and stopping the Agent
  must be separate and explicit semantics.

## 7. Signatures, Offline and Stop Proof

- MVP releases provide online execution only. Compatibility checks for existing offline packages and results follow the
  [offline contract](https://github.com/baofengbaofeng/VeriQ-Knowledge/blob/dev/对外接口与集成契约/README.md) and the
  [production route scope](https://github.com/baofengbaofeng/VeriQ-Knowledge/blob/dev/对外接口与集成契约/README.md).
- Historical offline packages must be verified with the issuer public key supplied by an independent trusted source.
  Failed verification or a known-revoked key must be rejected. When offline and unable to fetch the latest revocation
  state, mark it `UNKNOWN`; do not mark `CURRENT` or pass the formal gate on that basis. Expired packages may enter
  `DEBUG` explicitly per the specification only, and must not pass the formal gate.
- A signature proves the origin and integrity of package content, not that local results are untampered—import and gates
  must not overstate trust.
- The process stop receipt must carry the correct `processStopScope`; never describe a Mac controlled stop as a full
  descendant drain. When uncertain, isolate and do not release capacity.

## 8. Supply Chain and Dependencies

- Pin exact versions; CI/releases install from frozen lockfiles.
- Evaluate vulnerabilities, license and maintenance status before adding a dependency; do not introduce
  high/critical unpatched CVEs. See the [Coding Standard](./coding-standard.md#14-dependencies-and-licensing) for other
  dependency evaluation requirements.
- Do not loosen `minimumReleaseAge`, disable integrity checks, or turn off peer/engine strict mode without written
  approval and an ADR.
- Releases must be able to provide the information needed for SBOM/NOTICE/checksums (see the release documentation for
  the process).

## 9. Review Requirements for Security-Related Changes

- PRs touching authentication, authorization, encryption, IPC, credentials, signing or stop proof must include negative
  tests and a fail-closed explanation.
- Do not weaken checks on the grounds of "internal environment only".
- If a suspected key leak is found: rotate immediately, do not continue spreading the full key in chat; removing it from
  Git history must follow the coordinator's process.

## 10. Checklist

- [ ] Workspace/role checks cover all new entry points
- [ ] No secrets enter the repository, logs, frontend artifacts or offline packages
- [ ] Tauri IPC remains allowlisted with complete parameter validation
- [ ] Failure paths fail closed; an unknown stop stays isolated; offline package signature failure or known revocation is
  rejected; an unknown historical offline revocation state does not count as `CURRENT` and does not pass the formal gate
- [ ] Dependencies and licenses are evaluated per the standard

## 11. OWASP Top 10 and This Repository's Controls

The current Web application risk baseline is OWASP Top 10:2025. Category names remain in official English for easy
comparison with the original. The 2025 edition groups SSRF and CSRF under A01, XSS under A05, and expands vulnerable
components into A03. The controls this repository must uphold are still written separately below, so that the
classification does not obscure them.

- A01:2025 Broken Access Control
- A02:2025 Security Misconfiguration
- A03:2025 Software Supply Chain Failures
- A04:2025 Cryptographic Failures
- A05:2025 Injection
- A06:2025 Insecure Design
- A07:2025 Authentication Failures
- A08:2025 Software or Data Integrity Failures
- A09:2025 Security Logging and Alerting Failures
- A10:2025 Mishandling of Exceptional Conditions

### 11.1 Injection

Corresponds to A05. Business queries use SQLx parameter binding, and direct SQL binds values through the Rust cursor.
Dynamic ordering or field names are chosen from validated fixed mappings, and release migrations execute frozen
statements.

`eval` and executing untrusted text as code are prohibited. External content in the model context is treated as untrusted
input; gateway rules, server-side permissions and the human-confirmation constraints in Section 3 always apply. Model
output must not auto-publish or be used to request credentials.

### 11.2 Authentication

Corresponds to A07 and is subject to Section 2. Passwords use the existing Argon2 `PasswordHasher`; custom hashing or
plaintext passwords are prohibited. Browser sessions use the HttpOnly, `SameSite=Strict` `veriq_session` Cookie; set
`Secure` in production. The server stores only the SHA-256 digest of that token, not the replayable plaintext.

Employee sessions, service tokens and device tokens remain separate. Deactivation, revocation and expiry must make the
next request fail. Knowing `planId` or another resource ID is not authentication.

### 11.3 Access Control

Corresponds to A01's object-level and function-level failures and is subject to Section 3. Workspace is the boundary.
Nested references, downloads, events, imports, claims and credential resolution all check the current identity's
`workspace_id` and corresponding authorization. A path being written in OpenAPI does not mean it is authorized. A system
administrator is not an implicit space member. Cross-space reference failures must fail closed, and negative tests must
show the rejection.

### 11.4 XSS

Corresponds to cross-site scripting under A05. The admin console renders text with React. Do not pass untrusted strings to
`innerHTML`, `dangerouslySetInnerHTML` or any equivalent HTML parser. Reports, resource bodies and bundle download
responses keep the existing `Content-Security-Policy`: `sandbox`; reports and resource bodies also include
`default-src 'none'`. Do not relax these headers to let previews execute scripts. API responses keep
`X-Content-Type-Options: nosniff`.

### 11.5 CSRF

The 2025 edition records CSRF under A01. The `Origin` of browser write requests must match the configured `VERIQ_ORIGIN`,
and `X-CSRF-Token` must pass the Rust control plane's session forgery check. Session Cookies use `SameSite=Strict`.

If device-token or service-token entry points do not use browser CSRF in their existing handlers, they must instead use
the corresponding token authentication and must not substitute `veriq_session`. The sample import client's write requests
continue to carry the current CSRF and must not follow redirects that send the employee Cookie to another target.

### 11.6 SSRF

The 2025 edition records SSRF under A01. Outbound requests whose target the caller can influence must go through an
approved host allowlist and be rejected on failure. AI provider addresses continue to go through `allowed_endpoint`: accept
only addresses in the operator allowlist; reject embedded credentials, query strings, fragments, backslashes, `..` and
whitespace in the URL; use `https` only in production; plaintext `http` is limited to local loopback in the development
environment. The provider HTTP client keeps `follow_redirects=False`, does not hit another host because of retries or
redirects, and the response body keeps the existing limit.

The sample import client accesses only paths under `/api/v1/` on the configured platform origin, rejects redirects, and
allows `http` only on local loopback. Do not add an entry point where "the user gives a URL and the server fetches it".

### 11.7 Security Misconfiguration

Corresponds to A02. Production session Cookies must be `Secure`. Do not disable `Secure`, `SameSite` or CSRF in
production. Control-plane JSON responses keep `Cache-Control: no-store`, `X-Content-Type-Options: nosniff` and
`Referrer-Policy: no-referrer`.

Tauri windows restrict remote origins and native commands. Release
builds must not enable renderer Node or an unauthenticated local HTTP control port for debugging. The control service
runtime does not embed Node or Chrome. Enabled SMTP TLS or STARTTLS uses platform default certificate verification and
must not be replaced with a context that skips certificate validation. Do not relax the above checks on the grounds of
"internal environment only".

### 11.8 Vulnerable and Outdated Components

This is the part of A03 already constrained by this repository, without reducing A03 to a single CVE scan. Version pinning,
frozen installation, vulnerability prohibitions, approval for loosening supply-chain checks, and release material
requirements are in Section 8.

### 11.9 Logging

Corresponds to A09's logging requirements and is subject to Section 4. Log messages use English. HTTP error logs record
only the `requestId` and exception type, not request bodies, `Authorization`, Cookies, connection-string passwords,
device tokens or model keys. The credential configuration interface must not echo plaintext.

Authentication failures, authorization failures, CSRF or Origin rejections, signature failures and unauthorized references
must leave English structured logs without secrets. This document does not create a separate alerting product; these
events must not exist only in discarded debug output.

### 11.10 Remaining Top 10 Categories

- A04 Cryptographic Failures: passwords use Argon2, and session and installation-type tokens store only SHA-256 digests
  through the existing `digest`. Local credential protection and the explicit file-mode boundary are in Section 4. Custom
  cryptography and plaintext fallback are prohibited.
- A06 Insecure Design: the default threat model is in Section 1. Identities are separated into employee, service token and
  device token; Workspace is the authorization boundary; model output must not auto-publish.
- A08 Software or Data Integrity Failures: offline package signature verification failure must be rejected. A signature
  does not prove local results are unmodified. Generated TypeScript is an immutable artifact and must not be treated as
  editable source written back across the trust boundary.
- A10 Mishandling of Exceptional Conditions: failures must fail closed. Signature verification, revocation and stop-proof
  requirements for historical offline packages are in Section 7. Bodies over the limit are rejected directly, not
  truncated and processed further. Error responses use stable code and message and do not return stacks. Never swallow
  authentication, authorization or signature-verification failures with an empty exception handler.
