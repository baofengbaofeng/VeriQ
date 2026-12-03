"""Define business exceptions with stable error codes and statuses for protocol adapters to map."""


class Problem(Exception):
    """HTTP problem object mappable by the control plane: carries status, code, and message.

    Which handlers turn into a stable error response body.
    """

    def __init__(self, status: int, code: str, message: str):
        """Store the HTTP status, stable error code.

        Client-facing explanatory message for handlers to serialize directly.
        """
        self.status, self.code, self.message = status, code, message
