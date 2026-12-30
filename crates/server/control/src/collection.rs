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
/// Convert inclusive legacy UTC days or precise instants to the same half-open SQL range.
pub(super) fn date_range(
    from: Option<time::Date>,
    to: Option<time::Date>,
    from_at: Option<time::OffsetDateTime>,
    to_at: Option<time::OffsetDateTime>,
) -> Result<(Option<PlainDateTime>, Option<PlainDateTime>)> {
    if from.is_some() || to.is_some() {
        checked(
            from_at.is_none() && to_at.is_none() && from.zip(to).is_none_or(|(a, b)| a <= b),
            INVALID,
        )?;
        // The final representable day has no following midnight.
        return Ok((
            from.map(time::Date::midnight),
            to.and_then(time::Date::next_day).map(time::Date::midnight),
        ));
    }
    checked(
        from_at.zip(to_at).is_none_or(|(a, b)| a < b)
            && [from_at, to_at]
                .into_iter()
                .flatten()
                .all(|t| (1000..=9999).contains(&t.year())),
        INVALID,
    )?;
    Ok((
        from_at.map(veriq_clock::plain),
        to_at.map(veriq_clock::plain),
    ))
}

/// The shared HTTP and SDK default is independent of the number of rows requested by a specific view.
pub(super) fn pagination(page: Option<i64>, size: Option<i64>, q: &str) -> Result<(i64, i64)> {
    let (p, n) = (page.unwrap_or(1), size.unwrap_or(25));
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
