# Review Standard

Define the responsibilities, mandatory checks and rejection criteria for code and specification review, preventing merges
that only "look green".

## 1. Roles

| Role | Responsibilities |
| --- | --- |
| Implementer | Deliver by slice; self-check; report limitations truthfully |
| Coordinator | Split tasks, integrate, confirm open items with the user, organize reviews |
| Reviewer | Check behavior, security, tests and comment substance against the specification and standards |

Implementers must not review and merge their own work; changes involving security/stop proof/contracts require an
independent review opinion.

## 2. Review Inputs

- The task brief and the relevant specification section
- The diff and test output (including failure history, not just the final green)
- Whether contracts/generated artifacts are synchronized
- Whether an ADR needs to be added or updated
- Platform declarations (whether Darwin stop scope, IPC, credentials and similar are touched)

## 3. Mandatory Checklist

### 3.1 Correctness and Scope

- [ ] The implementation stays within the approved scope; a partial closed loop is not presented as a complete module
  delivery
- [ ] Fail-closed points match the specification
- [ ] No unrelated large refactor is mixed in

### 3.2 Security and Authorization

- [ ] Workspace/role checks are complete
- [ ] Every changed submission path validates syntax and format on the service and enforces current business rules
  before side effects. Negative tests call the server without client checks and verify unchanged business state.
- [ ] No secrets, tokens or plaintext credentials enter the repository or logs
- [ ] Electron IPC/upload paths/maintenance interfaces introduce no back door

### 3.3 Test Honesty

- [ ] Observable behavior tests exist; key negative cases exist
- [ ] No fixed sleep is used for synchronization or to hide problems, and there are no fake reports, weak assertions,
  or fake green from missing fixtures
- [ ] Product retry/UNSTABLE/stop-scope semantics are not distorted by test configuration

### 3.4 Engineering and Comments

- [ ] 4-space indentation and toolchain checks pass
- [ ] `python3 scripts/line_width.py` reports no violations; see
  [Unified Display-Column Width Calculation](./coding-standard.md#11-unified-display-column-width-calculation)
- [ ] English comments are substantively adequate (not filler), comply with the
  [body length requirement](./coding-standard.md#12-comment-body-length), and cover public APIs
- [ ] Repository-wide comment coverage is verified separately with `scripts/comment_audit.py` at **> 40%**. The
  `lint:comments` check in the root `pnpm lint` checks block-comment layout. For commands see the
  [Testing Standard](./testing-standard.md)
- [ ] Logs are English and contain no sensitive fields
- [ ] Lockfile and baseline changes have a rationale

### 3.5 Documentation and Contracts

- [ ] Schema/OpenAPI/types/samples are consistent
- [ ] User-visible behavior changes have synchronized documentation or specification (if needed)

### 3.6 Pagination, Search and Filtering

- [ ] Lists and tables use backend pagination, search, filtering and stable sorting; drafts, import mappings, message
  tables, capture previews and desktop local history are all in scope
- [ ] HTTP, IPC and temporary queries use `page`, `size`, defaulting to `1` and `25`, with a maximum `size` of `100`, and
  can request a specific page directly; the compatibility and migration status of existing cursor lists is explicit
- [ ] The frontend does not fetch everything and then filter or page locally; the backend authorizes and filters before
  pagination, and the total matches the current conditions and read view
- [ ] Temporary queries have ownership, version and cleanup rules; editing does not depend on in-page array indexes and
  respects draft-save and data-body storage boundaries
- [ ] Behavior tests prove cross-page search, direct page jumps, condition switches and permission revocation; source
  keyword matching is not used as acceptance

## 4. Explicit Rejection Criteria

Reject or require rework in the following cases:

- Silently changing scope, architecture, license or platform stop guarantees
- Describing Mac controlled-stop evidence as a full descendant drain
- Auto-publishing AI output, or tests depending on an unauthorized real Provider
- Skipping commit hooks or disabling commit signing without explicit user approval, force pushing the main branch, or
  committing secrets
- Claiming a feature is complete with placeholder UI/TODO modules/default skips
- Depending on client checks to enforce a server submission rule
- Meeting the comment gate by pasting slogans to "pad the ratio"
- New lists, or lists declared migrated, that still paginate, search or filter on the frontend, use `cursor`/`limit`
  instead of `page`/`size`, or fake specific-page queries by chasing a cursor page by page on the frontend

## 5. Writing the Review Conclusion

Review opinions should distinguish:

- **Blocking**: must be fixed before integration
- **Important**: should be fixed before merge or explicitly deferred in writing by the coordinator
- **Suggestion**: non-blocking, recorded for follow-up

The conclusion must never write "passed" for something "not run". For platform-related claims, state what kind of
machine/architecture the evidence comes from.

## 6. Agent-Related

- Subagents do not make the final merge decision.
- The coordinator must not substitute "reasonable defaults" for the user's confirmation of open architecture/scope.
- When review finds a standards conflict, stop implementation first and escalate by updating documentation or asking the
  user.
