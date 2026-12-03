import importlib
import pytest
from srv.execution.models import JobRow
from srv.core.problem import Problem
from srv.execution.services.runs import _admit_matrix


def validator():
    try:
        module = importlib.import_module("srv.resources.services.snapshots")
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
    """Two suite entries expand by row count and browser count respectively.

    A total of exactly one thousand is admitted, while exceeding the limit immediately rejects the entire run.
    """
    frozen_case = {"versionId": "case", "document": {"roleKey": "reader", "datasetVersionId": "ds"}}
    rows = [{"key": str(index)} for index in range(250)]
    dataset = {"versionId": "ds", "document": {"schemaVersion": "1.0", "rows": rows}}
    suite = {"kind": "SUITE", "document": {"cases": [{"versionId": "case"}, {"versionId": "case"}]}}
    selection = [(suite, {"assets": [frozen_case, dataset]}, JobRow(), None)]
    criteria = {"roleKeys": ["reader"], "browsers": ["chromium", "firefox"]}

    _admit_matrix(selection, criteria, None)
    rows.append({"key": "extra"})
    with pytest.raises(Problem) as error:
        _admit_matrix(selection, criteria, None)
    assert error.value.status == 413
    assert error.value.code == "MATRIX_LIMIT"
