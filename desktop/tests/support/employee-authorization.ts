import type { NativeAuthorization } from "../../src/main/auth/oauth.ts";

/**
 * 会话竞态测试只替换已完成的宿主 OAuth 能力，网络响应和真实流仍由每个测试控制，不回退 Cookie 或密码路径。
 */
export function employeeAuthorization(): NativeAuthorization {
    return {
        login: async () => {},
        accessToken: async () => "synthetic-access",
        logout: async () => {},
        cancel: () => {},
    };
}
