import { test } from "../support/editor-fixture";
import { verifyResourceDirectory } from "../support/resource-pages";

test("test case creation and search use the real workspace catalog", async ({ page }) => {
    await verifyResourceDirectory(page, "CASE");
});
