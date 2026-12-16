export declare class ProtectedStrings {
    add(value: string): void;
    redact(text: string): string;
    sensitiveKeys(value: object, fixed?: ReadonlySet<string>): boolean;
}
