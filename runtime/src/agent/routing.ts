/**
 * Local environment overrides may only use the three public routing fields already supported by Runtime, and accept no
 * identity, token, header, or execution parameters; after host confirmation they apply only to the current launch, the
 * original signature snapshot stays read-only, and Runtime records dirty and the actual environment.
 */
export type RoutingOverride = { baseURL?: string; apiBaseURL?: string; fixtureBaseURL?: string };

/**
 * The routing override for this execution is a limited projection of the existing Runtime environment parameters,
 * allowing the user to send signed cases to an explicitly confirmed business environment; it does not change resource
 * versions, release inventory, the device control Origin, or any signed bytes of offline packages. The input must be
 * an object, and an array cannot be accepted as configuration with numeric keys. baseURL only affects the business
 * base address used for case navigation. apiBaseURL only affects the business API base address of that execution.
 * fixtureBaseURL only affects the base address used by the existing fixture protocol. Properties outside the three
 * fields are rejected immediately, including headers, token, and executable. Values must be URL strings of bounded
 * length, so the native confirmation dialog never carries unbounded text. The URL constructor handles normalization
 * and parsing, and callers do not use hand-written host-splitting rules. HTTP and HTTPS are the protocols supported by
 * business tests; file, javascript, and custom handlers are not allowed. userinfo would put secrets into a visible URL,
 * so it must be rejected even when the URL is otherwise valid. A fragment is not sent to the server, so keeping it
 * would only make the confirmation content inconsistent with the actual request. A path may be kept because a business
 * API may be deployed at a fixed non-root path. The output contains only validated fields; the prototype and extra
 * members of the original object are not forwarded. Both the host and the standalone background call this function,
 * and each establishes its own boundary rather than trusting that the previous layer already checked. The user
 * confirmation before the final credential send happens in the main process, while Runtime records dirty and the
 * actual environment.
 */
export function routingOverride(input: unknown): RoutingOverride {
    if (!input || typeof input !== "object" || Array.isArray(input)) throw new Error("ROUTING_OVERRIDE_INVALID");
    const output: RoutingOverride = {};
    for (const [key, value] of Object.entries(input)) {
        if (
            !["baseURL", "apiBaseURL", "fixtureBaseURL"].includes(key) ||
            typeof value !== "string" ||
            value.length > 2048
        )
            throw new Error("ROUTING_OVERRIDE_INVALID");
        const url = new URL(value);
        if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.hash)
            throw new Error("ROUTING_OVERRIDE_INVALID");
        output[key as keyof RoutingOverride] = url.href;
    }
    return output;
}
