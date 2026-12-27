//! Installation-only policy, immutable operator profiles and publication receipts.
use super::*;
use veriq_settings::{Context, Snapshot};
mod admin;
mod cache;
pub(super) mod profiles;
pub(super) use admin::handle;
pub(super) use cache::Cache;

pub(super) const GROUPS: &[&str] = &["OAUTH", "SMTP"];
const STALE: Fault = Fault(409, "CONFIG_REVISION_CONFLICT");
const REVIEW: Fault = Fault(403, "CONFIG_REVIEW_REQUIRED");
const PROFILE: Fault = Fault(422, "CONFIG_PROFILE_INVALID");

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn only_identity_settings_are_managed() {
        assert_eq!(GROUPS, &["OAUTH", "SMTP"]);
        for name in [
            "EMPLOYEE_OAUTH",
            "METADATA_RETENTION_DAYS",
            "AUTO_ARCHIVE_DAYS",
            "HTTP_DATASET_MAX_PAGES",
            "AI_TARGETS",
            "RECOVERY_SMTP",
            "INVITATION_SMTP",
            "DATABASE_URL",
        ] {
            assert!(profiles::validate(name, "{}").is_err());
        }
    }
}
