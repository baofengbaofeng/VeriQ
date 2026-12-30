/**
 * Represent one logical CSV record with the physical line on which it began. A quoted cell may span
 * several lines, so record position and line number can diverge.
 */
export type CsvRecord = { line: number; cells: readonly string[] };

/**
 * Character scanning preserves newlines, commas, and doubled quotes inside quotes; after a closing quote, only a
 * delimiter or end of line is accepted, so malformed input is not swallowed.
 * Each record remembers its starting line number, and a trailing newline at end of file does not create an extra
 * empty record.
 */
export function* csvRecords(
    text: string,
    onMalformed: (line: number, header: string | undefined) => void,
): Generator<CsvRecord> {
    let headers: string[] | undefined;
    // Use the number of completed cells as the failing column index. A malformed first record has no
    // known header yet, and later rows may extend beyond the original headings.
    const malformed = () => onMalformed(start, headers?.[cells.length]);
    let cells: string[] = [],
        cell = "",
        quoted = false,
        closed = false,
        line = 1,
        start = 1;
    const finish = () => {
        // Skip only an unquoted, standalone blank line; delimiters and quotes can explicitly represent real empty
        // values, which should still participate in field inference.
        let record: CsvRecord | undefined;
        if (cells.length || closed || cell.trim()) {
            cells.push(cell);
            record = { line: start, cells };
            // Use the first emitted record for diagnostics while still yielding it to the caller.
            // Leading blank lines must not become the source of column names.
            headers ??= cells;
        }
        cells = [];
        cell = "";
        closed = false;
        return record;
    };
    for (let i = 0; i < text.length; i++) {
        const c = text[i];
        if (quoted) {
            if (c === '"') {
                // A doubled quote contributes one literal character. Consume the second quote here so
                // it cannot close the quoted field on the following iteration.
                if (text[i + 1] === '"') {
                    cell += '"';
                    i++;
                } else {
                    quoted = false;
                    closed = true;
                }
            } else {
                // Preserve embedded line endings exactly while counting CRLF as one physical line. A
                // later malformed record still needs a source location that matches the editor.
                if (c === "\n" || (c === "\r" && text[i + 1] !== "\n")) line++;
                cell += c;
            }
        } else if (c === ",") {
            cells.push(cell);
            cell = "";
            closed = false;
        } else if (c === "\r" || c === "\n") {
            if (c === "\r" && text[i + 1] === "\n") i++;
            const record = finish();
            if (record) yield record;
            start = ++line;
        } else if (c === '"' && !cell && !closed) quoted = true;
        else if (closed || c === '"') {
            malformed();
            return;
        } else cell += c;
    }
    // An open quoted field at end of input is incomplete. Do not emit its partial contents, even when
    // earlier complete records have already been yielded.
    if (quoted) malformed();
    else {
        const record = finish();
        if (record) yield record;
    }
}
