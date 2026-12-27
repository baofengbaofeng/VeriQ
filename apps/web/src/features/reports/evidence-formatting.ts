const indentation = "  ";
const maxIndentDepth = 80;
const newLineAt = (depth: number) => `\n${indentation.repeat(depth)}`;

/**
 * Change only the whitespace between tokens. Evidence can contain duplicate keys or numbers outside the safe range.
 */
export function formatEvidenceJson(text: string): string {
    // Parsing is a validity check only. Re-serializing its result would merge
    // repeated keys, normalize exponents and round large integer identifiers.
    try {
        JSON.parse(text);
    } catch {
        return text;
    }
    const tokens = text.match(/"(?:[^"\\]|\\[\s\S])*"|[{}[\]:,]|[^"{}[\]:,\s]+/gu) ?? [];
    let depth = 0;
    const lines: string[] = [];
    for (const [index, token] of tokens.entries()) {
        if (token === "{" || token === "[") {
            depth++;
            if (depth > maxIndentDepth) return text;
            const end = token === "{" ? "}" : "]";
            lines.push(token, tokens[index + 1] === end ? "" : newLineAt(depth));
        } else if (token === "}" || token === "]") {
            depth--;
            const start = token === "}" ? "{" : "[";
            lines.push(tokens[index - 1] === start ? "" : newLineAt(depth), token);
        } else if (token === ",") {
            lines.push(token, newLineAt(depth));
        } else {
            lines.push(token === ":" ? ": " : token);
        }
    }
    return lines.join("");
}

const xmlNamespace = "http://www.w3.org/XML/1998/namespace";
const parseErrorNamespace = "http://www.mozilla.org/newlayout/xml/parsererror.xml";

function indentXml(element: Element, depth: number) {
    if (depth >= maxIndentDepth || element.getAttributeNS(xmlNamespace, "space") === "preserve") return;
    const children = Array.from(element.childNodes);
    // Add indentation only to element-only content. Keep mixed or explicitly preserved content intact.
    if (
        !element.childElementCount ||
        children.some(
            (node) =>
                node.nodeType === Node.CDATA_SECTION_NODE ||
                (node.nodeType === Node.TEXT_NODE && /[^\t\n\r ]/u.test(node.textContent ?? "")),
        )
    )
        return;
    const contents = element.ownerDocument.createDocumentFragment();
    for (const child of children) {
        if (child.nodeType === Node.TEXT_NODE) continue;
        if (child instanceof Element) indentXml(child, depth + 1);
        contents.append(newLineAt(depth + 1), child);
    }
    contents.append(newLineAt(depth));
    element.replaceChildren(contents);
}

export function formatEvidenceXml(text: string): string {
    if (/<!DOCTYPE\b/iu.test(text)) return text;
    const xml = new DOMParser().parseFromString(text, "application/xml");
    if (!xml.documentElement || xml.getElementsByTagNameNS(parseErrorNamespace, "parsererror").length) return text;
    indentXml(xml.documentElement, 0);
    const declaration = text.match(/^\s*(<\?xml\s[^?]*\?>)/u)?.[1];
    const serializer = new XMLSerializer();
    const children = Array.from(xml.childNodes, (child) => serializer.serializeToString(child));
    return declaration ? [declaration, ...children].join("\n") : children.join("\n");
}
