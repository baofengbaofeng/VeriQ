import { strict as assert } from "node:assert";
export async function checkQuality({ call, a, b, root, token, actor }) {
    const path = root + "quality/dashboard";
    for (const bad of ["days=1", "period=", "period=30d", "period=ALL&days=7", "foo=1", "days=7&days=7"])
        await call(a, path + "?" + bad, token, undefined, 422);
    const baseline = await call(a, path, token);
    const browser = process.env.VERIQ_TEST_WORKSPACE_UI === "1";
    assert.deepEqual(baseline.manual, { total: browser ? 6 : 4, passed: 2, failed: browser ? 2 : 1, blocked: 1 });
    assert.deepEqual(baseline.requirements, { total: 1, linked: 0 });
    assert.equal(baseline.defects.open, 1);
    assert.equal(baseline.defects.closed, 1);
    assert.equal(baseline.defects.total, 2 + baseline.defects.inProgress);
    assert.equal(baseline.trend.length, 30);
    assert.equal((await call(b, path + "?days=90", actor.token)).trend.length, 90);
    for (const [period, count] of [
        ["24H", 24],
        ["7D", 7],
        ["30D", 30],
        ["12M", 12],
        ["ALL", 1],
    ]) {
        const result = await call(b, path + "?period=" + period, token);
        assert.equal(result.period, period);
        assert.equal(result.periodTrend.length, count);
        assert.equal(result.startAt, result.periodTrend[0].at);
        assert.ok(result.startAt <= result.asOf);
        assert.deepEqual(result.manual, baseline.manual);
        assert.deepEqual(result.defects, baseline.defects);
        assert.ok(result.periodTrend.every((item, i, arr) => item.runs === 0 && (!i || arr[i - 1].at < item.at)));
    }
    console.log("PASS shared quality totals, latest requirements, five UTC periods, empty bins and invalid filters");
}
