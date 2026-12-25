import type { Localize, Schema } from "./profile-fields";

const labels: Record<string, [string, string]> = {
    caPem: ["CA 证书（PEM）", "CA certificate (PEM)"],
    host: ["主机", "Host"],
    port: ["端口", "Port"],
    from: ["发件人邮箱", "Sender email"],
    security: ["传输安全", "Transport security"],
    username: ["用户名", "Username"],
    password: ["密码", "Password"],
    passwordEnv: ["部署密码变量", "Deployment password variable"],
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
export function hint(path: string, spec: Schema, t: Localize) {
    if (path === "subjects") return t("每行填写 外部账号=员工 UUID", "One per line, subject=employee UUID");
    if (spec.type === "array") return t("每行一项", "One per line");
    return undefined;
}
