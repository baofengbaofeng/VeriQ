// One closed schema per installation setting. Used by the Web form, both API descriptions and Rust.
const text = (maxLength = 1024) => ({ type: "string", pattern: "\\S", maxLength });
const id = {
    type: "string",
    format: "uuid",
    pattern: "^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$",
    not: { const: "00000000-0000-0000-0000-000000000000" },
};
const port = { type: "integer", minimum: 1, maximum: 65535 };
const secret = { ...text(8192), writeOnly: true };
const pem = text(65536);
const choose = (...values) => ({ type: "string", enum: values });
const obj = (properties, required = Object.keys(properties)) => ({
    type: "object",
    additionalProperties: false,
    properties,
    required,
});
const map = (additionalProperties, propertyNames = text(256), minProperties = 1) => ({
    type: "object",
    additionalProperties,
    propertyNames,
    minProperties,
    maxProperties: 1024,
});
const transport = obj(
    {
        security: choose("tls", "starttls", "none"),
        caPem: pem,
        auth: obj({ username: text(128), password: secret, passwordEnv: text(128) }, ["username"]),
    },
    [],
);
const smtp = obj({ host: text(253), port, from: text(254), transport }, ["host", "port", "from"]);
export const profiles = {
    SMTP: smtp,
    EMPLOYEE_OAUTH: obj(
        {
            issuer: text(),
            audience: text(),
            clientId: text(),
            scope: text(),
            jwksUrl: text(),
            introspectionUrl: text(),
            introspectionClientId: text(),
            introspectionSecret: secret,
            subjects: map(id),
        },
        ["issuer", "audience", "clientId", "scope", "jwksUrl", "introspectionUrl", "introspectionClientId", "subjects"],
    ),
};
