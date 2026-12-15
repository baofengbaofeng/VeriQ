//! VeriQ v1 uses compact serde_json encoding with Rust string key ordering.
//! Keep those bytes stable when Cargo unifies a dependency's preserve_order
//! feature. Array positions and number and string representations stay intact.
use serde_json::Value;

/// Consume a JSON tree and sort every object recursively, including objects
/// inside arrays. This preserves the original ordered-map encoding.
pub fn canonical_json(mut value: Value) -> String {
    value.sort_all_objects();
    value.to_string()
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    #[test]
    fn driver_features_cannot_change_signed_or_replayed_bytes() {
        let original = json!({"z":1,"a":[{"text":"第二段","cursor":2},true]});
        let expected = r#"{"a":[{"cursor":2,"text":"第二段"},true],"z":1}"#;
        assert_eq!(canonical_json(original), expected);
        assert_eq!(
            canonical_json(serde_json::from_str(expected).unwrap()),
            expected
        );
        assert_ne!(canonical_json(json!([2, 1])), canonical_json(json!([1, 2])));
    }
}
