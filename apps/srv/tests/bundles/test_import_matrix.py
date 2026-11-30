"""从离线包冻结的用例、套件和数据集推导导入变体，覆盖浏览器与数据行的组合上限、用例次序和新版数据集拒绝。"""

import pytest
from veriq_server.contracts import canonical_bytes
from veriq_server.service import Problem
from veriq_server.services.import_result import expected_variants


def selected(rows):
    """构造含默认角色用例和套件覆盖项的快照，固定两种浏览器并接受指定的数据行，供矩阵规模及覆盖测试使用。"""
    return {
        "snapshot": {
            "entryCaseVersionIds": ["case"],
            "assets": [
                {"versionId": "case", "kind": "CASE", "document": {"roleKey": "reader"}},
                {"versionId": "data", "kind": "DATASET", "document": {"rows": rows}},
                {
                    "versionId": "suite",
                    "kind": "SUITE",
                    "document": {
                        "cases": [
                            {
                                "versionId": "case",
                                "roleKeys": ["auditor"],
                                "datasetVersionId": "data",
                                "browsers": ["chromium", "webkit"],
                            }
                        ]
                    },
                },
            ],
        },
        "selection": {"suiteVersionId": "suite"},
        "files": {"provenance/suite/source.json": canonical_bytes({"sourceHash": "a" * 64})},
    }


def test_signed_browsers_and_dataset_rows_cannot_be_trimmed_by_fallback_choices():
    """以套件指定的双浏览器和双数据行生成四个待补变体，检查导入方提供的浏览器选择无法缩减签名范围。"""
    checked = selected([{"key": "one", "values": {}}, {"key": "two", "values": {}}])
    rows = list(
        expected_variants(checked, {"executionChoices": {"browsers": ["firefox"]}}).values()
    )
    assert len(rows) == 4
    assert {r["selection"]["browser"] for r in rows} == {"chromium", "webkit"}
    assert all(r["selection"]["roleKey"] == "auditor" for r in rows)
    assert all(r["outcome"] == "INCOMPLETE" and r["attempts"] == [] for r in rows)


def test_matrix_limit_counts_all_selected_browsers_and_rows_before_attempt_validation():
    """五百行数据与两种浏览器恰好产生一千个变体，再追加一行应在推导期报告 MATRIX_LIMIT。"""
    checked = selected([{"key": str(i), "values": {}} for i in range(500)])
    assert len(expected_variants(checked, {})) == 1000
    checked["snapshot"]["assets"][1]["document"]["rows"].append({"key": "overflow", "values": {}})
    with pytest.raises(Problem) as rejected:
        expected_variants(checked, {})
    assert rejected.value.code == "MATRIX_LIMIT"


def test_direct_cases_preserve_selected_order_and_default_chromium():
    """颠倒直接选择与快照入口中的用例次序，检查导入按选择顺序编号套件项，并对每项使用默认 Chromium。"""
    checked = selected([])
    checked["selection"] = {"caseVersionIds": ["second", "case"]}
    checked["snapshot"]["entryCaseVersionIds"] = ["case", "second"]
    checked["snapshot"]["assets"].append(
        {"versionId": "second", "kind": "CASE", "document": {"roleKey": "reader"}}
    )
    for case in ["case", "second"]:
        checked["files"][f"provenance/{case}/source.json"] = canonical_bytes({"sourceHash": case})
    rows = list(expected_variants(checked, {}).values())
    assert [(r["caseVersionId"], r["selection"]["suiteEntryIndex"]) for r in rows] == [
        ("second", 0),
        ("case", 1),
    ]
    assert all(r["selection"]["browser"] == "chromium" for r in rows)


def test_legacy_import_rejects_new_dataset_matrix():
    """新版数据集只提供联网矩阵。历史结果导入若遇到这类数据集，需要在推导变体之前返回稳定拒绝原因。"""
    checked = selected([])
    checked["snapshot"]["assets"][1]["document"] = {
        "schemaVersion": "2.0",
        "shape": "TABLE",
        "fields": {},
        "source": {"kind": "STATIC", "rows": [{"key": "one", "values": {}}]},
    }
    with pytest.raises(Problem) as rejected:
        expected_variants(checked, {})
    assert rejected.value.code == "OFFLINE_DATASET_VERSION_UNSUPPORTED"


def test_legacy_import_rejects_overridden_new_dataset_from_signed_closure():
    """即使套件覆盖项使用旧版矩阵，结果导入仍须拒绝冻结闭包中供默认用例引用的任何新版数据集正文。"""
    checked = selected([{"key": "legacy_row", "values": {}}])
    assets = checked["snapshot"]["assets"]
    assets[0]["document"]["datasetVersionId"] = "connected"
    assets.append(
        {
            "versionId": "connected",
            "kind": "DATASET",
            "document": {
                "schemaVersion": "2.0",
                "shape": "TABLE",
                "fields": {},
                "source": {"kind": "STATIC", "rows": [{"key": "connected_row", "values": {}}]},
            },
        }
    )
    with pytest.raises(Problem) as rejected:
        expected_variants(checked, {})
    assert rejected.value.code == "OFFLINE_DATASET_VERSION_UNSUPPORTED"
