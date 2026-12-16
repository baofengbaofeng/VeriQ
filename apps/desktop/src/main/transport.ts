export function isTransientGateway(status: number): boolean {
    return [502, 503, 504].includes(status);
}

export function isTransientNetworkError(error: unknown): boolean {
    return (
        error instanceof TypeError ||
        (error instanceof DOMException && ["NetworkError", "TimeoutError"].includes(error.name)) ||
        (error instanceof Error &&
            [
                "net::ERR_CONNECTION_CLOSED",
                "net::ERR_CONNECTION_RESET",
                "net::ERR_CONNECTION_REFUSED",
                "net::ERR_CONNECTION_TIMED_OUT",
                "net::ERR_INTERNET_DISCONNECTED",
                "net::ERR_NETWORK_CHANGED",
                "net::ERR_TIMED_OUT",
                "net::ERR_FAILED",
            ].includes(error.message))
    );
}
