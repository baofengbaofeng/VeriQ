//! VeriQ v1 uses compact serde_json encoding with Rust string key ordering.
//! Keep those bytes stable when Cargo unifies a dependency's preserve_order
//! feature. Array positions and number and string representations stay intact.
use serde_json::Value;

/// Consume a JSON tree and sort every object recursively, including objects
/// inside arrays. This preserves the original ordered-map encoding.
/// Use this encoding where a VeriQ v1 protocol calls for a stable value fingerprint. Parse and validate
/// the original input first. The value tree cannot recover duplicate object keys or the original spacing
/// of a document. Callers needing both the original value and this encoding should pass a clone.
/// A replay may change field order but must preserve the order in which steps are executed.
/// ```
/// use serde_json::json;
/// use veriq_crypto::canonical_json;
/// let first = json!({"steps": [{"kind": "open", "id": 1}, {"kind": "close", "id": 2}]});
/// let replay = json!({"steps": [{"id": 1, "kind": "open"}, {"id": 2, "kind": "close"}]});
/// assert_eq!(canonical_json(first.clone()), canonical_json(replay));
/// let mut reordered = first.clone();
/// reordered["steps"].as_array_mut().unwrap().reverse();
/// assert_ne!(canonical_json(first), canonical_json(reordered));
/// ```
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
        // The development dependency enables insertion order. Exercise sorting at the root and inside
        // an array so a change to shallow sorting cannot silently invalidate existing receipts.
        let original = json!({"z":1,"a":[{"text":"第二段","cursor":2},true]});
        let expected = r#"{"a":[{"cursor":2,"text":"第二段"},true],"z":1}"#;
        assert_eq!(canonical_json(original), expected);
        assert_eq!(
            canonical_json(serde_json::from_str(expected).unwrap()),
            expected
        );
        // An array can represent an execution matrix. Reordering its members describes different work
        // even when every object in the array is otherwise identical.
        assert_ne!(canonical_json(json!([2, 1])), canonical_json(json!([1, 2])));
    }
}
