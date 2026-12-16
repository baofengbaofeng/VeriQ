# Commit Standard

Define the content boundaries, message format and agent collaboration constraints for Git commits, so that history
stays reviewable, revertible and traceable.

## 1. When Commits Are Allowed

- A behavior change must already have observable test evidence (prefer RED → GREEN).
- The relevant focused tests pass; before handing off to integration, run the broader suite related to the change.
- Contracts, types, samples and documentation are synchronized within the touched scope.
- The coding standard (comments, indentation, logs) is satisfied; do not treat "add comments later" as known debt carried
  into main by default unless the task brief explicitly allows it and a tracking item is recorded.
- Implementers do **not push** by default; the coordinator decides when to push and open a PR.

## 2. Commit Content Boundaries

**Allowed:**

- Source code, tests, generated contract outputs, necessary documentation and ADRs owned by this task
- Lockfile updates directly related to the behavior change (with a stated reason)

**Must not be committed:**

- Secrets, `.env`, credential files, device tokens, private keys, plaintext Cookie stores
- Local machine state: `target/`, `node_modules/`, local renderer outputs, IDE private caches, OS junk files
- Unrelated whole-repository reformatting or refactoring driven by something other than this task
- Binary distribution packages, browser download caches, unapproved large files

Files belonging to other tasks in a shared workspace must not be staged together.

## 3. Commit Messages

### 3.1 Structure

Use a short subject line plus an optional body (consistent with the repository's existing style; if the repository later
adopts Conventional Commits, follow the repository configuration):

```text
<type>(optional scope): <one sentence explaining why>

<optional body: motivation, risks, verification approach, related task/spec>
```

Recommended types:

| Type | Meaning |
| --- | --- |
| `feat` | New capability |
| `fix` | Defect fix |
| `refactor` | Structural cleanup with no intended behavior change |
| `test` | Tests only |
| `docs` | Documentation only |
| `chore` | Build/tooling/miscellaneous |
| `perf` | Performance |
| `revert` | Rollback |

### 3.2 Writing Requirements

- The subject line focuses on **why**; avoid a bare file list.
- Imperative mood or a concise statement are both acceptable, but stay consistent within the repository.
- The body may cover: fail-closed points, platform impact (for example Darwin only), a summary of verification commands,
  and uncovered risks.
- Never paste secrets or complete user data into a commit message.
- One logical change per commit; do not pack unrelated fixes into the same commit.

### 3.3 Example

```text
fix(runtime): isolate unknown Workers on lease expiry instead of releasing capacity

If the stop proof for an expired Attempt is uncertain, keep the isolated occupancy.
Verification: the related lease cases in cargo test --locked -p veriq-agent.
```

## 4. Amend, Hooks, Signing and Force Push

- Without an explicit request from the user/coordinator, do not `--amend` pushed commits and do not `--force` push to the
  main branch.
- `--no-verify` skips the `pre-commit` and `commit-msg` hooks, and `--no-gpg-sign` disables signing for this commit.
  Using either option requires explicit user approval.
- A failing `pre-commit` hook aborts the commit. Fix the cause and commit again; do not hide the failure with `--amend`.

## 5. Branches and Integration (Agents)

- Implementer subagents do not set remote branch policy, push, or merge.
- The coordinator owns integration order, conflict resolution, and the test plan in the PR description.
- The PR description must include: a change summary, test-plan checkboxes, and known limitations; never claim that
  acceptance you did not run has passed.

## 6. Checklist

- [ ] Only files from this task are included; no secrets or machine state
- [ ] The message explains the motivation; platform/spec impact is noted when necessary
- [ ] Tests and contracts are synchronized, or uncovered items are declared in the body
- [ ] Skipping hooks or disabling commit signing has explicit user approval (if applicable)
- [ ] No force push to the main branch
