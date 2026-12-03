import type { NativeAuthorization } from "../../src/main/auth/oauth.ts";

/**
 * Session race tests replace only the completed host OAuth capability, while network responses and real streams
 * are still controlled by each test, and the Cookie or password path is not fallen back to.
 */
export function employeeAuthorization(): NativeAuthorization {
    return {
        login: async () => {},
        accessToken: async () => "synthetic-access",
        logout: async () => {},
        cancel: () => {},
    };
}
