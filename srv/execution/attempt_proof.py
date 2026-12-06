"""Parse the device credential, lease token, and fence number required for Runtime proof."""

from dataclasses import dataclass, field

from srv.core.problem import Problem


@dataclass(frozen=True)
class CredentialProofTransport:
    """Attempt credential proof transport layer.

    It bundles the Bearer, lease token, and fencing token for the device-side parse entry to
    validate; repr hides sensitive token fields to reduce accidental log leakage.
    CredentialProofTransport

    Touches credential material: the management plane must not return plaintext, and logs and audit
    may keep only digests or reference IDs.
    """

    authorization: str = field(repr=False)
    lease_token: str = field(repr=False)
    fencing_token: int

    @classmethod
    def parse(
        cls, authorization: str, lease_token: str, fencing_token: str
    ) -> "CredentialProofTransport":
        """Parse and bound-check the Authorization, lease, and fencing strings.

        Invalid input maps to 400/403; fencing must be a bounded positive decimal, rejecting
        scientific notation. parse touches credential material: the management plane must not return
        plaintext,

        and logs and audit may keep only digests or reference IDs.
        """
        if not authorization or not lease_token or not fencing_token:
            raise Problem(
                403, "ATTEMPT_PROOF_REQUIRED", "Device authorization, lease and fence are required"
            )
        valid_bearer = authorization.startswith("Bearer ") and 7 < len(authorization) <= 4096
        valid_fencing = (
            len(fencing_token) <= 16 and fencing_token.isascii() and fencing_token.isdecimal()
        )
        if not valid_bearer or len(lease_token) > 4096 or not valid_fencing:
            raise Problem(400, "INVALID_ATTEMPT_PROOF", "Attempt proof transport is invalid")
        fence = int(fencing_token)
        if not 1 <= fence <= 9007199254740991:
            raise Problem(400, "INVALID_ATTEMPT_PROOF", "Attempt proof transport is invalid")
        return cls(authorization, lease_token, fence)
