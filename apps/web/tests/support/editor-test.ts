/**
 * 真实编辑器用例在页面销毁前结算本用例的临时查询。
 */
import { test as base } from "@playwright/test";
import { withCleanup } from "./case-profile-cleanup";
import { trackOwnedTableQueries } from "./owned-table-queries";

export const test = base.extend({
    page: async ({ page, context, baseURL }, use, testInfo) => {
        if (!baseURL) throw new Error("Editor browser tests require a base URL");
        const timeout = testInfo.project.use.actionTimeout || testInfo.timeout;
        await withCleanup(() => use(page), trackOwnedTableQueries(context, new URL(baseURL).origin, timeout));
    },
});
