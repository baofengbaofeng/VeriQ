//! RFC 3339 on the wire, normalized before filtering or binding SQL DATETIME.
use serde::{Deserializer, de::Error};
use time::{OffsetDateTime, PlainDateTime, UtcOffset, format_description::well_known::Rfc3339};

pub use time::serde::rfc3339::serialize;

fn normalize<E: Error>(value: OffsetDateTime) -> Result<OffsetDateTime, E> {
    value
        .checked_to_offset(UtcOffset::UTC)
        .filter(|t| (0..=9999).contains(&t.year()))
        .ok_or_else(|| E::custom("UTC timestamp out of range"))
}

pub fn deserialize<'de, D: Deserializer<'de>>(d: D) -> Result<OffsetDateTime, D::Error> {
    normalize(time::serde::rfc3339::deserialize(d)?)
}

pub mod option {
    use super::*;
    pub use time::serde::rfc3339::option::serialize;

    pub fn deserialize<'de, D: Deserializer<'de>>(
        d: D,
    ) -> Result<Option<OffsetDateTime>, D::Error> {
        time::serde::rfc3339::option::deserialize(d)?
            .map(normalize)
            .transpose()
    }
}

pub fn plain(t: OffsetDateTime) -> PlainDateTime {
    let utc = t.to_offset(UtcOffset::UTC);
    PlainDateTime::new(utc.date(), utc.time())
}

pub fn stamp(t: OffsetDateTime) -> String {
    t.format(&Rfc3339).expect("UTC date within RFC 3339 range")
}

#[cfg(test)]
mod tests {
    use super::*;
    #[derive(serde::Deserialize, serde::Serialize)]
    struct Sample {
        #[serde(with = "crate")]
        at: OffsetDateTime,
        #[serde(default, with = "crate::option")]
        before: Option<OffsetDateTime>,
    }

    #[test]
    fn wire_offsets_normalize_before_sql_and_preserve_microseconds() {
        let sample: Sample =
            serde_json::from_str(r#"{"at":"2024-03-01T00:05:06.000007+08:00"}"#).unwrap();
        assert_eq!(
            stamp(plain(sample.at).assume_utc()),
            "2024-02-29T16:05:06.000007Z"
        );
        assert_eq!(
            serde_json::to_value(sample).unwrap()["at"],
            "2024-02-29T16:05:06.000007Z"
        );
        for invalid in [
            "9999-12-31T23:59:59-03:00",
            "0000-01-01T00:00:00+02:00",
            "2026-02-29T00:00:00Z",
            "2027-01-01T00:00:00",
        ] {
            let data = serde_json::json!({"at":"2025-01-01T00:00:00Z","before":invalid});
            assert!(serde_json::from_value::<Sample>(data).is_err());
        }
    }
}
