use super::*;
use std::collections::BTreeSet;
pub(super) fn selection(raw: &str, allowed: &[&str]) -> Result<()> {
    if raw.is_empty() {
        return Ok(());
    }
    let mut seen = BTreeSet::new();
    checked(
        raw.split(',')
            .all(|v| allowed.contains(&v) && seen.insert(v)),
        INVALID,
    )
}
pub(super) fn pagination(page: Option<i64>, size: Option<i64>, q: &str) -> Result<(i64, i64)> {
    let (p, n) = (page.unwrap_or(1), size.unwrap_or(20));
    checked(
        (1..=1000000).contains(&p) && (1..=100).contains(&n) && q.len() <= 512,
        INVALID,
    )?;
    Ok((p, n))
}
pub(super) fn order(raw: &str, allowed: &[(&str, &str)], tie: &str) -> Result<String> {
    let mut seen = BTreeSet::new();
    let mut terms = vec![];
    if !raw.is_empty() {
        for entry in raw.split(',') {
            let (name, dir) = entry.split_once(':').ok_or(INVALID)?;
            checked(matches!(dir, "asc" | "desc") && seen.insert(name), INVALID)?;
            let col = allowed.iter().find(|p| p.0 == name).ok_or(INVALID)?.1;
            terms.push(format!("{col} {dir}"));
        }
    }
    terms.push(tie.to_owned());
    Ok(terms.join(","))
}
pub(super) fn envelope(items: Vec<Value>, p: i64, n: i64, total: i64) -> Value {
    json!({"items":items,"page":p,"size":n,"total":total,"totalPages":(total+n-1)/n})
}
