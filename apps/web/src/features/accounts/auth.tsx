/**
 * The authentication pages cover sign-in, first-time installation, and password reset. The confirmation page reads
 * the one-time token and then clears the URL fragment; form feedback uses the shared result dialog.
 */

import { tx, useAppLocale } from "../../i18n/locale";
import { useState, useContext, useLayoutEffect, useRef } from "react";
import { Link, useNavigate } from "react-router-dom";
import { accountApi } from "./adapters";
import { Auth } from "./auth-context";
import { Button } from "../../components";
import { Field, useAction, values } from "../../components/ui";
import { AuthCard } from "./AuthCard";
/**
 * Submits the email and password first, then refreshes the current identity; failures are reported through the
 * async action dialog, and already signed-in users are routed to the account page by the routing layer.
 */
export function SignIn() {
    useAppLocale();
    const a = useAction(),
        auth = useContext(Auth);
    return (
        <AuthCard title={tx("Sign in to VeriQ")}>
            <p>{tx("Access your account and workspaces.")}</p>
            <form
                onSubmit={(e) => {
                    const v = values(e);
                    const submitter = (e.nativeEvent as SubmitEvent).submitter;
                    void a.submit(
                        async () => {
                            await accountApi.login({ email: v.email, password: v.password });
                            await auth.refresh();
                        },
                        { waitingFrom: submitter, dismissible: false },
                    );
                }}
            >
                <Field name="email" label={tx("Email")} type="email" hint={tx("Account email guidance")} />
                <Field
                    name="password"
                    autoComplete="current-password"
                    label={tx("Password")}
                    type="password"
                    hint={tx("Current password guidance")}
                />
                <Button type="submit" size="regular" pendingLabel={a.busy ? tx("Signing in…") : undefined}>
                    {tx("Sign in")}
                </Button>
            </form>
            <Link to="/reset">{tx("Forgot password?")}</Link>
        </AuthCard>
    );
}
/**
 * First-time installation: creates the system administrator with installationSecret, then calls setupComplete and
 * navigates to sign-in on success. The server rejects repeated initialization. The route shows this page only when
 * setup.initialized=false; the password must be at least 12 characters.
 */
export function Setup() {
    useAppLocale();
    const a = useAction(),
        nav = useNavigate(),
        auth = useContext(Auth);
    return (
        <AuthCard title={tx("Set up VeriQ")}>
            <p>{tx("Create the first system administrator using the installation secret from your operator.")}</p>
            <form
                onSubmit={(e) => {
                    const v = values(e);
                    const submitter = (e.nativeEvent as SubmitEvent).submitter;
                    void a.submit(
                        async () => {
                            await accountApi.initialize({
                                installationSecret: v.installationSecret,
                                email: v.email,
                                displayName: v.displayName,
                                password: v.password,
                            });
                            auth.setupComplete();
                            nav("/login");
                        },
                        { waitingFrom: submitter, dismissible: false },
                    );
                }}
            >
                <Field
                    name="installationSecret"
                    autoComplete="off"
                    label={tx("Installation secret")}
                    type="password"
                    hint={tx("由部署 VeriQ 的运维人员提供，仅用于首次创建系统管理员。")}
                />
                <Field
                    name="email"
                    label={tx("Administrator email")}
                    type="email"
                    hint={tx("Account email guidance")}
                />
                <Field name="displayName" label={tx("Display name")} hint={tx("Name shown to other members")} />
                <Field
                    name="password"
                    label={tx("Password (at least 12 characters)")}
                    type="password"
                    minLength={12}
                    hint={tx("至少 12 个字符，建议混用字母、数字与符号。")}
                />
                <Button type="submit" size="regular" pendingLabel={a.busy ? tx("Creating administrator…") : undefined}>
                    {tx("Create administrator")}
                </Button>
            </form>
        </AuthCard>
    );
}
/**
 * The password reset request uses the same confirmation wording to protect email registration status; the actual
 * reset link is issued by an administrator or delivered by email, and the token stays on the separate confirmation
 * page.
 */
export function ResetRequest() {
    useAppLocale();
    const a = useAction();
    return (
        <AuthCard title={tx("Reset your password")}>
            <p>
                {tx(
                    "Ask your system administrator for a short-lived reset link. If email delivery is available, res" +
                        "et instructions will be sent to eligible accounts.",
                )}
            </p>
            <form
                onSubmit={(e) => {
                    const v = values(e);
                    const submitter = (e.nativeEvent as SubmitEvent).submitter;
                    void a.submit(
                        async (complete) => {
                            await accountApi.resetRequest(v.email);
                            complete("If this account is eligible, your administrator can provide reset instructions.");
                        },
                        { waitingFrom: submitter, dismissible: false },
                    );
                }}
            >
                <Field name="email" label={tx("Email")} type="email" hint={tx("Account email guidance")} />
                <Button type="submit" size="regular" pendingLabel={a.busy ? tx("Requesting…") : undefined}>
                    {tx("Request password reset")}
                </Button>
            </form>
            <Link to="/login">{tx("Back to sign in")}</Link>
        </AuthCard>
    );
}
/**
 * Clears the URL fragment immediately after reading the one-time token, removes the consumed form on successful
 * submission, and refreshes the session; the user then returns to sign-in.
 */
export function ResetConfirm() {
    // A second link may change only the fragment. Discard the previous form, including its input and receipt.
    const [revision, setRevision] = useState(0);
    useLayoutEffect(() => {
        const replaceForm = () => setRevision((current) => current + 1);
        window.addEventListener("hashchange", replaceForm);
        return () => window.removeEventListener("hashchange", replaceForm);
    }, []);
    return <ResetPasswordForm key={revision} />;
}

function ResetPasswordForm() {
    useAppLocale();
    const auth = useContext(Auth);
    const [token, setToken] = useState<string | null>(
        () => new URLSearchParams(location.hash.slice(1)).get("token") ?? "",
    );
    const signIn = useRef<HTMLAnchorElement>(null);
    const updated = "Password updated. Your previous sessions have been revoked. Sign in with your new password.";
    const a = useAction();
    useLayoutEffect(() => {
        history.replaceState(history.state, "", location.pathname);
    }, []);
    return (
        <AuthCard title={tx("Choose a new password")}>
            {token === null ? (
                <p role="status">{tx(updated)}</p>
            ) : !token ? (
                <p role="alert">{tx("This reset link is missing its token. Ask your administrator for a new link.")}</p>
            ) : (
                <form
                    onSubmit={(e) => {
                        const v = values(e);
                        const submitter = (e.nativeEvent as SubmitEvent).submitter;
                        void a.submit(
                            async (complete) => {
                                await accountApi.resetConfirm({ token, newPassword: v.newPassword });
                                if (complete(updated, () => signIn.current?.focus())) setToken(null);
                                await auth.refresh();
                            },
                            { waitingFrom: submitter, dismissible: false },
                        );
                    }}
                >
                    <Field
                        name="newPassword"
                        label={tx("New password (at least 12 characters)")}
                        type="password"
                        minLength={12}
                        hint={tx("至少 12 个字符，建议混用字母、数字与符号。")}
                    />
                    <Button type="submit" size="regular" pendingLabel={a.busy ? tx("Updating…") : undefined}>
                        {tx("Update password")}
                    </Button>
                </form>
            )}
            <Link ref={signIn} to="/login">
                {tx("Sign in")}
            </Link>
        </AuthCard>
    );
}
