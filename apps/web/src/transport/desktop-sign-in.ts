/**
 * Browser approval can return only a one-use code to a high port on IPv4 loopback.
 */
export function desktopChallenge(fragment: string) {
    // The fragment carries only the challenge, state and callback port. Count every entry, including
    // duplicates, before accepting values returned by the first-match URLSearchParams lookup.
    const params = new URLSearchParams(fragment.replace(/^#/, ""));
    const challenge = params.get("desktopChallenge");
    const state = params.get("state");
    const port = params.get("port");
    if (
        params.size !== 3 ||
        !challenge ||
        !/^[A-Za-z0-9_-]{43}$/.test(challenge) ||
        !state ||
        !/^[a-f0-9]{32}$/.test(state) ||
        !port ||
        !/^[1-9][0-9]{3,4}$/.test(port) ||
        Number(port) < 1024 ||
        Number(port) > 65535
    )
        return;
    return { challenge, state, port };
}

/**
 * Build the return URL from a validated desktop challenge and a one-use approval code. The browser
 * controls the loopback address and callback path. The originating client receives its own state back
 * for correlation.
 */
export function callbackLocation(request: NonNullable<ReturnType<typeof desktopChallenge>>, code: string) {
    const url = new URL(`http://127.0.0.1:${request.port}/callback`);
    // Encode the code as a single parameter so reserved characters cannot introduce another field or
    // modify the state returned to the waiting desktop client.
    url.searchParams.set("code", code);
    url.searchParams.set("state", request.state);
    return url.href;
}
