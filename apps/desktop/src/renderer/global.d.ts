import type { DesktopBridge } from "../shared/bridge";
/**
 * Desktop pages know only the limited capabilities exposed by the host bridge, and the type provides no Node, raw IPC
 * objects, or arbitrary network proxy; host validation is the actual permission boundary, and this declaration only
 * helps business components use the same contract correctly.
 */
declare global {
    interface Window {
        veriq: DesktopBridge;
    }
}
