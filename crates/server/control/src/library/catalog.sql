, catalog AS (
 SELECT v.public_id AS file_uuid,v.filename,v.size_bytes,v.origin,v.created_at,v.created_by,
        v.version_no,v.latest,NULL AS parent_id,NULL AS parent_name,NULL AS turn_id,
        (SELECT COUNT(*) FROM file_refs b WHERE b.root_id=v.root_id) AS ref_count
 FROM versions v WHERE v.version_no=v.latest AND ?
 UNION ALL
 SELECT f.public_id,f.filename,OCTET_LENGTH(f.content),'REQUIREMENT',f.created_at,v.created_by,
        v.revision,v.revision,v.public_id,v.title,NULL,1
 FROM veriq_requirement_sources f JOIN scope s ON s.w=f.workspace_id
 JOIN veriq_asset_versions v ON v.workspace_id=f.workspace_id AND v.id=f.version_id
 WHERE f.deleted=0 AND v.deleted=0 AND v.kind='REQUIREMENT' AND ?
 UNION ALL
 SELECT f.public_id,f.filename,OCTET_LENGTH(f.content),'DEFECT',f.created_at,f.created_by,
        1,1,d.public_id,d.title,NULL,1
 FROM veriq_defect_attachments f JOIN scope s ON s.w=f.workspace_id
 JOIN veriq_defects d ON d.workspace_id=f.workspace_id AND d.id=f.defect_id
 WHERE f.deleted=0 AND d.deleted=0 AND ? AND NOT EXISTS (
   SELECT 1 FROM veriq_source_receipts sr WHERE sr.workspace_id=f.workspace_id AND sr.attachment_id=f.id
 )
 UNION ALL
 SELECT f.public_id,m.filename,m.byte_count,'ASSISTANT',f.created_at,f.created_by,
        1,1,c.public_id,c.title,t.public_id,1
 FROM veriq_assistant_files f JOIN scope s ON s.w=f.workspace_id
 JOIN veriq_assistant_turns t ON t.workspace_id=f.workspace_id AND t.id=f.turn_id AND t.created_by=f.created_by
 JOIN veriq_conversations c ON c.workspace_id=f.workspace_id AND c.id=t.conversation_id AND c.created_by=f.created_by
 JOIN JSON_TABLE(t.routing,'$.attachmentDetails[*]' COLUMNS (
    file_uuid VARCHAR(45) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_as_cs PATH '$.attachmentId',
    filename VARCHAR(255) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_as_cs PATH '$.name',
    byte_count INT PATH '$.sizeBytes'
 )) m ON m.file_uuid=f.public_id
 WHERE f.deleted=0 AND t.deleted=0 AND c.deleted=0 AND f.created_by=? AND ?
)
