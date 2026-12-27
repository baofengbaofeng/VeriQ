/**
 * Browser approval can return only a one-use code to a high port on IPv4 loopback.
 */
export function desktopChallenge(fragment: string) {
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

export function callbackLocation(request: NonNullable<ReturnType<typeof desktopChallenge>>, code: string) {
    const url = new URL(`http://127.0.0.1:${request.port}/callback`);
    url.searchParams.set("code", code);
    url.searchParams.set("state", request.state);
    return url.href;
}
