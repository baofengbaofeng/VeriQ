/**
 * Desktop end-to-end tests obtain the driver from the Playwright package already locked in this workspace, and the
 * root tests directory does not rely on accidentally hoisted node_modules; the real Electron executable and
 * independent Node path are provided explicitly by the trusted test launcher.
 */
export { test, expect, _electron, chromium } from "@playwright/test";
