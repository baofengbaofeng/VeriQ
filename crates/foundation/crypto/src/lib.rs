//! Bytes shared by verification, approval, idempotency and receipt code.
mod canonical_json;
pub use canonical_json::canonical_json;
#[cfg(feature = "image-approval")]
mod image_approval;
#[cfg(feature = "image-approval")]
pub use image_approval::approved_image;
