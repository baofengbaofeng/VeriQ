//! Use the same terminal condition in aggregate projections and per-run filters.
pub(super) const FINISHED:&str="EXISTS(SELECT 1 FROM veriq_jobs j WHERE j.run_id=r.id AND j.deleted=0 AND j.debug=0)
    AND NOT EXISTS(SELECT 1 FROM veriq_jobs j WHERE j.run_id=r.id AND j.state NOT IN ('CLOSED','SKIPPED') AND \
        j.deleted=0)";
pub(super) const STATE:&str="CAST(CASE WHEN COUNT(*)=COUNT(IF(j.state IN ('CLOSED','SKIPPED'),1,NULL)) THEN \
        'FINISHED'
    WHEN t.cancelled=1 OR MAX(tr.cancelled)=1 THEN 'CANCEL_REQUESTED' WHEN MAX(j.fence)>0 THEN 'RUNNING' ELSE \
        'QUEUED' END AS CHAR CHARACTER SET utf8mb4)";

// Both the run and the inbox project the latest fence of each job. A successful
// retry never discards the unsuccessful attempt. Higher ranks take precedence.
pub(super) const OUTCOME:&str="CAST(IF(COUNT(*)=COUNT(IF(j.state IN ('CLOSED','SKIPPED'),1,NULL)),ELT(MAX(CASE
    WHEN a.outcome='FAILED' THEN 7
    WHEN a.outcome='ERROR' THEN 6
    WHEN a.outcome='INCOMPLETE' OR (j.state='CLOSED' AND a.outcome IS NULL) THEN 5
    WHEN t.cancelled=1 OR tr.cancelled=1 OR a.outcome='CANCELLED' THEN 4
    WHEN j.state='SKIPPED' THEN 3
    WHEN j.fence>1 AND a.outcome='PASSED' AND EXISTS(
        SELECT 1 FROM veriq_attempts old WHERE old.job_id=j.id AND old.fence<j.fence AND old.outcome IN \
        ('ERROR','FAILED')
    ) THEN 2
    ELSE 1 END),'PASSED','UNSTABLE','SKIPPED','CANCELLED','INCOMPLETE','ERROR','FAILED'),NULL) AS CHAR \
        CHARACTER SET utf8mb4)";
pub(super) const FINAL_ATTEMPTS: &str = "FROM veriq_jobs j
    LEFT JOIN veriq_attempts a ON a.workspace_id=j.workspace_id AND a.job_id=j.id AND a.fence=j.fence
    LEFT JOIN veriq_console_triggers t ON t.workspace_id=j.workspace_id AND t.run_id=j.run_id
    LEFT JOIN veriq_draft_trials tr ON tr.workspace_id=j.workspace_id AND tr.run_id=j.run_id AND j.debug=1 AND \
        j.publication_id IS NULL AND tr.deleted=0";

#[cfg(test)]
pub(super) mod fixture;
