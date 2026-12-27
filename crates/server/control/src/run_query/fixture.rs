//! Disposable database fixture for retry and archival boundary tests.
use crate::*;
pub(crate) struct Fixture {
    pub pool: MySqlPool,
    pub w: i64,
    pub uid: i64,
    pub device: i64,
    pub publication: i64,
    pub plan: i64,
}
impl Fixture {
    pub async fn open() -> anyhow::Result<Self> {
        let url = std::env::var("VERIQ_TEST_DATABASE_URL")?;
        anyhow::ensure!(url.ends_with("_test"));
        // Match the control API pool. MySQL's default REPEATABLE READ takes gap
        // locks during INSERT ... SELECT, even across unrelated test accounts.
        let pool = MySqlPoolOptions::new()
            .after_connect(|conn, _| {
                Box::pin(async move {
                    query("SET SESSION TRANSACTION ISOLATION LEVEL READ COMMITTED")
                        .execute(conn)
                        .await?;
                    Ok(())
                })
            })
            .connect(&url)
            .await?;
        let mut db = pool.begin().await?;
        let uid = query(
            "INSERT INTO veriq_accounts(public_id,email,password_hash) VALUES(UUID(),CONCAT(UUID(),\
                '@example.test'),'test')",
        )
        .execute(&mut *db)
        .await?
        .last_insert_id() as i64;
        let w =
            query("INSERT INTO veriq_workspaces(public_id,name) VALUES(UUID(),'isolated reports')")
                .execute(&mut *db)
                .await?
                .last_insert_id() as i64;
        query("INSERT INTO veriq_memberships(workspace_id,account_id,role) VALUES(?,?,'OWNER')")
            .bind(w)
            .bind(uid)
            .execute(&mut *db)
            .await?;
        let device = query(
            "INSERT INTO veriq_runtimes(workspace_id,public_id,name,token_hash,engine) VALUES(?,\
                UUID(),'test',UNHEX(SHA2(UUID(),256)),'test')",
        )
        .bind(w)
        .execute(&mut *db)
        .await?
        .last_insert_id() as i64;
        let compile = query(
            "INSERT INTO veriq_compilations(public_id,workspace_id,title,source,dependencies,\
                timeout_ms,state,engine,created_by)
            VALUES(UUID(),?,'case','source',JSON_ARRAY(),30000,'PUBLISHED','test',?)",
        )
        .bind(w)
        .bind(uid)
        .execute(&mut *db)
        .await?
        .last_insert_id();
        let publication=query("INSERT INTO veriq_publications(public_id,workspace_id,compilation_id,revision,\
                title,script,digest,inventory,frozen,timeout_ms,engine,created_by)
            VALUES(UUID(),?,?,1,'case','script',UNHEX(SHA2('script',256)),JSON_OBJECT(),JSON_OBJECT(),30000,\
                'test',?)")
            .bind(w).bind(compile).bind(uid).execute(&mut *db).await?.last_insert_id() as i64;
        let plan=query("INSERT INTO veriq_execution_plans(public_id,workspace_id,publication_id,name,matrix,\
                sequential,zone_name,wall_time,fold_policy,missed_policy,created_by,updated_by)
            VALUES(UUID(),?,?,'test',JSON_ARRAY(JSON_OBJECT()),0,'UTC','12:00:00','FIRST','SKIP',?,?)")
            .bind(w).bind(publication).bind(uid).bind(uid).execute(&mut *db).await?.last_insert_id() as i64;
        db.commit().await?;
        Ok(Self {
            pool,
            w,
            uid,
            device,
            publication,
            plan,
        })
    }

    pub async fn failed(&self, db: &mut Db) -> anyhow::Result<(i64, i64, String)> {
        let run = query(
            "INSERT INTO veriq_runs(workspace_id,public_id,request_key,digest,publication_id,created_by)
            VALUES(?,UUID(),UUID(),UNHEX(SHA2(UUID(),256)),?,?)",
        )
        .bind(self.w)
        .bind(self.publication)
        .bind(self.uid)
        .execute(&mut *db)
        .await?
        .last_insert_id() as i64;
        query("INSERT INTO veriq_plan_runs(workspace_id,plan_id,plan_revision,run_id,matrix_hash,sequential,\
                created_by,updated_by)
            VALUES(?,?,1,?,UNHEX(SHA2(UUID(),256)),0,?,?)")
            .bind(self.w).bind(self.plan).bind(run).bind(self.uid).bind(self.uid).execute(&mut *db).await?;
        let job=query("INSERT INTO veriq_jobs(workspace_id,public_id,run_id,publication_id,matrix_index,payload,\
                state,fence,created_by)
            VALUES(?,UUID(),?,?,0,JSON_OBJECT(),'CLOSED',1,?)")
            .bind(self
                .w)
            .bind(run)
            .bind(self
                .publication)
            .bind(self
                .uid)
            .execute(&mut *db).await?
            .last_insert_id() as i64;
        let aid = id();
        query("INSERT INTO veriq_attempts(workspace_id,public_id,runtime_id,job_id,epoch,fence,lease_hash,nonce,\
                expires_at,phase,capacity,evidence,outcome,created_at,closed_at)
            VALUES(?,?,?,?,1,1,UNHEX(SHA2(UUID(),256)),UUID(),UTC_TIMESTAMP(),'CLOSED','RELEASED',\
                'ACKNOWLEDGED','FAILED',
            UTC_TIMESTAMP(6)-INTERVAL 3 SECOND,UTC_TIMESTAMP(6))")
            .bind(self.w).bind(&aid).bind(self.device).bind(job).execute(db).await?;
        Ok((run, job, aid))
    }
}
