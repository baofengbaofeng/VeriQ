# Release Standard

- [Release, Configuration and Rollback](#1-release-configuration-and-rollback)
- [Native and Cross-Platform Requirements](#2-native-and-cross-platform-requirements)

## 1. Release, Configuration and Rollback

Define the integrity, traceability and secure default configuration of server/desktop/engine artifacts, reducing the risk
of erroneous releases and failed rollbacks.

### 1.1 Build Integrity

- Build the Web application in `apps/web/dist`. Package it under `web/` with the Rust server roles and MySQL
  migrations using `distribution/release.mjs`. Verify the entry page, archive manifest, checksums and signature.
- Formal artifacts must contain migrations, version data, and the inputs needed for checksums/SBOM/NOTICE; never manually
  stuff unknown files into the release directory.
- Full tests by default; skipping tests must carry a reason and the result must not be labeled a verified formal release.
- Frozen-lockfile installation; differences between the build host and target ABI/OS must be handled explicitly
  (native binaries built per target).

### 1.2 Identity and Promotion

- Engine/candidate package identity (version, hash, approval state) must not be silently overwritten; promotion follows a
  separate process.
- Desktop upgrades and rollbacks are started manually by the user with a verified installer, must verify signatures and
  must be compatible with the database, local logs and the old engine. Do not force-cancel business execution through an
  update. See [Runtime Distribution ADR](https://github.com/baofengbaofeng/VeriQ-Knowledge/blob/dev/架构设计与决策记录/README.md#adr-021).
- Upgrades, rollbacks and uninstalls treat a `startupId` being prepared, an executing task, an online Worker, and an
  unknown or isolated process as busy. Obtain a real stop proof for the same operation before replacing or uninstalling
  files. Process-name scanning is only for discovering cases that should be rejected and does not constitute a stop proof;
  never force-kill processes by name.
- Configuration and build artifacts must not contain secrets; metadata such as `release.json` must truthfully mark whether
  tests were skipped.

### 1.3 Secure Configuration Defaults

- Reject insecure modes by default (for example disabling authentication, allowing any CORS, disabling signature
  verification).
- Configuration items must be validated for type and value range; misconfiguration fails at startup/doctor rather than
  running while unhealthy.
- Separate development and production configuration; production must not depend on a development HMR proxy or a writable
  source tree.

### 1.4 Rollback and Backup

- Document the rollback/forward strategy for database migrations before release; when automatic rollback is impossible,
  provide manual steps and a data-risk description.
- Backup recovery drills include the database and artifact storage configuration; after recovery, re-run the migration
  version consistency check.
- Desktop uninstall preserves external history and configuration by default, and documents the retained user data. A
  failed upgrade must not silently wipe credentials.

### 1.5 Runtime Operations Interfaces

- Retention cleanup, lease reaping and similar operations go through authenticated maintenance interfaces; bounded
  batches + idempotency + `hasMore`.
- No internal Cron; external scheduling configuration examples and health monitoring are provided with the deployment
  materials.

### 1.6 Checklist

- [ ] Artifact manifest, hashes and license declarations are complete and consistent with the lockfile
- [ ] Packages that skipped tests are not labeled formally verified
- [ ] Configuration is secure by default; startup validation fails closed
- [ ] Rollback/backup risks are documented
- [ ] Desktop upgrade or rollback has publisher signatures and compatibility verification; files are not replaced or
  uninstalled without a stop proof for this operation

## 2. Native and Cross-Platform Requirements

Define the processes, credentials, filesystem and stop proof of the desktop/Runtime on each OS, preventing a
single-platform assumption from masquerading as cross-platform correctness.

### 2.1 Target Matrix

| Target | Requirements |
| --- | --- |
| macOS 15+ x64 / arm64 | Highest priority; pinned Chromium on the host; real-architecture acceptance; Rosetta cannot replace a conclusion for the other architecture |
| Windows 11 x64 | Must be delivered; Server verification is not automatically equivalent to Win11 installation acceptance |
| Ubuntu 24.04 x64 | Must be delivered |
| Server Linux x64 | Rust API runs separately from the Node compiler and browser workers |

Build and accept each platform separately; never "claim B is supported because A is green".

The business Playwright browser enables the applicable sandbox in the target environment by default, and acceptance must
provide evidence of actual launch, headed and headless runs, and stop proof for the same Attempt. Tauri UI sandbox
evidence cannot replace business browser evidence. When the host lacks the necessary authorization, doctor must state it
explicitly and must not relax the global sandbox policy. See
[Runtime Distribution ADR](https://github.com/baofengbaofeng/VeriQ-Knowledge/blob/dev/架构设计与决策记录/README.md#adr-021).

### 2.2 Process Naming and Supervision

- Check native roles against `distribution/products.json`, including `veriq-desktop`, `veriq-agent`,
  `veriq-supervisor` and the `veriq` CLI (with `.exe` on Windows).
- The Tauri WebView, Node 24 Worker and Playwright Chromium run separately.
- Linux/Windows: full-descendant stop scope `FULL_DESCENDANT_TREE` (subreaper / Job and similar verified mechanisms).
- macOS: `CONTROLLED_WORKER_BROWSER`; when uncertain, isolate; never write it as a `DRAINED` whole-tree proof.
- On each platform, `NO_PROCESS_SPAWNED` may be used in a stop receipt only when that Attempt's persistent state proves it
  never spawned an execution process. Do not use it when the `SPAWNING` state is unclear. For enum values see the
  [shared contract schema](../../packages/contracts/schemas/platform-v1.schema.json).
- PID scanning, window closing or a bare exit code must not alone constitute a complete stop receipt.

### 2.3 Credentials and Private Storage

- Use the system vault approved for each platform by default, and use an approved encryption envelope for large payloads
  with the key stored in the vault. Solutions such as Windows Credential Manager, Linux Secret Service and macOS Keychain
  must be selected and verified per the specification. When the vault is locked, unavailable or failing, fail closed;
  plaintext fallback is prohibited.
- Only an explicitly managed headless Linux service may select `restricted-file` explicitly for each instance and confirm
  that it provides no encryption at rest. Use a dedicated non-root UID and an external persistent volume, and verify the
  volume and owner, the `0700` private directory and the `0600` key files. The desktop has no such entry point, and a vault
  failure must not trigger a switch. This mode does not grant the device `MANAGED` trust. See
  [explicit managed file mode](https://github.com/baofengbaofeng/VeriQ-Knowledge/blob/dev/开发使用与接入指南/README.md).
- On platforms such as Darwin, consider threats beyond simple `0600`, such as extended ACLs.
- Cookie/key file permissions and owner checks must be verified on the target OS; do not assume the POSIX permission model
  holds everywhere.

### 2.4 Filesystem and Paths

- Reject path traversal and arbitrary link following (per platform rules); the symlink policy inside a Mac `.app` must be
  designed explicitly and never opened globally.
- Path length, socket path limits and newline (LF/CRLF) differences must be handled explicitly in native code and tests.
- When capabilities such as private log FDs or directory-FD-relative operations are unavailable, fail closed; do not
  silently fall back to unsafe APIs.

### 2.5 Capability Declaration

- The Runtime must declare capabilities such as platform, architecture and stop scope; the server validates positive
  receipts against the declaration and does not "redo" OS facts remotely.
- If a capability is missing, doctor/ready fails; do not claim browser tasks while unhealthy.

### 2.6 Checklist

- [ ] Changes have corresponding evidence on the target OS/architecture, or an explicit unverified declaration
- [ ] `processStopScope` matches the platform
- [ ] Credentials and private files have no plaintext fallback
- [ ] If `restricted-file` is used, explicit confirmation, a dedicated UID, an external persistent volume and private file
  protection are verified, and the lack of encryption at rest is stated
- [ ] Business browser sandbox evidence covers the target platform and is independent of Tauri UI sandbox evidence
- [ ] Cross-platform assumptions do not hide path/permission/process differences
