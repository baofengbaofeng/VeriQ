-- Append-only local policy audit, including the bound server and desktop principal.
CREATE TABLE desired_state (
    id INTEGER PRIMARY KEY AUTOINCREMENT, -- Local row order is independent of the policy revision.
    binding TEXT NOT NULL, -- Canonical endpoint, workspace, runtime and user tuple
    revision INTEGER UNIQUE NOT NULL CHECK(revision > 0), -- Optimistic version
    settings TEXT NOT NULL CHECK(json_valid(settings)), -- Resource policy
    paused INTEGER NOT NULL CHECK(paused IN (0,1)), -- Suppress new reservations
    deleted INTEGER NOT NULL DEFAULT 0 CHECK(deleted IN (0,1)), -- Retirement flag
    created_by TEXT NOT NULL DEFAULT 'agent', -- Inserting actor
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, -- UTC insertion time
    updated_by TEXT NOT NULL DEFAULT 'agent', -- Last modifying actor
    updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP -- UTC modification time
) STRICT;

-- One pending outbound request also acts as the slot reservation.
CREATE TABLE pending_claim (
    id INTEGER PRIMARY KEY AUTOINCREMENT, -- The local row number carries no remote lease authority.
    singleton INTEGER NOT NULL UNIQUE DEFAULT 1 CHECK(singleton=1), -- Single-flight guard
    slot INTEGER NOT NULL CHECK(slot BETWEEN 1 AND 8), -- Reserved browser slot
    request TEXT NOT NULL CHECK(json_valid(request)), -- Exact bytes to replay
    sha256 TEXT NOT NULL CHECK(length(sha256)=64), -- Detect request corruption
    deleted INTEGER NOT NULL DEFAULT 0 CHECK(deleted IN (0,1)), -- Retirement flag
    created_by TEXT NOT NULL DEFAULT 'agent', -- Inserting actor
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, -- UTC insertion time
    updated_by TEXT NOT NULL DEFAULT 'agent', -- Last modifying actor
    updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP -- UTC modification time
) STRICT;

-- An open journal row owns a slot. Stop evidence and upload cursor survive crashes.
CREATE TABLE attempt_journal (
    id INTEGER PRIMARY KEY AUTOINCREMENT, -- The local row number carries no remote lease authority.
    slot INTEGER NOT NULL CHECK(slot BETWEEN 1 AND 8), -- Stable browser slot
    attempt TEXT NOT NULL UNIQUE, -- Server attempt UUID and key file reference
    assignment TEXT NOT NULL CHECK(json_valid(assignment)), -- Non-secret assignment metadata
    phase TEXT NOT NULL CHECK(phase IN ('PREPARING','ACTIVATED','RUNNING','STOPPING',
        'SETTLING','QUARANTINED','CLOSED')), -- Durable recovery stage for the occupied slot.
    identity TEXT, -- Bound supervisor and worker start identities
    started TEXT NOT NULL, -- Assignment time in UTC
    heartbeat TEXT, -- Most recent renewal in UTC
    sequence INTEGER NOT NULL DEFAULT 0 CHECK(sequence>=0), -- Last acknowledged event
    terminal TEXT, -- Frozen result and stop proof for completion replay
    manifest TEXT, -- Frozen submission bytes after verified upload
    receipt TEXT, -- Server acknowledgment
    deleted INTEGER NOT NULL DEFAULT 0 CHECK(deleted IN (0,1)), -- Retirement flag
    created_by TEXT NOT NULL DEFAULT 'agent', -- Inserting actor
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, -- UTC insertion time
    updated_by TEXT NOT NULL DEFAULT 'agent', -- Last modifying actor
    updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP -- UTC modification time
) STRICT;
CREATE UNIQUE INDEX occupied_slot ON attempt_journal(slot) WHERE phase!='CLOSED';
INSERT INTO sqlite_sequence(name,seq) VALUES ('desired_state',9999),('pending_claim',9999),('attempt_journal',9999);
PRAGMA user_version=1;

-- One signed local grant can produce one report and one server acknowledgment.
CREATE TABLE offline_queue (
    id INTEGER PRIMARY KEY AUTOINCREMENT, -- Use local insertion order to resume pending offline work.
    package TEXT UNIQUE NOT NULL, -- Signed package UUID
    attempt TEXT UNIQUE NOT NULL, -- Local journal reference
    digest TEXT NOT NULL, -- SHA-256 of the verified payload
    report TEXT, -- Immutable upload document
    receipt TEXT, -- Server acknowledgment
    deleted INTEGER NOT NULL DEFAULT 0 CHECK(deleted IN (0,1)), -- Retirement flag
    created_by TEXT NOT NULL DEFAULT 'agent', -- Inserting actor
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, -- UTC insertion time
    updated_by TEXT NOT NULL DEFAULT 'agent', -- Last modifying actor
    updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, -- UTC modification time
    CONSTRAINT fk_offline_attempt FOREIGN KEY(attempt) REFERENCES attempt_journal(attempt)
) STRICT;
INSERT INTO sqlite_sequence(name,seq) VALUES ('offline_queue',9999);
