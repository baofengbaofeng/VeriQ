import type { Localize } from "./profile-fields";

const labels: Record<string, [string, string]> = {
    caPem: ["CA 证书（PEM）", "CA certificate (PEM)"],
    host: ["主机", "Host"],
    port: ["端口", "Port"],
    from: ["发件人邮箱", "Sender email"],
    security: ["传输安全", "Transport security"],
    username: ["用户名", "Username"],
    password: ["密码", "Password"],
    issuer: ["签发方", "Issuer"],
    audience: ["受众", "Audience"],
    clientId: ["客户端 ID", "Client ID"],
    scope: ["授权范围", "Scope"],
    jwksUrl: ["公钥地址", "JWKS URL"],
    introspectionUrl: ["令牌检查地址", "Introspection URL"],
    introspectionClientId: ["检查客户端 ID", "Introspection client ID"],
    introspectionSecret: ["检查客户端密钥", "Introspection secret"],
    subjects: ["账号映射", "Subject mapping"],
};
export function fieldLabel(path: string, t: Localize) {
    const label = labels[path] ?? labels[path.split(".").at(-1) ?? ""];
    return label ? t(...label) : path;
}
const hints: Record<string, [string, string]> = {
    host: ["填写 SMTP 域名或 IPv4 地址，不含端口", "Enter the SMTP hostname or IPv4 address without a port"],
    port: ["填写 1 至 65535 的整数，常用 465 或 587", "Use a port from 1 to 65535, typically 465 or 587"],
    from: ["填写允许发信的地址，如 mail@example.com", "Use an authorized address such as mail@example.com"],
    security: [
        "按服务商要求选择，明文仅限本机无认证连接",
        "Choose the relay’s TLS mode. Plaintext is for local use without authentication",
    ],
    caPem: [
        "使用私有证书时粘贴 PEM 格式的 CA 证书，不含私钥。留空使用内置根证书",
        "Paste PEM CA certificates without private keys, or leave blank to use the built-in roots",
    ],
    username: ["需要认证时填写 SMTP 登录名", "Enter the SMTP login if the relay requires authentication"],
    password: ["填写对应的密码或发信授权码", "Enter the SMTP password or app password for this login"],
    issuer: ["填写与令牌 iss 完全一致的签发方地址", "Enter the issuer URL exactly as it appears in the iss claim"],
    audience: ["填写令牌 aud 中标识此服务的值", "Enter the audience identifying this service in the aud claim"],
    clientId: ["填写签发方为登录应用分配的客户端 ID", "Enter the client ID registered for the sign-in app"],
    scope: ["填写一个授权范围，不含空格", "Enter one scope without spaces"],
    jwksUrl: ["填写签发方提供的 JWKS 公钥集地址", "Enter the URL of the issuer’s JSON Web Key Set"],
    introspectionUrl: ["填写用于检查令牌有效性的接口地址", "Enter the URL of the token introspection endpoint"],
    introspectionClientId: ["填写调用令牌检查接口的客户端 ID", "Enter the client ID used for token introspection"],
    introspectionSecret: [
        "填写检查客户端的密钥，变更地址或客户端时须重新填写",
        "Enter the client secret again if the endpoint or client changes",
    ],
    subjects: [
        "每行填写一组 外部账号=员工 UUID，外部账号不可重复",
        "Enter subject=employee UUID, one unique subject per line",
    ],
};
export function hint(path: string, t: Localize) {
    return t(...hints[path.split(".").at(-1) ?? path]);
}
