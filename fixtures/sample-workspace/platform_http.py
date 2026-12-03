"""This legacy repository module only re-exports the standard library HTTP client from the installed package.

Preserving import compatibility for external example callers while ensuring a single authoritative implementation of
cookies, CSRF, redirect, and error handling.

This file does not create requests and does not dynamically look up another client from the source directory. The
in-package implementation is installed with the normal wheel and does not require the control service host to have Git
or Node.
"""

from srv.examples.platform_http import NoRedirect, Platform

__all__ = ["NoRedirect", "Platform"]
