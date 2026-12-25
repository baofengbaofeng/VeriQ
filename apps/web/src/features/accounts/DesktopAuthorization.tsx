import { Monitor, UserRound } from "lucide-react";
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
    const [status, setStatus] = useState<"ready" | "busy" | "failed">("ready");
    const { language } = useAppLocale();
    if (!handoff) return <Navigate to="/account" />;
    const busy = status === "busy";
    const approve = async () => {
        if (busy) return;
        setStatus("busy");
        try {
            const { code } = await request<{ code: string }>("/desktop/authorize", "POST", {
                challenge: handoff.challenge,
            });
            if (!/^[A-Za-z0-9_-]{20,256}$/.test(code)) throw new Error("INVALID_RESPONSE");
            // Only the browser reads the presentation fragment. The loopback request keeps its two original fields.
            const theme = document.documentElement.dataset.theme === "dark" ? "dark" : "light";
            window.location.replace(`${callbackLocation(handoff, code)}#${language}-${theme}`);
        } catch {
            setStatus("failed");
        }
    };
    return (
        <div className="vq-desktop-approval">
            <span className="vq-desktop-mark" aria-hidden="true">
                <Monitor size={24} />
            </span>
            <AuthCard title={tx("Sign in to VeriQ Desktop")}>
                <p>{tx("Only continue if you started sign-in on this computer.")}</p>
                <div className="vq-desktop-account">
                    <UserRound aria-hidden="true" size={18} />
                    <div>
                        <span>{tx("Desktop sign-in account")}</span>
                        <bdi>{email}</bdi>
                    </div>
                </div>
                {status === "failed" && <p role="alert">{tx("Desktop authorization failed.")}</p>}
                <div className="vq-desktop-actions">
                    <Button pendingLabel={busy ? tx("Signing in…") : undefined} onClick={approve}>
                        {tx("Authorize desktop")}
                    </Button>
                    <Button disabled={busy} tone="secondary" onClick={() => navigate("/account", { replace: true })}>
                        {tx("Cancel")}
                    </Button>
                </div>
            </AuthCard>
        </div>
    );
}
