"""结构门禁使用实际元数据的数据库语义，不把存在的列或应用默认值误算为合规。"""

from veriq_server.schema_inspection import schema_violations


def columns():
    fields = [
        ("id", "bigint", None, "auto_increment", "PRI"),
        ("created_at", "datetime", "CURRENT_TIMESTAMP(6)", "DEFAULT_GENERATED", ""),
        (
            "updated_at",
            "datetime",
            "CURRENT_TIMESTAMP(6)",
            "DEFAULT_GENERATED on update CURRENT_TIMESTAMP(6)",
            "",
        ),
        ("created_by", "varchar", "SYSTEM:UNATTRIBUTED", "", ""),
        ("updated_by", "varchar", "SYSTEM:UNATTRIBUTED", "", ""),
        ("business_id", "varchar", "", "", "UNI"),
    ]
    return [
        dict(
            TABLE_NAME="veriq_fixture",
            COLUMN_NAME=n,
            DATA_TYPE=t,
            COLUMN_DEFAULT=d,
            EXTRA=e,
            COLUMN_KEY=k,
            IS_NULLABLE="NO",
        )
        for n, t, d, e, k in fields
    ]


def test_current_timestamp_precision_and_database_generated_id_are_compliant():
    indexes = [dict(TABLE_NAME="veriq_fixture", INDEX_NAME="unq_fixture_business_id", NON_UNIQUE=0)]
    assert schema_violations(columns(), indexes, {"veriq_fixture"}) == ()


def test_inspection_reports_missing_audit_fields_nullability_and_wrong_indexes():
    rows = columns()
    rows = [row for row in rows if row["COLUMN_NAME"] != "created_by"]
    rows[0]["DATA_TYPE"] = "varchar"
    rows[2]["EXTRA"] = ""
    rows[-1].update(IS_NULLABLE="YES", COLUMN_DEFAULT=None)
    rows.extend(
        [
            dict(rows[-1], COLUMN_NAME="body", DATA_TYPE="json"),
            dict(rows[-1], COLUMN_NAME="bytes", DATA_TYPE="longblob"),
        ]
    )
    indexes = [dict(TABLE_NAME="veriq_fixture", INDEX_NAME="ix_wrong", NON_UNIQUE=1)]
    issues = schema_violations(rows, indexes, {"veriq_fixture"})
    assert {(issue.rule, issue.column) for issue in issues} >= {
        (1, "id"),
        (3, "created_by"),
        (4, "updated_at"),
        (6, "business_id"),
        (6, "bytes"),
        (7, "ix_wrong"),
    }
    assert not any(issue.column == "body" for issue in issues)
