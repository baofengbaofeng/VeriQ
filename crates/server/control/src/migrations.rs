use super::*;
use anyhow::ensure;
include!(concat!(env!("OUT_DIR"), "/versions.rs"));

pub async fn migrate(pool: &MySqlPool) -> anyhow::Result<()> {
    let mut db = pool.acquire().await?;
    let v: String = query_scalar("SELECT VERSION()").fetch_one(&mut *db).await?;
    ensure!(v.starts_with("8."), "Requires MySQL 8");
    let held: i64 = query_scalar("SELECT GET_LOCK(CONCAT('veriq:',DATABASE()),5)")
        .fetch_one(&mut *db)
        .await?;
    ensure!(held == 1, "Migration locked");
    db.close_on_drop();
    let tables: Vec<String> = query_scalar(
        "SELECT CONVERT(table_name USING utf8mb4) COLLATE utf8mb4_0900_as_cs FROM information_schema.tables WHERE table_schema=DATABASE()",
    )
    .fetch_all(&mut *db)
    .await?;
    for t in &tables {
        ensure!(
            t == "effective_memberships"
                || MIGRATIONS
                    .iter()
                    .any(|(_, sql)| sql.contains(&format!("CREATE TABLE IF NOT EXISTS {t} ("))),
            "Unrecognized table, use an isolated empty database"
        );
    }
    let mut installed = Vec::new();
    if tables.iter().any(|t| t == "schema_versions") {
        installed = sqlx::query_as::<_, (i64, Vec<u8>)>(
            "SELECT version,digest FROM schema_versions ORDER BY version",
        )
        .fetch_all(&mut *db)
        .await?;
    }
    ensure!(installed.len() <= MIGRATIONS.len(), "Unsupported schema");
    for (i, (version, sql)) in MIGRATIONS.into_iter().enumerate() {
        if let Some((v, hash)) = installed.get(i) {
            ensure!(
                *v == version && hash == &digest(sql),
                "Migration checksum mismatch"
            );
            continue;
        }
        apply(&mut db, version, sql).await?;
        query("INSERT INTO schema_versions(version,digest) VALUES(?,?)")
            .bind(version)
            .bind(digest(sql))
            .execute(&mut *db)
            .await?;
    }
    Ok(())
}
pub(super) async fn verify(pool: &MySqlPool) -> anyhow::Result<()> {
    let installed = sqlx::query_as::<_, (i64, Vec<u8>)>(
        "SELECT version,digest FROM schema_versions ORDER BY version",
    )
    .fetch_all(pool)
    .await?;
    ensure!(
        installed == MIGRATIONS.map(|(v, sql)| (v, digest(sql))),
        "Unverified migration"
    );
    let n: i64 = query_scalar(
        "SELECT COUNT(*) FROM information_schema.tables WHERE table_schema=DATABASE()",
    )
    .fetch_one(pool)
    .await?;
    ensure!(
        n as usize
            == 1 + MIGRATIONS
                .iter()
                .map(|(_, sql)| sql.matches("CREATE TABLE IF NOT EXISTS").count())
                .sum::<usize>(),
        "Table inventory mismatch"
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

async fn apply(db: &mut Db, version: i64, sql: &str) -> anyhow::Result<()> {
    let changes: &[Change] = match version {
        35 => &[JOBS, ATTEMPTS],
        47 => &[NOTICES],
        48 => &[CLOSED],
        49 => &[SKILL_REVIEW],
        _ => {
            sqlx::raw_sql(sql).execute(db).await?;
            return Ok(());
        }
    };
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
    for change in changes {
        ensure!(
            change.complete(db).await?,
            "Incomplete DDL at version {version}"
        );
    }
    Ok(())
}
