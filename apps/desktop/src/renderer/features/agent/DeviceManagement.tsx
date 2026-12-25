import { Concurrency } from "./Concurrency";
import { Checkbox } from "@veriq/ui";
import { useState } from "react";
import { Button, FormDialog, type Workspace } from "@veriq/web/desktop";
import type { PlatformComponents } from "@veriq/contracts";
import type { AgentState } from "../../../shared/bridge";
import { credentialGuidance } from "../../../shared/credential-status";
import { desktopEnumLabel } from "../../presentation/desktop-enums";

type S = PlatformComponents["schemas"];
const bridge = window.veriq;

/**
 * When the workbench switches tabs, it retains the device enrollment session, device name, shared selection, and the
 * most recent authorization status, and reopening the enrollment panel continues with the same enrollment receipt.
 */
export function useDeviceManagement() {
    const [deviceName, setDeviceName] = useState("VeriQ Desktop");
    const [enrollmentOpen, setEnrollmentOpen] = useState(false);
    const [enrollment, setEnrollment] = useState<Omit<S["EnrollmentDTO"], "deviceCode">>();
    const [shared, setShared] = useState(false),
        [device, setDevice] = useState<S["RuntimeDTO"]>();
    return {
        deviceName,
        setDeviceName,
        enrollmentOpen,
        setEnrollmentOpen,
        enrollment,
        setEnrollment,
        shared,
        setShared,
        device,
        setDevice,
    };
}

interface DeviceManagementProps {
    management: ReturnType<typeof useDeviceManagement>;
    agent: AgentState | undefined;
    workspace: Workspace | undefined;
    userId: string | undefined;
    language: "zh" | "en";
    busy: boolean;
    openReport: (id: string) => void;
    action(work: () => Promise<unknown>, showResult?: boolean): Promise<void>;
}

/**
 * Device identity is stored by the standalone Agent, authorization submission still uses the workspace currently
 * selected by the employee, and the enrollment result is polled after server confirmation.
 */
export function DeviceManagement({
    management,
    agent,
    workspace,
    userId,
    language,
    busy,
    action,
    openReport,
}: DeviceManagementProps) {
    const [monitor, setMonitor] = useState(false);
    const scope =
        userId && workspace && agent?.device?.workspaceId === workspace.id
            ? { user: userId, workspace: workspace.id, device: agent.device.id }
            : undefined;
    const title = language === "zh" ? "并发" : "Concurrency";
    const {
        deviceName,
        setDeviceName,
        enrollmentOpen,
        setEnrollmentOpen,
        enrollment,
        setEnrollment,
        shared,
        setShared,
        device,
        setDevice,
    } = management;
    return (
        <>
            <div className="desktop-device-binding">
                <p>
                    {agent?.device
                        ? language === "zh"
                            ? `设备 ${agent.device.id} · 工作区 ${agent.device.workspaceId}`
                            : `Device ${agent.device.id} · Workspace ${agent.device.workspaceId}`
                        : agent?.credentialError
                          ? language === "zh"
                              ? "设备凭据暂不可读。"
                              : "Device credentials are not readable."
                          : language === "zh"
                            ? "尚未绑定设备。"
                            : "Device is not enrolled."}
                </p>
                {agent?.credentialError && (
                    <p role="alert" data-testid="credential-status">
                        {agent.credentialError} · {credentialGuidance[agent.credentialError][language === "zh" ? 0 : 1]}
                    </p>
                )}
                <Button
                    tone="secondary"
                    type="button"
                    disabled={busy || !!agent?.credentialError}
                    onClick={() => setEnrollmentOpen(true)}
                >
                    {language === "zh" ? "绑定设备" : "Enroll device"}
                </Button>
            </div>
            <FormDialog
                open={enrollmentOpen}
                onOpenChange={setEnrollmentOpen}
                title={language === "zh" ? "设备绑定" : "Device enrollment"}
                description={
                    language === "zh"
                        ? "为本机申请设备代码，并在工作区完成审批。"
                        : "Request a code for this device and approve it in the workspace."
                }
                busy={busy}
            >
                <form
                    onSubmit={(event) => {
                        event.preventDefault();
                        void action(async () =>
                            setEnrollment(
                                (await bridge.local({
                                    operation: "enroll",
                                    name: deviceName,
                                })) as typeof enrollment,
                            ),
                        );
                    }}
                >
                    <fieldset disabled={busy}>
                        <label>
                            <span className="field-required" aria-hidden="true">
                                *
                            </span>
                            {language === "zh" ? "设备名称" : "Device name"}
                            <input
                                required
                                value={deviceName}
                                onChange={(event) => setDeviceName(event.target.value)}
                            />
                        </label>
                        <Button
                            tone="primary"
                            type="submit"
                            disabled={busy || !deviceName.trim() || !!agent?.credentialError}
                        >
                            {language === "zh" ? "发起绑定" : "Enroll"}
                        </Button>
                    </fieldset>
                </form>
                {enrollment && (
                    <div className="notice">
                        <strong data-testid="enrollment-code">{enrollment.userCode}</strong>
                        <p>
                            {language === "zh"
                                ? "请核对设备名与当前工作区后批准。"
                                : "Verify this device and workspace."}
                        </p>
                        <Button
                            tone="primary"
                            type="button"
                            disabled={busy || !workspace}
                            onClick={() =>
                                void action(async () => {
                                    if (!workspace) return;
                                    await bridge.cloud({
                                        operation: "approveEnrollment",
                                        params: { enrollmentId: enrollment.id },
                                        data: {
                                            workspaceId: workspace.id,
                                            private: !shared,
                                            sharedWithUserIds: [],
                                            userCode: enrollment.userCode,
                                        },
                                    });
                                    await bridge.local({
                                        operation: "pollEnrollment",
                                    });
                                    setEnrollment(undefined);
                                })
                            }
                        >
                            {language === "zh" ? "批准并完成绑定" : "Approve binding"}
                        </Button>
                    </div>
                )}
            </FormDialog>
            <div className="toolbar">
                <label>
                    <Checkbox checked={shared} onChange={(event) => setShared(event.target.checked)} />
                    {language === "zh" ? "共享给工作区" : "Share with workspace"}
                </label>
                <Button
                    tone="primary"
                    type="button"
                    disabled={busy || !workspace || !agent?.device || !userId}
                    onClick={() =>
                        void action(async () => {
                            if (!workspace || !agent?.device || !userId) return;
                            const params = { workspaceId: workspace.id, runtimeId: agent.device.id };
                            const current = (await bridge.cloud({
                                operation: "getRuntime",
                                params,
                            })) as S["RuntimeDTO"];
                            await bridge.cloud({
                                operation: "updateRuntimeGrants",
                                params,
                                data: {
                                    workspaceId: workspace.id,
                                    userIds: current.sharedWithUserIds.filter((id) => id === userId),
                                    sharedWithWorkspace: shared,
                                },
                            });
                            setDevice(
                                (await bridge.local({
                                    operation: "device",
                                })) as S["RuntimeDTO"],
                            );
                        })
                    }
                >
                    {language === "zh" ? "更新共享授权" : "Save sharing"}
                </Button>
                <Button
                    tone="secondary"
                    type="button"
                    onClick={() =>
                        void action(async () =>
                            setDevice(
                                (await bridge.local({
                                    operation: "device",
                                })) as S["RuntimeDTO"],
                            ),
                        )
                    }
                >
                    {language === "zh" ? "检查设备权限" : "Inspect device"}
                </Button>
                <Button tone="secondary" type="button" aria-haspopup="dialog" onClick={() => setMonitor(true)}>
                    {title}
                </Button>
            </div>
            <FormDialog
                open={monitor}
                title={title}
                description={
                    language === "zh" ? "暂停接单不会终止正在执行的任务。" : "Pausing intake lets active tasks finish."
                }
                size="extra-wide"
                className="desktop-settings"
                onOpenChange={setMonitor}
            >
                {monitor && <Concurrency scope={scope} report={openReport} />}
            </FormDialog>
            {device && (
                <p>
                    {device.name} · {desktopEnumLabel(device.status, language)} ·{" "}
                    {desktopEnumLabel(device.trustStatus, language)}
                </p>
            )}
        </>
    );
}
