import type { Configuration } from "electron-builder";
import type { DesktopRelease } from "@veriq/runtime/desktop-installation";

/**
 * Packaging configuration parameters come only from verified independent resource roots and explicit signing
 * decisions; this declaration provides no default candidate paths or automatic certificate selection. The
 * actual MJS factory retains the four-target native installers, fixed application identity, and the layout with
 * the standalone Runtime outside the ASAR.
 */
export function desktopBuilderConfiguration(input: {
    appDirectory: string;
    runtimeDirectory: string;
    releaseFile: string;
    outputDirectory: string;
    release: DesktopRelease;
    signing: {
        mode: DesktopRelease["signing"]["mode"];
        identity?: string;
        installerIdentity?: string;
    };
}): Configuration;
