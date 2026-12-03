"""Validate normalized endpoints against the deployment allowlist before model service calls.

Rejections return a uniform business error without exposing sensitive information in the original
address.
"""

from srv.core.problem import Problem
from srv.config.settings import Settings
from srv.ai.provider_url import endpoint_key


def endpoint_allowed(settings: Settings, base_url: object) -> bool:
    """Compare the candidate endpoint with the full target authorized by the current deployment.

    Plaintext connections in development must also use an explicitly listed local hostname or
    loopback address.
    """
    development = settings.environment == "development"
    candidate = endpoint_key(base_url, development)
    return candidate is not None and any(
        endpoint_key(allowed, development) == candidate for allowed in settings.ai_allowed_base_urls
    )


def require_endpoint(settings: Settings, base_url: object) -> None:
    """Map invalid addresses and unregistered targets to the same rejection result.

    The error body never includes the user-submitted address, credentials, or query parameters.
    """
    if not endpoint_allowed(settings, base_url):
        raise Problem(422, "AI_ENDPOINT_FORBIDDEN", "Model provider endpoint is not authorized")
