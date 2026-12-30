//! RFC 3339 on the wire, normalized before filtering or binding SQL DATETIME.
use serde::{Deserializer, de::Error};
use time::{OffsetDateTime, PlainDateTime, UtcOffset, format_description::well_known::Rfc3339};

/// Serialize the supplied offset as part of the timestamp. Values that entered through this module's
/// deserializer are already in UTC. Constructed values retain their own offset.
pub use time::serde::rfc3339::serialize;

// Check the calendar range after shifting the instant. A legal four-digit local year can become year
// minus one or year ten thousand in UTC, depending on which end of the range it is near.
// The representable wire range is wider than the range of some database columns. Storage-specific
// restrictions still belong to the domain that owns the column.
fn normalize<E: Error>(value: OffsetDateTime) -> Result<OffsetDateTime, E> {
    value
        .checked_to_offset(UtcOffset::UTC)
        .filter(|t| (0..=9999).contains(&t.year()))
        .ok_or_else(|| E::custom("UTC timestamp out of range"))
}

/// Parse a required timestamp with an explicit offset and preserve the instant in UTC.
/// A local date and time alone cannot identify an instant during a daylight saving transition. Rejecting
/// a missing offset also makes the result independent of the server's local zone.
/// The returned value preserves fractional seconds. Any rounding imposed by the database must be
/// accounted for when comparing a stored deadline with a value from the request.
pub fn deserialize<'de, D: Deserializer<'de>>(d: D) -> Result<OffsetDateTime, D::Error> {
    normalize(time::serde::rfc3339::deserialize(d)?)
}

/// Serde adapter for nullable bounds such as the end of a report interval.
/// Combine the adapter with Serde's default attribute when omission should mean an open interval. An
/// explicit null reaches the adapter, while a missing field is handled by the enclosing type.
pub mod option {
    use super::*;
    /// An absent instant serializes as null unless the enclosing field opts out of serialization. This
    /// lets request types decide whether wire-level omission carries a separate meaning.
    pub use time::serde::rfc3339::option::serialize;

    /// Normalize every present bound using the required-field rules. A malformed timestamp must remain
    /// an error because treating it as an absent bound would widen a query.
    pub fn deserialize<'de, D: Deserializer<'de>>(
        d: D,
    ) -> Result<Option<OffsetDateTime>, D::Error> {
        time::serde::rfc3339::option::deserialize(d)?
            .map(normalize)
            .transpose()
    }
}

/// Produce the UTC wall-clock fields used by SQL DATETIME bindings.
/// Convert before splitting the calendar date from the clock time. A timestamp just after midnight in a
/// positive offset may belong to the previous UTC day, month or year.
/// The result carries no offset. On readback attach UTC before converting to the user's display zone.
/// Only call this with an instant representable in UTC.
/// A reporting day selected in a user's offset may span two UTC calendar dates.
/// ```
/// use time::{OffsetDateTime, format_description::well_known::Rfc3339};
/// use veriq_clock::{plain, stamp};
/// let local = OffsetDateTime::parse("2025-01-01T00:30:00+02:00", &Rfc3339)?;
/// let stored = plain(local);
/// assert_eq!(stamp(stored.assume_utc()), "2024-12-31T22:30:00Z");
/// # Ok::<(), time::error::Parse>(())
/// ```
pub fn plain(t: OffsetDateTime) -> PlainDateTime {
    let utc = t.to_offset(UtcOffset::UTC);
    PlainDateTime::new(utc.date(), utc.time())
}

/// Format a timestamp already known to fit the RFC 3339 wire representation.
/// The formatter uses the offset carried by the input. Attach UTC explicitly to a database timestamp
/// before calling this function. This helper assumes validation has already happened and will panic on
/// an unrepresentable value.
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
        // Crossing midnight into leap day exercises the date and offset conversion together. Seven
        // microseconds also distinguishes the SQL precision used here from a millisecond-only round
        // trip.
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
        // Exercise the optional bound independently of the valid required timestamp. Both overflow
        // directions, an impossible calendar day and an unspecified offset must reject the entire
        // input.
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
