//! Write one bounded XLSX from the host's authorized identity summaries.
//! Neither DTO keys nor user data can select an archive path, column, relationship or XML element.
use super::{INVALID, MAX, Result, uuid};
use serde_json::Value;
use std::{
    collections::BTreeSet,
    fmt::Write as _,
    io::{Cursor, Write as _},
};
use zip::{CompressionMethod, ZipWriter, write::SimpleFileOptions};

const LIMIT: &str = "ARTIFACT_TOO_LARGE";
const FAILED: &str = "ARTIFACT_EXPORT_FAILED";
const MAX_CELL_UTF16: usize = 32_767;
const SHEET: &str = "xl/worksheets/sheet1.xml";
const XML: &str = "http://schemas.openxmlformats.org/spreadsheetml/2006/main";
const RELS: &str = "http://schemas.openxmlformats.org/package/2006/relationships";
const DOC: &str = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
const MIME: &str = "application/vnd.openxmlformats-officedocument.spreadsheetml";
type Archive = ZipWriter<Cursor<Vec<u8>>>;

fn headers(credentials: bool, chinese: bool) -> &'static [&'static str] {
    match (credentials, chinese) {
        (true, true) => &["引用 Key", "版本 ID", "允许身份", "状态"],
        (true, false) => &["Secret ref", "Version ID", "Allowed identities", "Status"],
        (false, true) => &["类型", "身份路径", "身份字段路径", "版本 ID", "状态"],
        (false, false) => &[
            "Type",
            "Identity path",
            "Identity field path",
            "Version ID",
            "Status",
        ],
    }
}

// Excel interprets _xHHHH_ after XML decoding. Escape the original underscore only, so a
// control character encoded later in this pass still decodes to its original value.
fn literal_token(bytes: &[u8]) -> bool {
    bytes.len() >= 7
        && matches!(bytes[1], b'x' | b'X')
        && bytes[2..6].iter().all(u8::is_ascii_hexdigit)
        && bytes[6] == b'_'
}

fn escape(xml: &mut String, text: &str) -> Result<()> {
    if text.encode_utf16().nth(MAX_CELL_UTF16).is_some() {
        return Err(LIMIT);
    }
    for (offset, c) in text.char_indices() {
        match c {
            '_' if literal_token(&text.as_bytes()[offset..]) => xml.push_str("_x005F_"),
            '&' => xml.push_str("&amp;"),
            '<' => xml.push_str("&lt;"),
            '>' => xml.push_str("&gt;"),
            '\r' => xml.push_str("&#13;"),
            '\t' | '\n' => xml.push(c),
            '\0'..='\u{1f}' | '\u{fffe}' | '\u{ffff}' => {
                write!(xml, "_x{:04x}_", c as u32).map_err(|_| FAILED)?;
            }
            _ => xml.push(c),
        }
    }
    Ok(())
}

fn row(xml: &mut String, number: usize, values: &[&str]) -> Result<()> {
    if !matches!(values.len(), 4 | 5) {
        return Err(INVALID);
    }
    xml.clear();
    write!(xml, "<row r=\"{number}\">").map_err(|_| FAILED)?;
    // Only these two fixed layouts can reach this writer. Formula markers remain literal text.
    for (letter, text) in ('A'..='E').zip(values) {
        write!(
            xml,
            "<c r=\"{letter}{number}\" t=\"inlineStr\"><is><t xml:space=\"preserve\">"
        )
        .map_err(|_| FAILED)?;
        escape(xml, text)?;
        xml.push_str("</t></is></c>");
    }
    xml.push_str("</row>");
    Ok(())
}

fn allowed_names(value: &Value) -> Result<String> {
    let items = value.as_array().ok_or(INVALID)?;
    if !(1..=100).contains(&items.len()) {
        return Err(INVALID);
    }
    let mut seen = BTreeSet::new();
    let mut names = String::new();
    for item in items {
        let name = item.as_str().ok_or(INVALID)?;
        if name.trim().is_empty()
            || name.contains('\0')
            || name.chars().nth(100).is_some()
            || !seen.insert(name)
        {
            return Err(INVALID);
        }
        if !names.is_empty() {
            names.push_str(", ");
        }
        names.push_str(name);
    }
    Ok(names)
}

fn summary(
    xml: &mut String,
    number: usize,
    data: &Value,
    credentials: bool,
    chinese: bool,
) -> Result<()> {
    let version = uuid(data["versionId"].as_str().ok_or(INVALID)?).map_err(|_| INVALID)?;
    let status = match (chinese, data["revoked"].as_bool().ok_or(INVALID)?) {
        (true, true) => "已吊销",
        (true, false) => "有效",
        (false, true) => "Revoked",
        (false, false) => "Active",
    };
    if credentials {
        let key = data["secretRef"].as_str().ok_or(INVALID)?;
        if key.trim().is_empty() || key.len() > 160 || key.contains('\0') {
            return Err(INVALID);
        }
        let names = allowed_names(&data["allowedIdentityIds"])?;
        row(xml, number, &[key, version, &names, status])
    } else {
        // Browser login configuration also contains origins and locators. Do not serialize that object.
        let config = &data["configuration"];
        let kind = config["kind"].as_str().ok_or(INVALID)?;
        let path = config["identityPath"].as_str().ok_or(INVALID)?;
        let pointer = config["identityPointer"].as_str().ok_or(INVALID)?;
        if !matches!(kind, "HTTP_BEARER" | "HTTP_SESSION" | "BROWSER_SSO")
            || !path.starts_with('/')
            || path.starts_with("//")
            || path.bytes().any(|b| b == b'\\' || b.is_ascii_control())
            || (!pointer.is_empty() && !pointer.starts_with('/'))
            || pointer.contains('\0')
            || pointer
                .split('~')
                .skip(1)
                .any(|part| !part.starts_with(['0', '1']))
        {
            return Err(INVALID);
        }
        row(xml, number, &[kind, path, pointer, version, status])
    }
}

fn begin(archive: &mut Archive, path: &str) -> Result<()> {
    let options = SimpleFileOptions::default().compression_method(CompressionMethod::Deflated);
    archive.start_file(path, options).map_err(|_| FAILED)
}

fn append(archive: &mut Archive, remaining: &mut usize, xml: &str) -> Result<()> {
    *remaining = remaining.checked_sub(xml.len()).ok_or(LIMIT)?;
    archive.write_all(xml.as_bytes()).map_err(|_| FAILED)
}

fn parts() -> [(&'static str, String); 4] {
    [
        (
            "[Content_Types].xml",
            format!(
                "<Types xmlns=\"http://schemas.openxmlformats.org/package/2006/content-types\">\
             <Default Extension=\"rels\" ContentType=\"application/vnd.openxmlformats-package.relationships+xml\"/>\
             <Override PartName=\"/xl/workbook.xml\" ContentType=\"{MIME}.sheet.main+xml\"/>\
             <Override PartName=\"/{SHEET}\" ContentType=\"{MIME}.worksheet+xml\"/></Types>"
            ),
        ),
        (
            "_rels/.rels",
            format!(
                "<Relationships xmlns=\"{RELS}\">\
             <Relationship Id=\"rId1\" Type=\"{DOC}/officeDocument\" Target=\"xl/workbook.xml\"/>\
             </Relationships>"
            ),
        ),
        (
            "xl/workbook.xml",
            format!(
                "<workbook xmlns=\"{XML}\" xmlns:r=\"{DOC}\"><sheets>\
             <sheet name=\"Sheet1\" sheetId=\"1\" r:id=\"rId1\"/></sheets></workbook>"
            ),
        ),
        (
            "xl/_rels/workbook.xml.rels",
            format!(
                "<Relationships xmlns=\"{RELS}\">\
             <Relationship Id=\"rId1\" Type=\"{DOC}/worksheet\" Target=\"worksheets/sheet1.xml\"/>\
             </Relationships>"
            ),
        ),
    ]
}

/// Encode only the selected version metadata after the host has checked all authorized pages.
/// The caller must recheck download permission before publishing the completed bytes.
pub(super) fn encode(credentials: bool, chinese: bool, rows: &[Value]) -> Result<Vec<u8>> {
    if rows.is_empty() {
        return Err(INVALID);
    }
    // Four inline cells per row exhaust the XML budget before a second worksheet could be needed.
    if rows.len() > 1_048_575 {
        return Err(LIMIT);
    }
    let mut archive = ZipWriter::new(Cursor::new(Vec::new()));
    let mut remaining = MAX;
    for (path, xml) in parts() {
        begin(&mut archive, path)?;
        append(&mut archive, &mut remaining, &xml)?;
    }
    begin(&mut archive, SHEET)?;
    let mut xml = format!("<worksheet xmlns=\"{XML}\"><sheetData>");
    append(&mut archive, &mut remaining, &xml)?;
    row(&mut xml, 1, headers(credentials, chinese))?;
    append(&mut archive, &mut remaining, &xml)?;
    for (index, data) in rows.iter().enumerate() {
        summary(&mut xml, index + 2, data, credentials, chinese)?;
        append(&mut archive, &mut remaining, &xml)?;
    }
    append(&mut archive, &mut remaining, "</sheetData></worksheet>")?;
    let bytes = archive.finish().map_err(|_| FAILED)?.into_inner();
    if bytes.len() > MAX {
        return Err(LIMIT);
    }
    Ok(bytes)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::io::Read;

    const ID: &str = "20304852-34eb-4427-8c9d-e5efd200041a";

    fn credential() -> Value {
        json!({
            "secretRef":"fixture.key","versionId":ID,"allowedIdentityIds":["second","first"],"revoked":false,
            "createdAt":"2026-01-01T00:00:00Z","value":{"password":"excluded-marker"}
        })
    }

    fn adapter() -> Value {
        json!({
            "versionId": ID, "revoked": true, "contentHash":"excluded-marker",
            "configuration":{
                "kind":"HTTP_SESSION","identityPath":"/v1/me","identityPointer":"/id",
                "loginPath":"/excluded-marker", "passwordLocator":{"label":"excluded-marker"}
            }
        })
    }

    // Read every member. A secret hidden in auxiliary XML would still travel with the workbook.
    fn sheet(credentials: bool, chinese: bool, rows: &[Value]) -> String {
        let bytes = encode(credentials, chinese, rows).unwrap();
        let mut zip = zip::ZipArchive::new(Cursor::new(bytes)).unwrap();
        assert_eq!(zip.len(), 5);
        let mut sheet = String::new();
        for path in [
            "[Content_Types].xml",
            "_rels/.rels",
            "xl/workbook.xml",
            "xl/_rels/workbook.xml.rels",
            SHEET,
        ] {
            let mut value = String::new();
            zip.by_name(path)
                .unwrap()
                .read_to_string(&mut value)
                .unwrap();
            assert!(!value.contains("excluded-marker"));
            assert!(!value.contains("TargetMode=\"External\""));
            match path {
                "[Content_Types].xml" => {
                    assert!(value.contains("spreadsheetml.sheet.main+xml"));
                    assert!(value.contains("spreadsheetml.worksheet+xml"));
                }
                "_rels/.rels" => assert!(value.contains("Target=\"xl/workbook.xml\"")),
                "xl/workbook.xml" => assert!(value.contains("sheetId=\"1\" r:id=\"rId1\"")),
                "xl/_rels/workbook.xml.rels" => {
                    assert!(value.contains("Target=\"worksheets/sheet1.xml\""))
                }
                _ => sheet = value,
            }
        }
        assert!(sheet.ends_with("</sheetData></worksheet>"));
        assert_eq!(sheet.matches("<row ").count(), rows.len() + 1);
        assert!(!sheet.contains("<f"));
        sheet
    }

    fn cells(xml: &str) -> Vec<&str> {
        xml.split("<t xml:space=\"preserve\">")
            .skip(1)
            .map(|s| s.split_once("</t>").unwrap().0)
            .collect()
    }

    #[test]
    fn credential_columns_preserve_allowed_identity_order_and_localized_status() {
        let mut revoked = credential();
        revoked["revoked"] = json!(true);
        revoked["versionId"] = json!("20304852-34eb-4427-8c9d-e5efd200041b");
        let rows = [credential(), revoked];
        let en = sheet(true, false, &rows);
        assert_eq!(
            cells(&en),
            [
                "Secret ref",
                "Version ID",
                "Allowed identities",
                "Status",
                "fixture.key",
                ID,
                "second, first",
                "Active",
                "fixture.key",
                "20304852-34eb-4427-8c9d-e5efd200041b",
                "second, first",
                "Revoked"
            ]
        );
        assert!(en.contains("<c r=\"D3\" t=\"inlineStr\">"));
        assert!(!en.contains("2026-01-01"));
        let zh = sheet(true, true, &rows);
        assert_eq!(
            &cells(&zh)[..4],
            ["引用 Key", "版本 ID", "允许身份", "状态"]
        );
        assert_eq!(cells(&zh)[7], "有效");
        assert_eq!(cells(&zh)[11], "已吊销");
    }

    #[test]
    fn adapter_columns_exclude_login_configuration_and_accept_the_root_pointer() {
        let zh = sheet(false, true, &[adapter()]);
        assert_eq!(
            cells(&zh),
            [
                "类型",
                "身份路径",
                "身份字段路径",
                "版本 ID",
                "状态",
                "HTTP_SESSION",
                "/v1/me",
                "/id",
                ID,
                "已吊销"
            ]
        );
        for kind in ["HTTP_BEARER", "HTTP_SESSION", "BROWSER_SSO"] {
            let mut item = adapter();
            item["configuration"]["kind"] = json!(kind);
            item["configuration"]["identityPointer"] = json!("");
            let en = sheet(false, false, &[item]);
            assert_eq!(
                cells(&en),
                [
                    "Type",
                    "Identity path",
                    "Identity field path",
                    "Version ID",
                    "Status",
                    kind,
                    "/v1/me",
                    "",
                    ID,
                    "Revoked"
                ]
            );
            assert!(en.contains("<c r=\"E2\" t=\"inlineStr\">"));
        }
    }

    #[test]
    fn formula_prefixes_and_markup_stay_inside_a_single_literal_text_cell() {
        let mut item = credential();
        item["allowedIdentityIds"] =
            json!(["=1+1", "-1", "+2", "@name", "</t><f>0</f>&", "a\r\n\tb"]);
        let xml = sheet(true, false, &[item]);
        assert_eq!(xml.matches("t=\"inlineStr\"").count(), 8);
        assert_eq!(
            cells(&xml)[6],
            "=1+1, -1, +2, @name, &lt;/t&gt;&lt;f&gt;0&lt;/f&gt;&amp;, a&#13;\n\tb"
        );
    }

    #[test]
    fn ooxml_escape_tokens_are_protected_before_control_characters_are_encoded() {
        let mut xml = String::new();
        escape(
            &mut xml,
            "_x0001_ _XABcd_ _xnope_ _x005F_\u{1}\u{b}\u{fffe}\u{ffff}",
        )
        .unwrap();
        assert_eq!(
            xml,
            "_x005F_x0001_ _x005F_XABcd_ _xnope_ _x005F_x005F__x0001__x000b__xfffe__xffff_"
        );
    }

    #[test]
    fn utf16_cell_limits_and_uncompressed_byte_limits_reject_partial_output() {
        let mut item = adapter();
        let pointer = format!("/{}", "😀".repeat(16_383));
        item["configuration"]["identityPointer"] = json!(pointer);
        assert_eq!(
            cells(&sheet(false, false, std::slice::from_ref(&item)))[7],
            pointer
        );
        item["configuration"]["identityPointer"] = json!(format!("{pointer}a"));
        assert_eq!(encode(false, false, &[adapter(), item]), Err(LIMIT));
        let mut archive = ZipWriter::new(Cursor::new(Vec::new()));
        begin(&mut archive, SHEET).unwrap();
        let mut remaining = 3;
        append(&mut archive, &mut remaining, "界").unwrap();
        assert_eq!(remaining, 0);
        assert_eq!(append(&mut archive, &mut remaining, "a"), Err(LIMIT));
        archive.finish().unwrap();
    }

    #[test]
    fn a_malformed_late_row_fails_the_entire_export_without_disclosing_data() {
        assert_eq!(encode(true, false, &[]), Err(INVALID));
        for (field, bad) in [
            ("revoked", json!("false")),
            ("versionId", json!("excluded-marker")),
            ("secretRef", json!("  ")),
            ("allowedIdentityIds", json!([])),
            ("allowedIdentityIds", json!(["id", "id"])),
            ("allowedIdentityIds", json!(["id", " "])),
            ("allowedIdentityIds", json!([{"secret":"excluded-marker"}])),
            ("allowedIdentityIds", json!(["a".repeat(101)])),
        ] {
            let mut row = credential();
            row[field] = bad;
            assert_eq!(encode(true, false, &[credential(), row]), Err(INVALID));
        }
        for (field, bad) in [
            ("kind", json!("OTHER")),
            ("identityPath", json!("//foreign")),
            ("identityPath", Value::Null),
            ("identityPointer", json!("/key~2")),
            ("identityPointer", json!({"password":"excluded-marker"})),
        ] {
            let mut row = adapter();
            row["configuration"][field] = bad;
            assert_eq!(encode(false, false, &[adapter(), row]), Err(INVALID));
        }
        assert_eq!(encode(true, true, &[adapter()]), Err(INVALID));
        assert_eq!(encode(false, true, &[credential()]), Err(INVALID));
    }
}
