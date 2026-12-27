//! Return byte ranges only. The caller owns file selection and the original
//! bytes, including line endings and Unicode before each comment.
use lexer::{FrontmatterAllowed, TokenKind};
use std::io::{self, Read};

fn ranges(source: &str) -> Result<Vec<(usize, usize)>, &'static str> {
    // Reject malformed token streams before reporting any valid prefix. Tokens
    // inside macro bodies are still lexed, without resolving or running macros.
    syn::parse_file(source).map_err(|_| "Invalid Rust syntax")?;
    let mut comments = Vec::new();
    let mut offset = 0;
    for token in lexer::tokenize(source, FrontmatterAllowed::No) {
        let limit = offset + token.len as usize;
        match token.kind {
            TokenKind::LineComment { .. }
            | TokenKind::BlockComment {
                terminated: true, ..
            } => {
                // The lexer includes the carriage return in a line token.
                // Keep both bytes of CRLF outside the comment range.
                let end = if source.as_bytes()[limit - 1] == b'\r'
                    && source.as_bytes().get(limit) == Some(&b'\n')
                {
                    limit - 1
                } else {
                    limit
                };
                comments.push((offset, end));
            }
            TokenKind::BlockComment {
                terminated: false, ..
            } => return Err("Unterminated Rust comment"),
            _ => {}
        }
        offset = limit;
    }
    if offset != source.len() {
        return Err("Incomplete Rust input");
    }
    Ok(comments)
}

fn main() -> Result<(), &'static str> {
    let mut input = String::new();
    io::stdin()
        .read_to_string(&mut input)
        .map_err(|_| "Invalid Rust source")?;
    for (offset, limit) in ranges(&input)? {
        println!("{offset} {limit}");
    }
    Ok(())
}

#[test]
fn quoted_delimiters_and_nested_comments_use_original_byte_offsets() {
    let source =
        "fn f(){ log!(r##\"中 // text /* literal */\"##, /*outer /*inner*/ end*/ 3); } // 😀\r\n";
    let parts: Vec<_> = ranges(source)
        .unwrap()
        .into_iter()
        .map(|(a, b)| &source[a..b])
        .collect();
    assert_eq!(parts, ["/*outer /*inner*/ end*/", "// 😀"]);
    for invalid in ["// prefix\n/* open", "fn broken( {", "let text = r#\"//"] {
        assert!(ranges(invalid).is_err());
    }
}
