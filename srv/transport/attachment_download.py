"""Deliver an immutable original to an employee after checking its owner before and after I/O."""

from asyncio import to_thread
from collections.abc import Callable

from django.http import HttpResponse
from django.utils.http import content_disposition_header
from rest_framework.request import Request
from rest_framework.response import Response

from srv.accounts.auth.oauth import OAuthVerifier
from srv.config.settings import Settings
from srv.core.problem import Problem
from srv.persistence.attachment_storage import OriginalAttachmentRow, read_original
from srv.persistence.django_orm import run_orm_transaction
from srv.transport.native_control import EmployeeAuthentication, NativeAPIView, native_state


class AttachmentDownloadView(NativeAPIView):
    """Bind download responses to the current employee, authorization and immutable file identity."""

    configuration: Settings | None = None
    oauth_verifier: OAuthVerifier | None = None

    def download(self, request: Request, lookup: Callable[[], OriginalAttachmentRow]) -> Response:
        """Run storage I/O outside the domain transaction and verify access again before delivery."""
        assert self.configuration is not None
        settings = self.configuration
        state = native_state(request)
        row = lookup()

        def recheck() -> None:
            EmployeeAuthentication().authenticate(request)
            current = lookup()
            if (current.business_id, current.sha256) != (row.business_id, row.sha256):
                raise Problem(409, "ATTACHMENT_CHANGED", "Attachment changed during download")

        async def deliver() -> HttpResponse:
            payload = await to_thread(read_original, settings, row)
            if state.oauth_identity is not None:
                assert self.oauth_verifier is not None
                identity = await self.oauth_verifier.verify(request.headers["Authorization"])
                if (
                    identity.user_id != state.oauth_identity.user_id
                    or identity.key != state.oauth_identity.key
                ):
                    raise Problem(
                        401, "EMPLOYEE_SESSION_REQUIRED", "Employee authorization changed"
                    )
                state.oauth_identity = identity
            await run_orm_transaction(state.alias, recheck, read_committed=True)
            return HttpResponse(
                payload,
                content_type="application/octet-stream",
                headers={
                    "Content-Disposition": content_disposition_header(True, row.name),
                    "Cache-Control": "private, no-store",
                    "X-Content-Type-Options": "nosniff",
                    "Content-Security-Policy": "default-src 'none'; sandbox",
                },
            )

        state.after_commit = deliver
        return Response()
