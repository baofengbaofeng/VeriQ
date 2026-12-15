-- Generate one existence check per FK using the original composite key order.
-- SQL permits an optional relationship to omit a key part, including the target ID.
SET SESSION group_concat_max_len=65536;
SELECT CONCAT(
    'SELECT 1 FROM `', REPLACE(table_name,'`','``'), '` child WHERE ',
    GROUP_CONCAT(CONCAT('child.`', REPLACE(column_name,'`','``'), '` IS NOT NULL')
        ORDER BY ordinal_position SEPARATOR ' AND '),
    ' AND NOT EXISTS (SELECT 1 FROM `', REPLACE(referenced_table_name,'`','``'), '` parent WHERE ',
    GROUP_CONCAT(CONCAT('child.`', REPLACE(column_name,'`','``'), '`=parent.`',
        REPLACE(referenced_column_name,'`','``'), '`') ORDER BY ordinal_position SEPARATOR ' AND '),
    ') LIMIT 1;'
)
FROM information_schema.key_column_usage
WHERE table_schema=DATABASE() AND referenced_table_name IS NOT NULL
GROUP BY table_name, constraint_name, referenced_table_name;
