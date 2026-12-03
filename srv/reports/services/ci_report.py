"""Convert safe run report facts into JUnit for CI download."""

from typing import Any
from xml.etree.ElementTree import Element, SubElement, tostring


def sanitized_junit(report: dict[str, Any]) -> bytes:
    """Use the standard XML library to escape safe IDs and emit each real case as a test.

    Skipped and missing outcomes are not treated as success; an extra gate test appears only when the
    run as a whole does not meet pass conditions, so mainstream CI does not misjudge success merely
    because there are zero failures.
    """
    suite = Element("testsuite", name="VeriQ", id=report["run"]["id"])
    failures = 0
    for case in report["cases"]:
        node = SubElement(suite, "testcase", name=case["id"], classname="VeriQ")
        if case["outcome"] != "PASSED":
            failures += 1
            SubElement(
                node,
                "failure",
                type=case["outcome"] or "INCOMPLETE",
                message="Execution did not pass",
            )
    gate_failed = (
        not report["gatePassed"] or report["run"].get("outcome") != "PASSED" or not report["cases"]
    )
    if gate_failed:
        failures += 1
        gate = SubElement(suite, "testcase", name="veriq-run-gate", classname="VeriQ.Gate")
        SubElement(
            gate,
            "failure",
            type=report["run"].get("outcome") or "INCOMPLETE",
            message="Run gate did not pass",
        )
    suite.set("tests", str(len(report["cases"]) + int(gate_failed)))
    suite.set("failures", str(failures))
    result: bytes = tostring(suite, encoding="utf-8", xml_declaration=True)
    return result
