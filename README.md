<p align="center">
    <picture>
        <source media="(prefers-color-scheme: dark)" srcset="assets/branding/verifyquality-logo-dark.svg">
        <img src="assets/branding/verifyquality-logo-light.svg" alt="VerifyQuality (VeriQ project logo)" width="360">
    </picture>
</p>

# VeriQ

VeriQ can be read as Veri (verification) and Q (quality), expressing the use of reproducible verification to support software quality.

## 0. Table of Contents

1. [Project Background and Goals](#1-project-background-and-goals)
2. [Architecture](#2-architecture)
3. [Technology Stack and Choices](#3-technology-stack-and-choices)
4. [Repository Structure](#4-repository-structure)
5. [License](#5-license)
6. [Product Feature White Paper](#6-product-feature-white-paper)

## 1. Project Background and Goals

VeriQ targets automated smoke and regression testing for enterprise desktop web systems. Such tests span the interface, business APIs, identity, and data. After script or environment changes, teams need to confirm the input versions used by tests and locate failures based on step evidence.

VeriQ's goal is to make tests reproducible and results traceable. Teams can organize page elements, operations, assertions, data, and environments into reviewable, publishable assets. Execution freezes asset versions and environment snapshots, uses a fixed browser toolchain, and records step results.

**Under development, not yet officially released.** Employee accounts and workspaces, asset compilation and publishing, and networked execution and reporting already have implementations. Official server release, native desktop installation, and the repository-wide quality gate remain to be completed. The following knowledge base links require access to VeriQ-Knowledge. [Document Index](https://github.com/baofengbaofeng/VeriQ-Knowledge/blob/master/README.md) · [Development Guide](https://github.com/baofengbaofeng/VeriQ-Knowledge/blob/master/%E5%BC%80%E5%8F%91%E4%BD%BF%E7%94%A8%E4%B8%8E%E6%8E%A5%E5%85%A5%E6%8C%87%E5%8D%97/%E6%9C%AC%E5%9C%B0%E5%BC%80%E5%8F%91%E7%8E%AF%E5%A2%83%E4%B8%8E%E9%A1%B9%E7%9B%AE%E9%AA%8C%E8%AF%81%E6%8C%87%E5%8D%97.md) · [First-version Verification Handover](https://github.com/baofengbaofeng/VeriQ-Knowledge/blob/master/%E8%B4%A8%E9%87%8F%E9%AA%8C%E8%AF%81%E4%B8%8E%E5%8F%91%E5%B8%83%E9%AA%8C%E6%94%B6/%E9%A6%96%E7%89%88%E5%8F%91%E5%B8%83%E9%AA%8C%E8%AF%81%E4%BA%A4%E6%8E%A5%E4%B8%8E%E5%8E%86%E5%8F%B2%E8%AE%B0%E5%BD%95.md)

macOS dual-architecture already has some targeted evidence, covering official asset handling, production dependency layout collection, and private credential storage. Native release and targeted installation still have separate acceptance items. [Runtime Assembly Acceptance](https://github.com/baofengbaofeng/VeriQ-Knowledge/blob/master/%E8%B4%A8%E9%87%8F%E9%AA%8C%E8%AF%81%E4%B8%8E%E5%8F%91%E5%B8%83%E9%AA%8C%E6%94%B6/%E5%88%86%E9%A1%B9%E9%AA%8C%E6%94%B6%E4%BB%BB%E5%8A%A1%E4%B8%8E%E8%AF%81%E6%8D%AE/%E8%BF%90%E8%A1%8C%E6%97%B6%E5%8F%91%E8%A1%8C%E7%BB%84%E8%A3%85%E4%B8%8E%E5%8E%9F%E7%94%9F%E8%83%BD%E5%8A%9B%E9%AA%8C%E6%94%B6.md) · [macOS Credential Storage Acceptance](https://github.com/baofengbaofeng/VeriQ-Knowledge/blob/master/%E8%B4%A8%E9%87%8F%E9%AA%8C%E8%AF%81%E4%B8%8E%E5%8F%91%E5%B8%83%E9%AA%8C%E6%94%B6/%E4%B8%93%E9%A1%B9%E9%AA%8C%E8%AF%81%E6%93%8D%E4%BD%9C%E6%89%8B%E5%86%8C/macOS%E9%92%A5%E5%8C%99%E4%B8%B2%E9%AA%8C%E6%94%B6%E6%93%8D%E4%BD%9C%E6%89%8B%E5%86%8C.md)

## 2. Architecture

[System Architecture and First-version Scope](https://github.com/baofengbaofeng/VeriQ-Knowledge/blob/master/%E9%A1%B9%E7%9B%AE%E8%83%8C%E6%99%AF%E4%B8%8E%E7%B3%BB%E7%BB%9F%E6%9E%B6%E6%9E%84/%E9%A1%B9%E7%9B%AE%E8%83%8C%E6%99%AF%E4%B8%8E%E9%A6%96%E7%89%88%E6%9E%B6%E6%9E%84%E6%80%BB%E8%A7%88.md)

- **Control Service** is started by Django ASGI and Uvicorn, and public HTTP operations are received by DRF. Routine persistence uses Django ORM, and cross-domain job processing reuses shared transactions. The Python wheel distributes the built React admin console from the same origin. MySQL stores platform state and persistent queues, multiple nodes use shared artifact storage, and browser tasks are executed by an independent Runtime.
- **Compilation Worker** claims asset validation jobs from shared MySQL and uses approved engines and an independent Node toolchain to generate publish receipts.
- **Execution Runtime** claims TEST and CLEANUP jobs through an independent Agent in the cloud or on user devices, maintains leases, and reports results back. The Runner uses a fixed Node.js and Playwright toolchain to access the system under test directly. After losing contact with the platform, it stops execution and cleans up according to the lease.
- **Desktop Workbench** uses the shared Web sign-in layout and opens an assistant-ui conversation after browser OAuth. Use the gear before signing in or the account menu after signing in for Desktop settings. Desktop tools remain available offline. It shares the employee console with Web mode and keeps recording, device binding, local reports, and diagnostics in Desktop tools. The interface interacts with the host through restricted IPC, and the test engine is independent of Electron's bundled Node.js and Chromium. [Desktop Workbench Guide](https://github.com/baofengbaofeng/VeriQ-Knowledge/blob/master/%E5%BC%80%E5%8F%91%E4%BD%BF%E7%94%A8%E4%B8%8E%E6%8E%A5%E5%85%A5%E6%8C%87%E5%8D%97/%E6%A1%8C%E9%9D%A2%E5%B7%A5%E4%BD%9C%E5%8F%B0%E5%AE%89%E8%A3%85%E4%B8%8E%E4%BD%BF%E7%94%A8%E6%8C%87%E5%8D%97.md)
- **External Scheduling and Continuous Integration** use restricted service tokens to call idempotent HTTP endpoints, trigger execution plans, check gates, and run bounded maintenance. Plan timing is the responsibility of the external scheduler. [External Scheduling Integration](https://github.com/baofengbaofeng/VeriQ-Knowledge/blob/master/%E5%AF%B9%E5%A4%96%E6%8E%A5%E5%8F%A3%E4%B8%8E%E9%9B%86%E6%88%90%E5%A5%91%E7%BA%A6/%E5%A4%96%E9%83%A8%E8%B0%83%E5%BA%A6%E4%B8%8E%E6%8C%81%E7%BB%AD%E9%9B%86%E6%88%90%E6%8E%A5%E5%85%A5%E8%A7%84%E8%8C%83.md)

The server targets Linux x64. Desktop and Runtime prioritize macOS 15 and above on Intel x64 and Apple Silicon arm64, and also cover Windows 11 x64 and Ubuntu 24.04 x64. All four platforms must pass automated acceptance of installed artifacts and business browser sandbox checks. [Runtime Release and Native Boundary](https://github.com/baofengbaofeng/VeriQ-Knowledge/blob/master/%E6%9E%B6%E6%9E%84%E8%AE%BE%E8%AE%A1%E4%B8%8E%E5%86%B3%E7%AD%96%E8%AE%B0%E5%BD%95/ADR-021-%E8%BF%90%E8%A1%8C%E6%97%B6%E5%8F%91%E8%A1%8C%E4%B8%8E%E5%8E%9F%E7%94%9F%E8%83%BD%E5%8A%9B%E8%BE%B9%E7%95%8C.md) · [Server Release Guide](https://github.com/baofengbaofeng/VeriQ-Knowledge/blob/master/%E9%83%A8%E7%BD%B2%E5%8F%91%E5%B8%83%E4%B8%8E%E8%BF%90%E7%BB%B4%E6%81%A2%E5%A4%8D/%E6%9C%8D%E5%8A%A1%E7%AB%AF%E5%8F%91%E8%A1%8C%E6%9E%84%E5%BB%BA%E4%B8%8E%E5%AE%89%E8%A3%85%E6%89%8B%E5%86%8C.md)

## 3. Technology Stack and Choices

| Layer | Technology | Rationale |
| --- | --- | --- |
| Control Service | Python 3.12, Django 5.2, DRF, django-filter, mysqlclient, Uvicorn | Django receives all public HTTP operations. Workspaces use DRF nested routes and verify contracts with drf-spectacular. Business transactions, schema migrations, readiness checks, and backup and restore access the database through Django's MySQL backend. |
| Platform Database | MySQL 8.4 LTS | Uses InnoDB transactions and concurrency control to store member authorization, immutable versions, leases, and execution state. |
| Web Admin Console | React 18, TypeScript, Vite 6, Tailwind CSS 3, React Router 7.18.5, TanStack Query, Radix, CVA | Uses a fixed-version frontend toolchain, reuses request caching, accessible controls, and style variants, and supports development hot reload and same-origin static publishing. |
| Browser Execution | Independent Node.js 24, Playwright 1.65.0, shared compiler and Runner SDK | The cloud and local environments use the same compilation and execution protocols. A fixed browser toolchain makes tests reproducible and preserves Traces. |
| Desktop and Local State | Electron 45.3.1, React, Node.js built-in SQLite | Reuses web components, constrains host capabilities through the main process and preload layer, and supports run recovery and report reading through local persistence. |
| Public Contracts | JSON Schema, OpenAPI, Pydantic, jsonschema, Ajv | Shares resource and protocol definitions, validates Python and TypeScript callers, and generates frontend types. |
| Model Assistance | OpenAI and Anthropic SDKs, called through server-side adapters | Controls model service authorization, budgets, context, and review per workspace. Deterministic execution can run independently. |
| Build and Test | pnpm, uv, Hatchling, pytest, Vitest, Playwright | Freezes dependencies, verifies by contract, application, and platform scenario, then assembles the Python wheel and target release candidates. |

For engineering constraints, native runtime boundaries, and component choices, see [ADR-003](https://github.com/baofengbaofeng/VeriQ-Knowledge/blob/master/%E6%9E%B6%E6%9E%84%E8%AE%BE%E8%AE%A1%E4%B8%8E%E5%86%B3%E7%AD%96%E8%AE%B0%E5%BD%95/ADR-003-%E5%B7%A5%E7%A8%8B%E5%B7%A5%E5%85%B7%E9%93%BE%E4%B8%8E%E5%85%B1%E4%BA%AB%E5%A5%91%E7%BA%A6%E5%9F%BA%E7%BA%BF.md), [ADR-021](https://github.com/baofengbaofeng/VeriQ-Knowledge/blob/master/%E6%9E%B6%E6%9E%84%E8%AE%BE%E8%AE%A1%E4%B8%8E%E5%86%B3%E7%AD%96%E8%AE%B0%E5%BD%95/ADR-021-%E8%BF%90%E8%A1%8C%E6%97%B6%E5%8F%91%E8%A1%8C%E4%B8%8E%E5%8E%9F%E7%94%9F%E8%83%BD%E5%8A%9B%E8%BE%B9%E7%95%8C.md), and [ADR-024](https://github.com/baofengbaofeng/VeriQ-Knowledge/blob/master/%E6%9E%B6%E6%9E%84%E8%AE%BE%E8%AE%A1%E4%B8%8E%E5%86%B3%E7%AD%96%E8%AE%B0%E5%BD%95/ADR-024-%E7%BD%91%E9%A1%B5%E7%AE%A1%E7%90%86%E5%8F%B0%E7%95%8C%E9%9D%A2%E4%BE%9D%E8%B5%96%E9%80%89%E5%9E%8B.md). Exact versions and distribution digests are in the [pnpm lock file](pnpm-lock.yaml) and [Python lock file](srv/uv.lock).

## 4. Repository Structure

```text
VeriQ/
├── srv/              # Python control service, database migrations, and static asset packaging
├── web/              # React web admin console
├── runtime/          # Networked Agent, Runner, CLI, and native platform adapters
├── desktop/          # Electron main process, preload layer, and desktop interface
├── packages/
│   ├── contracts/        # Shared schemas, OpenAPI, and contract samples
│   ├── compiler/         # Test asset validation and deterministic compilation
│   ├── runner-sdk/       # Playwright execution and run events
│   └── ui/               # Components shared by web and desktop
├── assets/               # Project logos and architecture diagrams
├── fixtures/             # Sample business, workspace assets, and test fixtures
├── tests/                # End-to-end and acceptance suites
├── scripts/              # Build, engine, validation, and CI tools
├── deploy/               # Deployment scripts and service configuration
└── build.sh              # Server build and release check entry point
```

The server assembles Django ASGI in `srv/config/`, and each business domain is registered independently through `AppConfig`. Installation commands create the empty database structure through Django migrations in `srv/migrations/`. Project tables, foreign keys, and triggers use the frozen definitions in the release package. MySQL configuration uses `mysql://`.

Cross-domain Web pages are composed in `web/src/app/`. Electron is divided into main process, preload, and renderer processes, and organized by feature within each process. Runtime owns the independent Agent and CLI, and the desktop uses local capabilities through its declared package entry points. Run `pnpm check:boundaries` to check whether source code is within the Git candidate scope and whether references comply with domain and process boundaries.

Prepare the toolchain, database, and locked dependencies for local development according to the development guide. Contributors submit code and actual verification evidence according to repository conventions. [Development Guide](https://github.com/baofengbaofeng/VeriQ-Knowledge/blob/master/%E5%BC%80%E5%8F%91%E4%BD%BF%E7%94%A8%E4%B8%8E%E6%8E%A5%E5%85%A5%E6%8C%87%E5%8D%97/%E6%9C%AC%E5%9C%B0%E5%BC%80%E5%8F%91%E7%8E%AF%E5%A2%83%E4%B8%8E%E9%A1%B9%E7%9B%AE%E9%AA%8C%E8%AF%81%E6%8C%87%E5%8D%97.md) · [Engineering Baseline](https://github.com/baofengbaofeng/VeriQ-Knowledge/blob/master/%E6%9E%B6%E6%9E%84%E8%AE%BE%E8%AE%A1%E4%B8%8E%E5%86%B3%E7%AD%96%E8%AE%B0%E5%BD%95/ADR-003-%E5%B7%A5%E7%A8%8B%E5%B7%A5%E5%85%B7%E9%93%BE%E4%B8%8E%E5%85%B1%E4%BA%AB%E5%A5%91%E7%BA%A6%E5%9F%BA%E7%BA%BF.md)

### Development Verification Entry Points

At the repository root, `pnpm check` checks workspace types and contract artifacts, and `pnpm lint` checks line width, comment formatting, and Biome.
`pnpm test` runs the contract, compiler, Runner SDK, and Runtime platform-independent suites; browser cases require the browsers matching the locked Playwright version.
The default Runtime entry point does not build the Linux launcher; other validations run separately according to the actual host:

```sh
pnpm --filter @veriq/runtime test:posix
pnpm --filter @veriq/runtime test:linux
```

`test:posix` verifies actual POSIX file permissions, links, archives, and controlled subprocess fixtures; `test:linux` builds the launcher and retains the full root test suite, and the normal server release gate explicitly runs the latter. The default entry point checks the grouping of every test file; a pass must not be manufactured by omitting files or defaulting to skips.
The above source tests do not replace native credentials, stop proofs, browser sandboxes, and installed-candidate acceptance on the four target platforms.
Server, Web, and desktop end-to-end checks are still run separately according to the root `AGENTS.md`, and repository-wide comment coverage is additionally run with `scripts/comment_audit.py`.

## 5. License

VeriQ uses the **GNU Affero General Public License, version 3 (AGPL-3.0)**. If a modified version supports remote interaction over a computer network, Section 13 of the license requires offering all users who interact with that version remotely a prominent opportunity to obtain the corresponding source code, and providing free access through a network server. [License Text](LICENSE)

Third-party components are governed by their respective upstream licenses. During release, third-party licenses, copyright attribution, and accompanying notices must be verified according to the actual delivered content, and a corresponding software bill of materials must be provided. [Third-Party Notices](THIRD_PARTY_NOTICES.md) · [Dependency Inventory and Audit Records](https://github.com/baofengbaofeng/VeriQ-Knowledge/blob/master/%E4%BE%9D%E8%B5%96%E6%B8%85%E5%8D%95%E4%B8%8E%E5%90%88%E8%A7%84%E5%AE%A1%E8%AE%A1/README.md)

## 6. Product Feature White Paper

The following features are in the first-version delivery scope and apply to the corresponding scenarios of the web admin console, desktop client, and standalone runtime. First-version execution must connect to the platform; historical signed package metadata and existing historical reports retain compatible reading. Feature implementation and acceptance status are recorded by task. [Public Contracts](https://github.com/baofengbaofeng/VeriQ-Knowledge/blob/master/%E5%AF%B9%E5%A4%96%E6%8E%A5%E5%8F%A3%E4%B8%8E%E9%9B%86%E6%88%90%E5%A5%91%E7%BA%A6/%E5%B9%B3%E5%8F%B0%E5%85%AC%E5%BC%80%E6%8E%A5%E5%8F%A3%E4%B8%8E%E5%85%B1%E4%BA%AB%E6%95%B0%E6%8D%AE%E5%A5%91%E7%BA%A6.md) · [Requirements Acceptance Matrix](https://github.com/baofengbaofeng/VeriQ-Knowledge/blob/master/%E8%B4%A8%E9%87%8F%E9%AA%8C%E8%AF%81%E4%B8%8E%E5%8F%91%E5%B8%83%E9%AA%8C%E6%94%B6/%E9%A6%96%E7%89%88%E5%8A%9F%E8%83%BD%E9%9C%80%E6%B1%82%E4%B8%8E%E9%AA%8C%E6%94%B6%E8%8C%83%E5%9B%B4%E7%9F%A9%E9%98%B5.md)

### Accounts and Workspaces

Supports employee account login, logout, invitation or administrator creation, password reset, deactivation, and session revocation. Workspaces are divided by project, and members can switch between authorized workspaces. The first version requires the desktop client to use an OAuth session to call all user operations authorized for that user. Resources, credentials, evidence, and device dispatch are authorized by the server according to the workspace and current role, and key changes can be audited. [User and Operations Guide](https://github.com/baofengbaofeng/VeriQ-Knowledge/blob/master/%E5%BC%80%E5%8F%91%E4%BD%BF%E7%94%A8%E4%B8%8E%E6%8E%A5%E5%85%A5%E6%8C%87%E5%8D%97/%E5%B9%B3%E5%8F%B0%E7%94%A8%E6%88%B7%E4%B8%8E%E8%BF%90%E7%BB%B4%E4%BA%BA%E5%91%98%E6%93%8D%E4%BD%9C%E6%8C%87%E5%8D%97.md)

### Test Assets and Business Assertions

Organizes locators by page, element, and directory, supporting stable markers (`veriqId`), accessible roles, CSS, text, Label, Placeholder, and XPath locators, as well as recording keys, scopes, and version reference checks. Test cases support step and JSON editing, variables, common flows, and data-driven execution, publish immutable versions after validation, and can compare differences or archive. Assertions cover the interface, URL, requests and responses, JSON fields and schemas, persistence, and eventual consistency. When reusing assertion templates, retain their version and expectation basis. [Resource Documents and DSL](https://github.com/baofengbaofeng/VeriQ-Knowledge/blob/master/%E5%AF%B9%E5%A4%96%E6%8E%A5%E5%8F%A3%E4%B8%8E%E9%9B%86%E6%88%90%E5%A5%91%E7%BA%A6/%E5%B9%B3%E5%8F%B0%E5%85%AC%E5%BC%80%E6%8E%A5%E5%8F%A3%E4%B8%8E%E5%85%B1%E4%BA%AB%E6%95%B0%E6%8D%AE%E5%A5%91%E7%BA%A6.md#resource-documents-and-dsl)

### Environments, Business Identities, and Test Data

An environment version fixes the front-end and back-end addresses, access domains, language, time zone, business roles, credential references, and target build. Datasets provide versioned static input, and named reference data can also be read through approved HTTP data sources. Fixtures support isolated preparation, result queries, idempotent cleanup, and crash compensation. [System Integration Specification](https://github.com/baofengbaofeng/VeriQ-Knowledge/blob/master/%E5%AF%B9%E5%A4%96%E6%8E%A5%E5%8F%A3%E4%B8%8E%E9%9B%86%E6%88%90%E5%A5%91%E7%BA%A6/README.md)

### Devices, Queues, and Runs

Supports cloud and local device registration, self-check, private use, explicit sharing, and revocation; native deployment checks real process names according to the target system. Execution can be triggered manually or over HTTP, with unified management of queues, capacity, job claiming, leases, heartbeats, and cancellation. The first version requires support for manual full reruns that generate a new Run associated with the original run. Eligible whole-case retries are orchestrated by VeriQ. When a retry passes, the summary counts it as `UNSTABLE`, and each attempt retains its actual result. [Execution Protocol](https://github.com/baofengbaofeng/VeriQ-Knowledge/blob/master/%E5%AF%B9%E5%A4%96%E6%8E%A5%E5%8F%A3%E4%B8%8E%E9%9B%86%E6%88%90%E5%A5%91%E7%BA%A6/%E5%B9%B3%E5%8F%B0%E5%85%AC%E5%BC%80%E6%8E%A5%E5%8F%A3%E4%B8%8E%E5%85%B1%E4%BA%AB%E6%95%B0%E6%8D%AE%E5%A5%91%E7%BA%A6.md#claim-leases-and-job-manifests)

### Reports, Evidence, and CI Gates

View real-time progress, step and assertion differences, request correlation, screenshots, Traces, and history. Raw evidence is downloaded with restrictions based on current permissions, and Traces can be viewed locally. Continuous integration reads terminal states, gate conclusions, and JUnit results. [Reports, Evidence, and Diagnostics](https://github.com/baofengbaofeng/VeriQ-Knowledge/blob/master/%E5%AF%B9%E5%A4%96%E6%8E%A5%E5%8F%A3%E4%B8%8E%E9%9B%86%E6%88%90%E5%A5%91%E7%BA%A6/%E5%B9%B3%E5%8F%B0%E5%85%AC%E5%BC%80%E6%8E%A5%E5%8F%A3%E4%B8%8E%E5%85%B1%E4%BA%AB%E6%95%B0%E6%8D%AE%E5%A5%91%E7%BA%A6.md)

### Model Assistance

Configure model services and budgets per workspace, supporting connection validation, structured drafts, boundary suggestions, failure analysis, and call records. Model output must be validated and manually reviewed, and assets are still published by authorized personnel through the normal process. [Model Assistance Usage Guide](https://github.com/baofengbaofeng/VeriQ-Knowledge/blob/master/%E5%BC%80%E5%8F%91%E4%BD%BF%E7%94%A8%E4%B8%8E%E6%8E%A5%E5%85%A5%E6%8C%87%E5%8D%97/%E6%A8%A1%E5%9E%8B%E8%BE%85%E5%8A%A9%E5%8A%9F%E8%83%BD%E9%85%8D%E7%BD%AE%E4%B8%8E%E4%BD%BF%E7%94%A8%E6%8C%87%E5%8D%97.md)

### Installation, Release, and Operations

The installation flow covers database migration, the first administrator, configuration validation, health checks, and sample resources. Release and daily operations cover same-origin deployment, upgrade and rollback, backup and restore, evidence retention, logs and metrics, third-party notices, operation manuals, and acceptance records. [Server Release Guide](https://github.com/baofengbaofeng/VeriQ-Knowledge/blob/master/%E9%83%A8%E7%BD%B2%E5%8F%91%E5%B8%83%E4%B8%8E%E8%BF%90%E7%BB%B4%E6%81%A2%E5%A4%8D/%E6%9C%8D%E5%8A%A1%E7%AB%AF%E5%8F%91%E8%A1%8C%E6%9E%84%E5%BB%BA%E4%B8%8E%E5%AE%89%E8%A3%85%E6%89%8B%E5%86%8C.md) · [Verification and Acceptance Index](https://github.com/baofengbaofeng/VeriQ-Knowledge/blob/master/%E8%B4%A8%E9%87%8F%E9%AA%8C%E8%AF%81%E4%B8%8E%E5%8F%91%E5%B8%83%E9%AA%8C%E6%94%B6/README.md)

Multiple nodes must share the same read-write FILE artifact volume or the same S3 namespace. A new installation automatically registers the volume identifier the first time FILE is used. During recovery, apply the current release's migrations to an empty database, then restore data, volume identifier, and artifacts from the same complete backup. Run `doctor` on each node before admitting traffic. Before switching the artifact backend, preserve and verify the original storage; the backend configuration only determines where new artifacts are written.
