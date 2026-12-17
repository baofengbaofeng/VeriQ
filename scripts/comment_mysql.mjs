/**
 * Extract comments under the migration runner's fixed MySQL lexical conventions.
 * The database validates statement syntax separately. A client directive or mode change
 * would make the interpretation of later delimiters uncertain, so reject the whole file.
 */
import fs from "node:fs";
import { createRequire } from "node:module";

/**
 * Preserve the failing line without exposing SQL or a lexer's source excerpt.
 */
export class MySQLCommentError extends Error {
    constructor(category, line = 1) {
        super(category);
        this.line = line;
    }
}

/**
 * Load only for SQL files and require the audited lexer version before registering any rules.
 * An error token lets the caller report the offending line without printing the input.
 */
function createLexer() {
    const require = createRequire(import.meta.url);
    try {
        const metadata = JSON.parse(fs.readFileSync(require.resolve("moo/package.json"), "utf8"));
        if (metadata.version !== "0.5.3") throw new MySQLCommentError("MySQL lexer version mismatch");
        const moo = require("moo");
        return moo.compile({
            lineComment: /(?:#|--(?=[ \t\r\n]))[^\r\n]*/,
            blockComment: { match: /\/\*[\s\S]*?\*\//, lineBreaks: true },
            /**
             * A doubled quote belongs to the literal. Requiring a single closing delimiter
             * prevents backtracking to a shorter string when the last escaped quote reaches EOF.
             * Backticks allow only doubling, while string values also allow backslash escapes.
             */
            single: { match: /'(?:''|\\[\s\S]|[^'\\])*'(?!')/, lineBreaks: true },
            double: { match: /"(?:""|\\[\s\S]|[^"\\])*"(?!")/, lineBreaks: true },
            quotedName: { match: /`(?:``|[^`])*`(?!`)/, lineBreaks: true },
            whitespace: { match: /[ \t\r\n]+/, lineBreaks: true },
            dollarQuote: /\$(?:[A-Za-z_][A-Za-z_0-9]*)?\$/,
            name: /[a-zA-Z_0-9$\u0080-\ud7ff\ue000-\uffff]+/,
            punctuation: /(?!\/\*)[!%&*+,\-./:;<=>?@^|~(){}]/,
            invalid: moo.error,
        });
    } catch (error) {
        if (error instanceof MySQLCommentError) throw error;
        throw new MySQLCommentError("MySQL lexer dependency unavailable");
    }
}

/**
 * A quoted column can legitimately share a client command's name.
 * The SQL mode variable remains significant even when the spelling is quoted.
 */
function validateName(token, text, statement, previous) {
    const name = token.text.replace(/^`+|`+$/g, "").toLowerCase();
    if (name === "sql_mode") throw new MySQLCommentError("Unsupported MySQL lexical mode", token.line);
    // Migrations use an unquoted source column in declarations, checks and composite keys.
    // A bare command or a file argument cannot qualify as one of those identifier positions.
    if (
        name === "source" &&
        statement[0] === "create" &&
        statement[1] === "table" &&
        (previous === "," || previous === "(")
    ) {
        const following = text.slice(token.offset + token.text.length);
        if (/^(?:[ \t]*[,)]|[ \t]+(?:mediumtext\b|(?:varchar|in)[ \t]*\())/i.test(following)) return;
    }
    if (token.type === "name" && (name === "delimiter" || name === "source")) {
        throw new MySQLCommentError("Unsupported MySQL client directive", token.line);
    }
}

/**
 * Preserve complete token coverage in UTF-8 even though the lexer indexes UTF-16 strings.
 * Physical line boundaries are restricted before tokenization, including inside quoted strings.
 * Executable comments change SQL behavior and optimizer hints remain in the code denominator.
 */
export function commentSpans(source) {
    let text;
    try {
        text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(source);
    } catch {
        throw new MySQLCommentError("Invalid UTF-8");
    }
    for (let i = 0; i < text.length; i++) {
        const code = text.charCodeAt(i);
        if (
            (code < 32 && !"\r\n\t".includes(text[i])) ||
            (text[i] === "\r" && text[i + 1] !== "\n") ||
            code === 127 ||
            code === 133 ||
            code === 0x2028 ||
            code === 0x2029
        ) {
            const line = text.slice(0, i).split("\n").length;
            throw new MySQLCommentError("Unsupported MySQL line terminator or control character", line);
        }
    }
    const lexer = createLexer().reset(text);
    const spans = [];
    let offset = 0;
    let units = 0;
    const statement = [];
    let previous;
    for (const token of lexer) {
        const { type, text: value, line } = token;
        const raw = Buffer.from(value);
        const limit = offset + raw.length;
        if (token.offset !== units || !raw.length || !source.subarray(offset, limit).equals(raw)) {
            throw new MySQLCommentError("Invalid MySQL token span", line);
        }
        if (type === "lineComment" || type === "blockComment") {
            if (value.startsWith("/*!")) throw new MySQLCommentError("Unsupported MySQL executable comment", line);
            if (type === "blockComment" && value.slice(2, -2).includes("/*")) {
                throw new MySQLCommentError("Unsupported MySQL nested comment", line);
            }
            if (!value.startsWith("/*+")) spans.push([offset, limit, raw]);
        } else if (type === "name" || type === "quotedName") {
            validateName(token, text, statement, previous);
        } else if (type === "dollarQuote") {
            throw new MySQLCommentError("Unsupported MySQL lexical input", line);
        } else if (type === "invalid") {
            throw new MySQLCommentError("Invalid MySQL lexical input", line);
        }
        if (type !== "whitespace" && type !== "lineComment" && type !== "blockComment") {
            if (value === ";") statement.length = 0;
            else if (statement.length < 2) statement.push(value.toLowerCase());
            previous = value;
        }
        offset = limit;
        units += value.length;
    }
    if (offset !== source.length) throw new MySQLCommentError("Invalid MySQL token coverage", lexer.line);
    return spans;
}
