import { resourcePageAt } from "../../features/resources/resource-routes";
import {
    isWorkspaceFormCard,
    type FormLauncher,
    type WorkspaceCapability,
    type WorkspaceFormCard,
    type WorkspaceFormReference,
} from "../../features/agent/forms/workspace-forms";

const routes = {
    ENVIRONMENT: "/resources/environments",
    FIXTURE: "/resources/fixtures",
    HTTP_DATASET: "/resources/datasets",
    AUTH_CREDENTIALS: "/workspaces?tab=auth-credentials",
    DEVICE_ACCESS: "/runtimes",
    DEVICE_CREDENTIAL_DELIVERY: "/runtimes",
    CI_PLAN_TOKENS: "/execution-plans",
    WORKSPACE_MEMBERS: "/workspaces?tab=members",
    AI_PROVIDERS: "/workspaces?tab=ai-providers",
    NOTIFICATION_INBOX: "/notifications",
    WORKSPACE_ARCHIVE: "/workspaces",
    REPORT_EVIDENCE: "/reports",
    WORKSPACE_AUDIT: "/reports",
    LOCAL_RETENTION: null,
} as const satisfies Record<WorkspaceCapability, string | null>;

export type WorkspaceFormDestination =
    | { platform: "web"; workspaceId: string; href: string }
    | {
          platform: "desktop";
          workspaceId: string;
          tab: "resources";
          resourceKind: "ENVIRONMENT" | "FIXTURE" | "DATASET";
      }
    | { platform: "desktop"; workspaceId: string; tab: "management"; href: string }
    | { platform: "desktop"; workspaceId: string; tab: "reports" | "settings" };

export type WorkspaceFormPlatform = WorkspaceFormDestination["platform"];
const scopedPaths = new Set(
    Object.values(routes)
        .map((path) => path?.split("?")[0])
        .filter((path) => !!path && path !== "/notifications"),
);
const uuid = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i;

/**
 * Recognize source markers only for workspace forms implemented within the domain; the personal inbox follows employee
 * identity, and the local cache uses the desktop profile rather than a workspace address.
 */
export function isScopedFormPath(path: string) {
    const detail = resourcePageAt(path);
    return (
        scopedPaths.has(path) ||
        (!!detail &&
            ["/resources/fixtures", "/resources/environments"].includes(detail.path) &&
            uuid.test(path.slice(detail.path.length + 1)))
    );
}

/**
 * Choose a fixed page destination according to the verified card capability; both hosts share the web mapping, while
 * desktop resources, evidence, and retention settings use native views.
 */
export function formDestination(
    card: WorkspaceFormCard,
    platform: WorkspaceFormPlatform,
): WorkspaceFormDestination | undefined {
    if (!isWorkspaceFormCard(card)) return;
    const { workspaceId, capability } = card;
    if (platform === "desktop") {
        switch (capability) {
            case "ENVIRONMENT":
            case "FIXTURE":
                return { platform, workspaceId, tab: "resources", resourceKind: capability };
            case "HTTP_DATASET":
                return { platform, workspaceId, tab: "resources", resourceKind: "DATASET" };
            case "REPORT_EVIDENCE":
            case "WORKSPACE_AUDIT":
                return { platform, workspaceId, tab: "reports" };
            case "LOCAL_RETENTION":
                return { platform, workspaceId, tab: "settings" };
        }
    }
    const path = routes[capability];
    if (!path) return;
    const query = new URLSearchParams({ workspaceId, fromAgentForm: "1" });
    const href = capability === "NOTIFICATION_INBOX" ? path : `${path}${path.includes("?") ? "&" : "?"}${query}`;
    return platform === "web" ? { platform, workspaceId, href } : { platform, workspaceId, tab: "management", href };
}

/**
 * The desktop keeps the existing navigation callback; the adapter resolves an Agent business reference into a
 * destination by host type and passes cancel and close callbacks.
 */
export type DesktopFormLauncher = {
    platform: WorkspaceFormPlatform;
    open: (
        destination: WorkspaceFormDestination,
        reference: WorkspaceFormReference,
        signal: AbortSignal,
        onClose: () => void,
        trigger?: HTMLElement,
    ) => void;
};

export function adaptFormLauncher(launcher: DesktopFormLauncher): FormLauncher {
    return {
        supports: (card) => !!formDestination(card, launcher.platform),
        open(reference, signal, onClose, trigger) {
            const destination = formDestination({ type: "OPEN_WORKSPACE_FORM", ...reference }, launcher.platform);
            if (destination && !signal.aborted) launcher.open(destination, reference, signal, onClose, trigger);
        },
    };
}
