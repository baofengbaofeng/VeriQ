//! Coordinate upgrades and verify restored databases before admitting application traffic. The ordered
//! SQL receipts attest to the migration inputs. Independent metadata checks catch physical changes that
//! leave those receipts intact.
use super::*;
use anyhow::{Context, ensure};
mod database_settings;
mod oauth;
include!(concat!(env!("OUT_DIR"), "/versions.rs"));

/// Apply the contiguous migration chain under a connection-scoped lock.
/// MySQL DDL can implicitly commit, so a retry checks the actual schema
/// before recording a version. A pooled connection must never carry the
/// named lock into an unrelated request after cancellation or failure.
pub async fn migrate(pool: &MySqlPool) -> anyhow::Result<()> {
    let mut db = pool.acquire().await?;
    let v: String = query_scalar("SELECT VERSION()").fetch_one(&mut *db).await?;
    ensure!(v.starts_with("8."), "Requires MySQL 8");
    // Scope the named lock to this database so independent installations on the same MySQL server need
    // not serialize their entire upgrade histories.
    let held: i64 = query_scalar("SELECT GET_LOCK(CONCAT('veriq:',DATABASE()),5)")
        .fetch_one(&mut *db)
        .await?;
    ensure!(held == 1, "Migration locked");
    db.close_on_drop();
    let tables = inventory(&mut db).await?;
    // Migration 0050 moves the ledger along with the application tables. Its physical name determines
    // which ledger can be queried after a crash between the rename and the new receipt.
    let renamed = tables.contains("veriq_schema_versions");
    // An interrupted installation may have created only a subset of its tables. Reject foreign or mixed
    // names now, then require exact equality after the last migration.
    let expected = expected_names(renamed);
    ensure!(
        tables.is_subset(&expected),
        "Mixed or unrecognized table names, inspect the database before retrying"
    );
    // Read the ordered history once under the migration lock. Its initial emptiness also tells the
    // settings upgrade whether this invocation began with an existing installation.
    let mut installed = Vec::new();
    if renamed || tables.contains("schema_versions") {
        installed = sqlx::query_as::<_, (i64, Vec<u8>)>(if renamed {
            "SELECT version,digest FROM veriq_schema_versions ORDER BY version"
        } else {
            "SELECT version,digest FROM schema_versions ORDER BY version"
        })
        .fetch_all(&mut *db)
        .await?;
    }
    ensure!(
        if renamed {
            installed.len() >= 49
        } else {
            installed.len() < 50
        },
        "Ledger does not match table names"
    );
    ensure!(installed.len() <= MIGRATIONS.len(), "Unsupported schema");
    // Compare by position as well as digest. A missing intermediate receipt cannot be filled by taking
    // the maximum installed version and continuing from there.
    for (i, (version, sql)) in MIGRATIONS.into_iter().enumerate() {
        if let Some((v, hash)) = installed.get(i) {
            ensure!(
                *v == version && hash == &digest(sql),
                "Migration checksum mismatch"
            );
            continue;
        }
        if matches!(version, 56 | 57) {
            // This data-only change must commit the new encrypted bindings and migration receipt together.
            use sqlx::Connection;
            let mut tx = db.begin().await?;
            if version == 56 {
                oauth::upgrade(&mut tx).await?;
            } else {
                database_settings::upgrade(&mut tx, !installed.is_empty()).await?;
            }
            sqlx::raw_sql(sql).execute(&mut *tx).await?;
            record(&mut tx, version, sql).await?;
            tx.commit().await?;
            continue;
        }
        if version == 55 {
            // A sealed relay is bound to its original group. Do not silently
            // redirect invitation links or reset links to another recipient.
            let active: i64 = query_scalar(
                "SELECT COUNT(*) FROM veriq_config_groups WHERE deleted=0 AND group_key \
                    IN ('INVITATION_SMTP','RECOVERY_SMTP') AND revision>0 AND \
                    setting<>'disabled'",
            )
            .fetch_one(&mut *db)
            .await?;
            ensure!(
                active == 0,
                "Reconcile active mail relays and retire legacy SMTP groups before 0055"
            );
        }
        if version == 50 {
            // RENAME is atomic on InnoDB. On restart only the view refresh and
            // ledger insert can be outstanding once the ledger itself moved.
            let (rename, view) = sql.split_once(";\n\n").context("Invalid 0050 boundary")?;
            if !renamed {
                verify_layout(&mut db, &V49).await?;
                sqlx::raw_sql(rename).execute(&mut *db).await?;
            }
            sqlx::raw_sql(view).execute(&mut *db).await?;
            verify_layout(&mut db, &V50).await?;
        } else {
            apply(&mut db, version, sql).await?;
        }
        record(&mut db, version, sql).await?;
    }
    ensure!(
        inventory(&mut db).await? == expected_names(true),
        "Table inventory mismatch"
    );
    Ok(())
}

/// Hash the whole released SQL input even when recovery executed only its unfinished suffix. The prefix
/// transition has already moved the ledger by the time version 0050 is recorded.
async fn record(db: &mut Db, version: i64, sql: &str) -> anyhow::Result<()> {
    query(if version < 50 {
        "INSERT INTO schema_versions(version,digest) VALUES(?,?)"
    } else {
        "INSERT INTO veriq_schema_versions(version,digest) VALUES(?,?)"
    })
    .bind(version)
    .bind(digest(sql))
    .execute(db)
    .await?;
    Ok(())
}

type Names = std::collections::BTreeSet<String>;

/// Read only the selected database's objects, retaining the case of their names. Reject unexpected
/// storage engines because rollback and row-locking guarantees depend on InnoDB.
async fn inventory(db: &mut Db) -> anyhow::Result<Names> {
    let tables: Vec<(String, bool)> = sqlx::query_as(
        "SELECT CONVERT(table_name USING utf8mb4) COLLATE utf8mb4_0900_as_cs,
                table_type='VIEW' OR engine='InnoDB'
         FROM information_schema.tables WHERE table_schema=DATABASE()",
    )
    .fetch_all(db)
    .await?;
    ensure!(
        tables.iter().all(|(_, valid)| *valid),
        "Non-InnoDB table found"
    );
    Ok(tables.into_iter().map(|(name, _)| name).collect())
}

/// Reconstruct either side of the table rename from the bundled migration format. The scanner depends on
/// the exact table creation prefix and handles the membership view separately. Keep this list in sync
/// when adding other kinds of schema objects.
fn expected_names(prefixed: bool) -> Names {
    let mut names = Names::new();
    for (version, sql) in MIGRATIONS {
        for ddl in sql.split("CREATE TABLE IF NOT EXISTS ").skip(1) {
            let table = ddl.split_whitespace().next().unwrap();
            if version < 50 {
                names.insert(if prefixed {
                    format!("veriq_{table}")
                } else {
                    table.to_owned()
                });
            } else if prefixed {
                names.insert(table.to_owned());
            }
        }
    }
    names.insert(
        if prefixed {
            "veriq_effective_memberships"
        } else {
            "effective_memberships"
        }
        .into(),
    );
    names
}

/// Check a running installation without attempting repairs. The version
/// receipts establish which SQL ran. Physical tables and unique indexes
/// separately establish whether that layout survived a backup restore.
pub(super) async fn verify(pool: &MySqlPool) -> anyhow::Result<()> {
    let mut db = pool.acquire().await?;
    let installed = sqlx::query_as::<_, (i64, Vec<u8>)>(
        "SELECT version,digest FROM veriq_schema_versions ORDER BY version",
    )
    .fetch_all(&mut *db)
    .await?;
    ensure!(
        installed == MIGRATIONS.map(|(v, sql)| (v, digest(sql))),
        "Unverified migration"
    );
    ensure!(
        inventory(&mut db).await? == expected_names(true),
        "Table inventory mismatch"
    );
    verify_layout(&mut db, CURRENT).await?;
    verify_replay_keys(&mut db).await
}

// These constraints serialize retries across processes. The migration ledger
// and column inventory survive a restore that silently drops a unique key.
// Match the complete ordered column vector, independent of generated names.
const REPLAY_KEYS: &[(&str, &str)] = &[
    ("veriq_runs", "workspace_id,created_by,request_key"),
    ("veriq_jobs", "run_id,matrix_index"),
    ("veriq_attempts", "job_id,fence"),
    ("veriq_compilations", "public_id"),
    (
        "veriq_publication_reviews",
        "workspace_id,created_by,request_key",
    ),
    (
        "veriq_publication_reviews",
        "workspace_id,reviewer_id,decision_key",
    ),
    (
        "veriq_plan_runs",
        "plan_id,plan_revision,scheduled_at,matrix_hash",
    ),
    ("veriq_console_triggers", "workspace_id,request_key"),
    ("veriq_claim_receipts", "runtime_id,request_key"),
    ("veriq_config_receipts", "created_by,request_key"),
    (
        "veriq_offline_packages",
        "workspace_id,created_by,request_key",
    ),
    (
        "veriq_source_receipts",
        "workspace_id,created_by,request_key",
    ),
    ("veriq_dataset_reads", "workspace_id,attempt_id,request_key"),
    ("veriq_account_notifications", "account_id,sequence_no"),
];

async fn verify_replay_keys(db: &mut Db) -> anyhow::Result<()> {
    // MySQL 8.4 can expose metadata names as binary even in a UTF-8 session. Convert each name before SQLx decoding.
    // Read whole keys, including expression and prefix positions. Filtering
    // individual columns here would make an incompatible longer key look valid.
    let rows = sqlx::query_as::<_, (String, String, Option<String>)>(
        "SELECT CONVERT(table_name USING utf8mb4) COLLATE utf8mb4_0900_as_cs,
                CONVERT(index_name USING utf8mb4) COLLATE utf8mb4_0900_as_cs,
                CONVERT(IF(sub_part IS NULL,column_name,NULL) USING utf8mb4) COLLATE utf8mb4_0900_as_cs
         FROM information_schema.statistics
         WHERE table_schema=DATABASE() AND non_unique=0
         ORDER BY table_name,index_name,seq_in_index",
    )
    .fetch_all(db)
    .await?;
    check_replay_keys(&rows)
}

// Rows arrive ordered by table, index and ordinal position. An expression
// or a partial column occupies a real slot represented by None. Dropping
// that slot would allow an incompatible key to satisfy the contract.
fn check_replay_keys(rows: &[(String, String, Option<String>)]) -> anyhow::Result<()> {
    for &(table, fields) in REPLAY_KEYS {
        let present = rows.chunk_by(|a, b| a.0 == b.0 && a.1 == b.1).any(|key| {
            key[0].0 == table
                && key
                    .iter()
                    .map(|row| row.2.as_deref())
                    .eq(fields.split(',').map(Some))
        });
        ensure!(present, "Missing unique key on {table} ({fields})");
    }
    Ok(())
}

// These two checkpoints belong to the immutable 0050 migration. Future
// migrations add their own reference and advance CURRENT independently.
struct Layout {
    view: &'static str,
    predicate: &'static str,
    columns: &'static str,
}
const V49: Layout = Layout {
    view: "effective_memberships",
    predicate: "b1d4937e86893030d9ceb62b976a43ee0144647615bbfd7c87e07467f94744b1",
    columns: "e582d45fbd135f5a1813d87f717cad453bff2493ce1e06dc287e7ed18f819fcb",
};
const V50: Layout = Layout {
    view: "veriq_effective_memberships",
    predicate: "fcbb7df9a50177a7aad7894458e92476cc921a5af0b0fd81e27735d1ab9a412c",
    columns: "d5dc1bd65084bc3a49d7b931dc6dc5b8a6817341819dcc38d82ad9094340a783",
};
const CURRENT: &Layout = &Layout {
    columns: "38490e4ac3fe9245a4e272502ad11fbc2c6002c21883346281fba16935561c80",
    ..V50
};

/// Compare the live grants view and ordered column definitions with the checkpoint for this stage. A
/// database name may vary between installations, so remove its qualifier before checking the view
/// definition.
async fn verify_layout(db: &mut Db, layout: &Layout) -> anyhow::Result<()> {
    // Verify the grants projection, including its predicate. Column inspection
    // alone would not detect replacing the view with a more permissive one.
    let valid_view: i64 = query_scalar(
        "SELECT COUNT(*) FROM information_schema.views WHERE table_schema=DATABASE()
        AND table_name=? AND security_type='INVOKER'
        AND SHA2(REPLACE(view_definition,CONCAT(CHAR(96),DATABASE(),CHAR(96),'.'),''),256)=?",
    )
    .bind(layout.view)
    .bind(layout.predicate)
    .fetch_one(&mut *db)
    .await?;
    ensure!(valid_view == 1, "Authorization view mismatch");
    // Hash the live column definitions as well as the migration ledger. Recreate
    // the reference only on a freshly migrated MySQL 8.4 instance with:
    // mysql -N -r <schema> < database/mysql/column-inventory.sql | sha256sum
    // Compare against the upgrade path before accepting a new reference.
    let columns: Vec<String> = query_scalar(include_str!(
        "../../../../database/mysql/column-inventory.sql"
    ))
    .fetch_all(&mut *db)
    .await?;
    // Match the byte stream produced by the reference command, including the last newline.
    // Concatenating unseparated rows would also lose the column boundaries.
    let mut hasher = Sha256::new();
    for column in columns {
        hasher.update(column.as_bytes());
        hasher.update(b"\n");
    }
    ensure!(
        hex::encode(hasher.finalize()) == layout.columns,
        "Column inventory mismatch"
    );
    Ok(())
}

// MySQL 8.4 SHOW CREATE fingerprints, taken before and after each atomic ALTER.
// Include ordinal positions, defaults, checks, indexes and FKs. The next auto-increment
// value depends on live data and is the only table option we omit.
struct Change {
    table: &'static str,
    before: &'static str,
    after: &'static str,
}
impl Change {
    /// Classify this table as exactly before or exactly after its recorded change. An unknown shape must
    /// halt the upgrade. Treating it as pending could rerun a partially applied or manually altered
    /// definition.
    async fn complete(&self, db: &mut Db) -> anyhow::Result<bool> {
        let ddl: String = query(&format!("SHOW CREATE TABLE `{}`", self.table))
            .fetch_one(db)
            .await?
            .try_get(1)?;
        let mut normalized = ddl.clone();
        if let Some((head, tail)) = ddl.split_once(" AUTO_INCREMENT=") {
            normalized = format!(
                "{head}{}",
                tail.trim_start_matches(|c: char| c.is_ascii_digit())
            );
        }
        let hash = hex::encode(digest(&normalized));
        ensure!(
            hash == self.before || hash == self.after,
            "Unexpected DDL for {} ({}), inspect before retrying",
            self.table,
            hash
        );
        Ok(hash == self.after)
    }
}
const JOBS: Change = Change {
    table: "jobs",
    before: "9591c4480e67be9247b11ea0458a1803fcb4d7fe76eda6af97a0a78256350682",
    after: "2c57e030d7da7bf315f4fefbe0e7bb86b8dff4c0625ff659f12f98c996a105a4",
};
const ATTEMPTS: Change = Change {
    table: "attempts",
    before: "b37f64ce5ee9c846f76a538bef16d5c34372769d9a3df0226e0d94b73af1842d",
    after: "67c3d9b127b9b6b0e49a7d08fec2916c63511de8367be6f30b3b15c6f9ec50ff",
};
const NOTICES: Change = Change {
    table: "account_notifications",
    before: "e0eb51168352a903b517febc034c7be7e1647df23b1da057e938fb1cd94d08a8",
    after: "487ca549fa2f8c780b5db60dfe16129d38e2ff21f2b6060028b24584a8e8751c",
};
const CLOSED: Change = Change {
    table: "attempts",
    before: ATTEMPTS.after,
    after: "8974301e69359812c1ed499e0c45518148c7cb6ea2e2c7fa1d742cbbaeaa18b6",
};

const SKILL_REVIEW: Change = Change {
    table: "workspace_skills",
    before: "383c8daf349fa2d1f4b20ca8931ba6267e3b4a6c22236ba044f4ab4d8127a990",
    after: "da07be85b67eaa7235d3811b3c67b9796eebede08d1e3cb4eeab8392e9106d81",
};

const DATABASE_SETTINGS: Change = Change {
    table: "veriq_config_groups",
    before: "073dc2b990b3b658d3c79b8dcb2362d177715edb83ffeb128c9653675e1df6b3",
    after: "764d489b1401504aff3d1767a7ec036ac1ba20a27731e3f9757b2af91117170d",
};

const ELIGIBILITY: Change = Change {
    table: "veriq_assistant_tasks",
    before: "b63c6168118cf748745fb25a8f1c5ec496fdc55d9715e75c86f6ffa568f61ce4",
    after: "65240b94e215f6f60654d6a9ecf5eedf88b0531ae8466719093b88592641cad9",
};

const MAIL: Change = Change {
    table: "veriq_account_security",
    before: "f0478b1deaf8b1f67c3c7703cbf06762e1dd226f0aa9f45a20c5e0966e5c4573",
    after: "6b6da3e5edee2812b9a59a2453f53787f0f2751b36077a37ce1f1049f77367b2",
};

/// Resume only migrations with explicit physical checkpoints. The order in each change list must match
/// the atomic statements in its SQL file. Other migrations use the released input as one unit.
async fn apply(db: &mut Db, version: i64, sql: &str) -> anyhow::Result<()> {
    let changes: &[Change] = match version {
        35 => &[JOBS, ATTEMPTS],
        47 => &[NOTICES],
        48 => &[CLOSED],
        49 => &[SKILL_REVIEW],
        58 => &[DATABASE_SETTINGS],
        59 => &[ELIGIBILITY],
        60 => &[MAIL],
        _ => {
            sqlx::raw_sql(sql).execute(db).await?;
            return Ok(());
        }
    };
    // A crash can leave a prefix of the ordered operations complete. Seeing a later change without its
    // predecessor cannot result from sequential execution, so stop before applying any more DDL.
    let mut completed = 0;
    for (index, change) in changes.iter().enumerate() {
        if change.complete(db).await? {
            ensure!(
                completed == index,
                "Non-contiguous DDL at version {version}"
            );
            completed += 1;
        }
    }
    if completed < changes.len() {
        // Only 0035 can resume between statements, never split the clauses of 0047.
        let remaining = if completed == 1 {
            sql.split_once(";\n")
                .ok_or_else(|| anyhow::anyhow!("Invalid 0035 boundary"))?
                .1
        } else {
            sql
        };
        sqlx::raw_sql(remaining).execute(&mut *db).await?;
    }
    // Recheck even the tables that appeared complete on entry. Returning successfully allows the caller
    // to persist the receipt for the entire migration.
    for change in changes {
        ensure!(
            change.complete(db).await?,
            "Incomplete DDL at version {version}"
        );
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Real server metadata exercises the SQLx decoder as well as the ordered replay-key comparisons.
    #[tokio::test]
    #[ignore = "requires a migrated disposable VERIQ_TEST_DATABASE_URL"]
    async fn restored_schema_has_decodable_replay_keys() -> anyhow::Result<()> {
        let url = std::env::var("VERIQ_TEST_DATABASE_URL")?;
        ensure!(url.ends_with("_test"));
        let pool = MySqlPool::connect(&url).await?;
        verify(&pool).await
    }

    type IndexColumn = (String, String, Option<String>);

    // Deliberately choose arbitrary names. The database can regenerate
    // constraint names, but must preserve the unique vector in order.
    fn index_rows() -> Vec<IndexColumn> {
        let mut rows = Vec::new();
        for (number, &(table, fields)) in REPLAY_KEYS.iter().enumerate() {
            for field in fields.split(',') {
                rows.push((
                    table.into(),
                    format!("renamed_{number}"),
                    Some(field.into()),
                ));
            }
        }
        rows
    }

    #[test]
    fn every_required_index_must_survive_a_restore() {
        let rows = index_rows();
        check_replay_keys(&rows).unwrap();
        for (number, &(table, fields)) in REPLAY_KEYS.iter().enumerate() {
            let mut missing = rows.clone();
            missing.retain(|r| r.1 != format!("renamed_{number}"));
            let fault = check_replay_keys(&missing).unwrap_err().to_string();
            assert!(fault.contains(table) && fault.contains(fields));
        }
    }

    #[test]
    fn separate_partial_reordered_and_extended_keys_cannot_prove_uniqueness() {
        let mut split = index_rows();
        split[1].1 = "separate".into();
        assert!(check_replay_keys(&split).is_err());
        let mut prefix = index_rows();
        prefix[1].2 = None;
        assert!(check_replay_keys(&prefix).is_err());
        let mut reordered = index_rows();
        reordered.swap(0, 1);
        assert!(check_replay_keys(&reordered).is_err());
        let mut extended = index_rows();
        let mut suffix = extended[0].clone();
        suffix.2 = Some("extra".into());
        extended.insert(3, suffix);
        assert!(check_replay_keys(&extended).is_err());
    }
}
