# README

This file is the index for `.agents/policy/`. Each entry explains the purpose of a standard and when to apply it.
For the specific clauses, see the corresponding file or section.

The unified requirements for source code and comments are in the Coding Standard's
[Unified Display-Column Width Calculation](./coding-standard.md#11-unified-display-column-width-calculation) and
[Comment Body Length](./coding-standard.md#12-comment-body-length).

## 1. Standalone Rule Documents

| File | Purpose | When to Read or Apply |
| --- | --- | --- |
| [`.agents/policy/coding-standard.md`](./coding-standard.md) | Cross-language coding and engineering requirements covering architecture, contracts, concurrency, dependencies, external integration and related topics. | Read when writing or reviewing source code; look up engineering topics through the [Contents](./coding-standard.md#contents). |
| [`.agents/policy/commit-standard.md`](./commit-standard.md) | Git commit boundaries, message format and agent collaboration constraints. | When preparing a commit or writing a commit message. |
| [`.agents/policy/privacy-standard.md`](./privacy-standard.md) | Data classification, access control, retention periods and redaction. | When handling user data, evidence, logs or backups. |
| [`.agents/policy/release-standard.md`](./release-standard.md) | Artifact integrity, security configuration and rollback, plus target-platform acceptance, process and credential requirements. | Consult [Release, Configuration and Rollback](./release-standard.md#1-release-configuration-and-rollback) when building artifacts, preparing a rollback or configuring defaults. Consult [Native and Cross-Platform Requirements](./release-standard.md#2-native-and-cross-platform-requirements) for target-platform acceptance, processes, credentials, filesystems or stop proof. |
| [`.agents/policy/review-standard.md`](./review-standard.md) | Review responsibilities, mandatory checks and rejection criteria. | When reviewing code or specifications or giving a review conclusion. |
| [`.agents/policy/security-standard.md`](./security-standard.md) | Security baseline for authentication and authorization, keys, desktop IPC, signing, supply chain and fail closed. | When changing security-related paths. |
| [`.agents/policy/testing-standard.md`](./testing-standard.md) | Test layers, TDD, assertion honesty, coverage and platform verification. | When writing or reviewing tests, assessing coverage or performing platform verification. |

## 2. Language Guides under `coding-standard-rules/`

When writing Python, TypeScript or JavaScript, you must comply with both the [Coding Standard](./coding-standard.md)
and the corresponding language guide in the table below. If a language guide conflicts with the general rules,
the general rules and the non-negotiable baseline in [`AGENTS.md`](../../AGENTS.md) take precedence.
Numbers and tool names already stated in the general rules and language guides must not be overwritten by older drafts.

| File | Purpose | When to Read or Apply |
| --- | --- | --- |
| [`.agents/policy/coding-standard-rules/python-coding-standard.md`](./coding-standard-rules/python-coding-standard.md) | Python language and style details; the VeriQ adaptation at the top of the file is normative. | When writing or reviewing Python source code. |
| [`.agents/policy/coding-standard-rules/typescript-javascript-coding-standard.md`](./coding-standard-rules/typescript-javascript-coding-standard.md) | TypeScript and JavaScript style details; the VeriQ formatting rules in the document are normative. | When writing or reviewing TypeScript or JavaScript source code. |
