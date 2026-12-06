import { test } from "../support/editor-fixture";
import { verifyResourceDetail } from "../support/resource-pages";

test("test suite details open directly and reload the saved draft", async ({ page }) => {
    await verifyResourceDetail(page, "SUITE");
});
