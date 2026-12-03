import "../src/app/register-locales";
/**
 * Mount the real form card with the desktop host's public types; the test interface records only
 * authorization counts and bridge parameters, and no local operation is actually executed.
 */
import { StrictMode, useState } from "react";
import { createRoot } from "react-dom/client";
import { CapabilityCard } from "../src/features/agent/conversation/CapabilityCard";
import type { WorkspaceFormCard, WorkspaceFormReference } from "../src/features/agent/forms/workspace-forms";
import { adaptFormLauncher, type WorkspaceFormDestination } from "../src/app/agent-forms/form-destination";
import { AppLocaleProvider } from "../src/i18n/locale-ui";

const workspaceId = "22222222-2222-4222-8222-222222222222";
const card: WorkspaceFormCard = { workspaceId, type: "OPEN_WORKSPACE_FORM", capability: "AUTH_CREDENTIALS" };
function BridgeFixture() {
    const [allow, setAllow] = useState(false);
    const [checks, setChecks] = useState(0);
    const [launches, setLaunches] = useState<{ destination: WorkspaceFormDestination; ref: WorkspaceFormReference }[]>(
        [],
    );
    const [signal] = useState(() => new AbortController().signal);
    return (
        <>
            <CapabilityCard
                card={card}
                workspaceId={workspaceId}
                sessionId="33333333-3333-4333-8333-333333333333"
                turnId="44444444-4444-4444-8444-444444444444"
                signal={signal}
                authorize={async () => {
                    setChecks((count) => count + 1);
                    if (!allow) throw new Error("WORKSPACE_FORBIDDEN");
                    return card;
                }}
                launcher={adaptFormLauncher({
                    platform: "desktop",
                    open: (destination, ref) => setLaunches((current) => [...current, { destination, ref }]),
                })}
            />
            <label>
                <input type="checkbox" checked={allow} onChange={(event) => setAllow(event.target.checked)} />
                Allow the next authorization
            </label>
            <output id="checks">{checks}</output>
            <output id="launches">{JSON.stringify(launches)}</output>
        </>
    );
}
const root = document.getElementById("root");
if (!root) throw new Error("Missing fixture root");
createRoot(root).render(
    <StrictMode>
        <AppLocaleProvider>
            <BridgeFixture />
        </AppLocaleProvider>
    </StrictMode>,
);
