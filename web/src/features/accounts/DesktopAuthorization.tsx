import { useState } from "react";
import { Navigate, useLocation, useNavigate } from "react-router-dom";
import { Button } from "../../components";
import { useAppLocale, tx } from "../../i18n/locale";
import { request } from "../../transport/api";
import { callbackLocation, desktopChallenge } from "../../transport/desktop-sign-in";
import { AuthCard } from "./AuthCard";

export function DesktopAuthorization({ email }: { email: string }) {
    const { hash } = useLocation();
    const navigate = useNavigate();
    const handoff = desktopChallenge(hash);
    const [busy, setBusy] = useState(false);
    const [failed, setFailed] = useState(false);
    useAppLocale();
    if (!handoff) return <Navigate to="/account" />;
    return (
        <AuthCard title={tx("Sign in to VeriQ Desktop")}>
            <p>{email}</p>
            <p>{tx("Only continue if you started sign-in on this computer.")}</p>
            {failed && <p role="alert">{tx("Desktop authorization failed.")}</p>}
            <Button
                disabled={busy}
                onClick={async () => {
                    if (busy) return;
                    setBusy(true);
                    try {
                        const { code } = await request<{ code: string }>("/desktop/authorize", "POST", {
                            challenge: handoff.challenge,
                        });
                        if (!/^[A-Za-z0-9_-]{20,256}$/.test(code)) throw new Error("INVALID_RESPONSE");
                        window.location.replace(callbackLocation(handoff, code));
                    } catch {
                        setFailed(true);
                        setBusy(false);
                    }
                }}
            >
                {tx("Authorize desktop")}
            </Button>
            <Button disabled={busy} tone="secondary" onClick={() => navigate("/account", { replace: true })}>
                {tx("Cancel")}
            </Button>
        </AuthCard>
    );
}
