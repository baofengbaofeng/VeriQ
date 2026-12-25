WITH scope AS (SELECT CAST(? AS SIGNED) AS w),
versions AS (
 SELECT f.workspace_id, f.id, f.public_id, f.filename, f.media_type, f.size_bytes,
        f.created_by, f.created_at, v.root_id, v.version_no, v.origin,
        MAX(v.version_no) OVER (PARTITION BY v.root_id) AS latest
 FROM veriq_step_files f
 JOIN scope s ON s.w=f.workspace_id
 JOIN veriq_file_versions v ON v.workspace_id=f.workspace_id AND v.file_id=f.id
 WHERE f.deleted=0 AND v.deleted=0
),
bindings AS (
 SELECT DISTINCT SUBSTRING(x.file_path,12) AS file_uuid, r.kind AS target_kind,
        r.public_id AS target_id, r.name AS target_name, COALESCE(rv.version_no,0) AS target_revision
 FROM veriq_authoring_drafts d
 JOIN scope s ON s.w=d.workspace_id
 JOIN veriq_authoring_resources r ON r.workspace_id=d.workspace_id AND r.id=d.resource_id
 LEFT JOIN veriq_draft_validations dv ON dv.workspace_id=d.workspace_id AND dv.draft_id=d.id
 LEFT JOIN veriq_resource_versions rv ON rv.workspace_id=d.workspace_id AND rv.validation_id=dv.id
 JOIN JSON_TABLE(d.content,'$.document.steps[*]' COLUMNS (
    act VARCHAR(64) PATH '$.action', NESTED PATH '$.value[*]' COLUMNS (
       file_path VARCHAR(255) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_as_cs PATH '$'
    )
 )) x ON x.act='upload' AND LEFT(x.file_path,11)='step-files/'
 WHERE r.kind IN ('CASE','FLOW') AND (rv.id IS NOT NULL OR
    (d.deleted=0 AND r.deleted=0 AND NOT EXISTS (
        SELECT 1 FROM veriq_authoring_drafts newer WHERE newer.workspace_id=d.workspace_id
        AND newer.resource_id=d.resource_id AND newer.revision>d.revision AND newer.deleted=0
    )))
 UNION
 SELECT x.file_uuid,'RUN',r.public_id,r.public_id,0
 FROM veriq_jobs j JOIN scope s ON s.w=j.workspace_id
 JOIN veriq_runs r ON r.id=j.run_id AND r.workspace_id=j.workspace_id
 JOIN JSON_TABLE(j.payload,'$.stepFiles.*' COLUMNS (
    file_uuid VARCHAR(36) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_as_cs PATH '$.versionId'
 )) x ON TRUE
),
file_refs AS (
 SELECT v.root_id,v.version_no,v.public_id,b.target_kind,b.target_id,b.target_name,b.target_revision
 FROM bindings b JOIN versions v ON v.public_id=b.file_uuid
)
