import { ipcRenderer } from "electron";
import { observeRecording } from "./observe-recording";
import type { RecordingArm, RecordingCaptureRequest } from "../shared/recording";

if (process.isMainFrame) {
    const observer = observeRecording((payload) => {
        // A click or edit must reach the host before the page's default navigation.
        const type = (payload as { type?: string }).type;
        if (type?.startsWith("annotation-")) ipcRenderer.send("veriq:recording-event", payload);
        else ipcRenderer.sendSync("veriq:recording-event", payload);
    });
    ipcRenderer.on("veriq:recording-arm", (_event, next: RecordingArm | undefined) => {
        observer.arm(next);
        if (next) {
            const { sessionId, navigation, generation } = next;
            ipcRenderer.send("veriq:recording-arm-ack", { sessionId, navigation, generation });
        }
    });
    ipcRenderer.on("veriq:recording-capture", (_event, request: RecordingCaptureRequest) => observer.capture(request));
}
