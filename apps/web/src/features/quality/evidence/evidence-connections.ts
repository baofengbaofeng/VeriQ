import type { PlatformComponents } from "@veriq/contracts";

type Schemas = PlatformComponents["schemas"];

export const logConnectionKinds = ["LOCAL", "ELK", "SSH"] as const;
export const connectionKindLabel = {
    LOCAL: "Local files",
    ELK: "Elasticsearch",
    SSH: "SSH log files",
    GIT: "Git repository",
    DATABASE: "Database connection",
} as const;
export const repositoryRoleLabel = {
    SOURCE: "Source code repository",
    KNOWLEDGE: "Knowledge repository",
} as const;
export const gitAuthLabel = {
    NONE: "No authentication",
    HTTPS_TOKEN: "HTTPS token",
    SSH_KEY: "SSH key",
} as const;
export const elkAuthLabel = {
    NONE: "No authentication",
    API_KEY: "Elasticsearch API key",
    BASIC: "Username and password",
} as const;

export type LogConnectionKind = (typeof logConnectionKinds)[number];
export type GitSettings = Schemas["EvidenceConnectionGitSettings"];
export type GitRole = GitSettings["role"];
export type GitAuth = GitSettings["auth"];
export type ElkAuth = NonNullable<Schemas["EvidenceConnectionElkSettings"]["auth"]>;
export type EvidenceConnection = Schemas["EvidenceConnectionDTO"];
export type EvidenceConnectionWrite = Schemas["EvidenceConnectionWrite"];
export type EvidenceConnectionUpdate = Schemas["EvidenceConnectionUpdate"];
export type EvidenceConnectionPage = Schemas["EvidenceConnectionPageDTO"];
export type EvidenceConnectionCheck = Schemas["EvidenceConnectionCheckDTO"];
type Settings<Write> = Write extends EvidenceConnectionWrite ? Pick<Write, "kind" | "settings"> : never;
export type EvidenceConnectionSettings = Settings<EvidenceConnectionWrite>;
