import ts from "typescript";
import { displayWidth, maximumWidth } from "./display-width.ts";

/**
 * The generator uniformly puts real block comment boundaries on their own lines and splits the body or type
 * declarations only when the display column width exceeds the limit; lexical units such as strings are always
 * preserved.
 * Keeps the original formatting of ordinary generated lines so the read-only generation check and source
 * distribution produce the same result.
 */
export function limitGeneratedWidth(content: string): string {
    const scanner = ts.createScanner(ts.ScriptTarget.Latest, false, ts.LanguageVariant.Standard, content);
    const replacements: { start: number; end: number; text: string }[] = [];
    for (let kind = scanner.scan(); kind !== ts.SyntaxKind.EndOfFileToken; kind = scanner.scan()) {
        if (kind !== ts.SyntaxKind.MultiLineCommentTrivia && kind !== ts.SyntaxKind.SingleLineCommentTrivia) continue;
        const start = scanner.getTokenPos();
        const end = scanner.getTextPos();
        const lineStart = content.lastIndexOf("\n", start - 1) + 1;
        const lineEnd = content.indexOf("\n", end);
        const indent = content.slice(lineStart, start);
        const comment = content.slice(start, end);
        const block = kind === ts.SyntaxKind.MultiLineCommentTrivia;
        const suffix = content.slice(end, lineEnd < 0 ? content.length : lineEnd);
        if (indent.trim() || suffix.trim()) continue;
        if (!block && !comment.split("\n").some((line) => displayWidth(indent + line) > maximumWidth)) continue;
        const opening = comment.startsWith("/**") ? "/**" : block ? "/*" : "//";
        const text = block ? comment.slice(opening.length, -2) : comment.slice(2);
        const bodyLines = text.split("\n").map((line) => line.trimStart().replace(/^\* ?/, "").trimEnd());
        while (bodyLines.length && !bodyLines[0]) bodyLines.shift();
        while (bodyLines.length && !bodyLines[bodyLines.length - 1]) bodyLines.pop();
        const rows: string[] = block ? [opening] : [];
        for (const body of bodyLines) {
            if (!body) {
                rows.push(block ? " *" : "//");
                continue;
            }
            const prefix = block ? " * " : "// ";
            rows.push(...wrapWords(body, maximumWidth - displayWidth(indent + prefix)).map((part) => prefix + part));
        }
        if (block) rows.push(" */");
        replacements.push({ start, end, text: rows.join("\n" + indent) });
    }
    let result = content;
    for (const replacement of replacements.reverse()) {
        result = result.slice(0, replacement.start) + replacement.text + result.slice(replacement.end);
    }
    return result
        .split("\n")
        .flatMap((line) => {
            if (displayWidth(line) <= maximumWidth) return [line];
            const indent = line.match(/^\s*/)?.[0] ?? "";
            const continuation = indent + "    ";
            const lines: string[] = [];
            let remainder = line;
            while (displayWidth(remainder) > maximumWidth) {
                const tokens = ts.createScanner(ts.ScriptTarget.Latest, true, ts.LanguageVariant.Standard, remainder);
                let boundary = 0;
                let preferredBoundary = 0;
                for (let kind = tokens.scan(); kind !== ts.SyntaxKind.EndOfFileToken; kind = tokens.scan()) {
                    const position = tokens.getTextPos();
                    if (displayWidth(remainder.slice(0, position)) > maximumWidth) break;
                    boundary = position;
                    if (kind === ts.SyntaxKind.CommaToken || kind === ts.SyntaxKind.OpenBraceToken) {
                        preferredBoundary = position;
                    } else if (kind === ts.SyntaxKind.BarToken) {
                        preferredBoundary = tokens.getTokenPos();
                    }
                }
                boundary = preferredBoundary || boundary;
                if (!boundary || !remainder.slice(boundary).trim()) {
                    throw new Error("Generated source contains a token wider than 120 display columns");
                }
                lines.push(remainder.slice(0, boundary).trimEnd());
                remainder = continuation + remainder.slice(boundary).trimStart();
            }
            return [...lines, remainder];
        })
        .join("\n");
}

/**
 * Splits generated documentation prose by existing whitespace, measuring Chinese fragments character by character
 * for display width and keeping technical names and links continuous when a complete word fits.
 * This only changes the physical line wrapping of generated comments and does not participate in Schema or
 * business value computation.
 */
function wrapWords(text: string, width: number): string[] {
    const rows: string[] = [];
    let remainder = text;
    while (displayWidth(remainder) > width) {
        let columns = 0;
        let length = 0;
        for (const character of remainder) {
            columns += displayWidth(character);
            if (columns > width) break;
            length += character.length;
        }
        const space = remainder.lastIndexOf(" ", length);
        if (space > 0) length = space;
        rows.push(remainder.slice(0, length).trimEnd());
        remainder = remainder.slice(length).trimStart();
    }
    if (remainder) rows.push(remainder);
    return rows;
}
