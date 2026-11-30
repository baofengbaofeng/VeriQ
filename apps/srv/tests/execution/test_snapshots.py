import importlib
import pytest
from veriq_server.db import Job
from veriq_server.service import Problem
from veriq_server.services.runs import _admit_matrix


def validator():
    try:
        module = importlib.import_module("veriq_server.services.snapshots")
    except ModuleNotFoundError:
        pytest.fail("Run admission is missing frozen initial-variable validation")
    return module.validate_initial_variables


def test_frozen_initial_variables_require_presence_and_distinguish_bool_from_number():
    check = validator()
    for declaration, values in [
        ({"count": "integer"}, {}),
        ({"count": "integer"}, {"count": True}),
        ({"count": "integer"}, {"count": 1.5}),
        ({"x": "null"}, {}),
    ]:
        with pytest.raises(Problem) as error:
            check(declaration, values)
        assert error.value.code == "INITIAL_VARIABLE_INVALID"
    check({"count": "number", "nullable": "null"}, {"count": 1, "nullable": None, "extra": {}})
    check({"count": "integer"}, {"count": 1.0})


def test_matrix_limit_accumulates_rows_and_browsers_across_suite_entries():
    """两个套件条目分别按行数与浏览器数展开，合计恰好一千条时准入，超过上限立即拒绝整个运行。"""
    frozen_case = {"versionId": "case", "document": {"roleKey": "reader", "datasetVersionId": "ds"}}
    rows = [{"key": str(index)} for index in range(250)]
    dataset = {"versionId": "ds", "document": {"schemaVersion": "1.0", "rows": rows}}
    suite = {"kind": "SUITE", "document": {"cases": [{"versionId": "case"}, {"versionId": "case"}]}}
    selection = [(suite, {"assets": [frozen_case, dataset]}, Job(), None)]
    criteria = {"roleKeys": ["reader"], "browsers": ["chromium", "firefox"]}

    _admit_matrix(selection, criteria, None)
    rows.append({"key": "extra"})
    with pytest.raises(Problem) as error:
        _admit_matrix(selection, criteria, None)
    assert error.value.status == 413
    assert error.value.code == "MATRIX_LIMIT"
