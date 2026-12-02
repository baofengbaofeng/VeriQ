"""将安全的运行报告事实转换为供 CI 下载的 JUnit。"""

from typing import Any
from xml.etree.ElementTree import Element, SubElement, tostring


def sanitized_junit(report: dict[str, Any]) -> bytes:
    """使用标准 XML 库转义安全标识并把每个真实用例输出为一个测试，跳过和缺失结果不视为成功；额外门禁测试只在运行整体未满
    足通过条件时出现，确保主流 CI 不会因为零失败而误判成功。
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
