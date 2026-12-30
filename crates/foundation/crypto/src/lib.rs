//! Bytes shared by verification, approval, idempotency and receipt code.
//! Two byte conventions coexist here. Request fingerprints and stored receipts can be derived from
//! normalized JSON values. Host image approvals cover the exact bytes of a file, including whitespace.
//! Re-encoding a signed file with the request serializer changes the message being verified.
mod canonical_json;
pub use canonical_json::canonical_json;
#[cfg(feature = "image-approval")]
mod image_approval;
#[cfg(feature = "image-approval")]
pub use image_approval::approved_image;
