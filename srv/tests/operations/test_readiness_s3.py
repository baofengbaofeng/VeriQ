"""Verify three object-storage strategies through the anonymous readiness route.

Using the real SDK's Stubber to isolate the network and recording calls and resource closure.

Django ASGI, the dedicated MySQL, and the installed inventory still go through production checks. The SDK uses synthetic
configuration, explicit fake credentials, and a transport boundary that refuses to send.
"""

import asyncio
from collections import abc
import contextlib
import copy
import dataclasses
import functools
import hashlib
import io
import logging
import os
import pathlib
import threading
import time
from typing import TYPE_CHECKING, Literal, Never, Unpack
from unittest import mock

import boto3
from boto3 import session
from botocore import config as sdk_config
from botocore import exceptions, httpsession
from botocore import model as sdk_model
from botocore import response as sdk_response
from botocore import stub
import pytest

from srv.operations import readiness

from srv.tests.operations import readiness_support

# Bind the two shared fixtures explicitly so pytest discovers the same guard and launcher here and resolves
# their dependencies normally.
create_readiness_server = readiness_support.create_readiness_server
site = readiness_support.site_fixture

if TYPE_CHECKING:
    import mypy_boto3_s3


_ENDPOINT = "https://readiness.invalid"
_BUCKET = "veriq-readiness-probe-bucket"
_KEY = "synthetic/v02/readiness-object"
_REGION = "us-west-2"
_ACCESS = "FAKE-V02-READINESS-ACCESS"
_SECRET = "FAKE-V02-READINESS-SECRET"
_SERVICE_MARKER = "synthetic-v02-s3-service-error"
_READ_MARKER = "https://synthetic-v02-s3-read-error.invalid"
_PRIVATE = (
    _ENDPOINT,
    "readiness.invalid",
    _BUCKET,
    _KEY,
    _ACCESS,
    _SECRET,
    _SERVICE_MARKER,
    _READ_MARKER,
    "synthetic-v02-s3-read-error.invalid",
    "Unable to locate credentials",
)
_OBJECT_PARAMS = {"Bucket": _BUCKET, "Key": _KEY}
_EVENT = "provide-client-params.s3"
_OBSERVER = "veriq-readiness-s3-attempts"
_LOGGER = logging.getLogger(__name__)


def _unexpected_sdk_call(*args: object, **kwargs: object) -> Never:
    """Fail immediately when the factory is not authorized by the test or the SDK reaches the underlying send.

    Preventing a broken stand-in from falling back to the network or a default-credential session.
    """
    # The refusal boundary reads no request or factory arguments; after the call proxy records the attempt,
    # it reports a fixed error directly, avoiding diagnostics expanding the request object.
    del args, kwargs
    raise AssertionError("Unexpected S3 factory or transport call")


@dataclasses.dataclass
class _S3Probe:
    """Install a call ledger, Stubber, and close proxy on the actual client.

    Both success and degradation can then verify complete SDK activity.
    """

    patches: pytest.MonkeyPatch
    resources: contextlib.ExitStack
    factory: mock.Mock
    transport: mock.Mock
    close: mock.Mock = dataclasses.field(default_factory=mock.Mock)
    operations: list[tuple[str, dict[str, object]]] = dataclasses.field(default_factory=list)
    stubber: stub.Stubber | None = None

    def open_client(
        self,
        service: Literal["s3"],
        *,
        endpoint_url: str,
        region_name: str,
        config: sdk_config.Config,
        queue: abc.Callable[[stub.Stubber], None] | None = None,
    ) -> "mypy_boto3_s3.S3Client":
        """Reuse the region and timeout received by the factory to create an isolated client.

        Before returning, install the public observer, response queue, and real close proxy.
        """
        assert self.stubber is None
        assert (service, endpoint_url, region_name) == ("s3", _ENDPOINT, _REGION)
        # SDK initialization fills in the retry mode in place; copy the factory configuration to preserve the
        # original arguments for later assertions while disabling proxies.
        isolated_config = copy.deepcopy(config).merge(sdk_config.Config(proxies={}))
        client = session.Session(profile_name="default").client(
            service,
            endpoint_url=endpoint_url,
            region_name=region_name,
            config=isolated_config,
            aws_access_key_id=_ACCESS,
            aws_secret_access_key=_SECRET,
        )

        # Keep the real close and record production calls first; the fixture fallback runs only on zero closes and
        # must not turn business code with missed cleanup green.
        self.close.side_effect = client.close
        self.patches.setattr(client, "close", self.close)
        self.resources.callback(self._close_if_needed)
        client.meta.events.register_first(_EVENT, self._record_operation, unique_id=_OBSERVER)
        self.resources.callback(client.meta.events.unregister, _EVENT, unique_id=_OBSERVER)
        self.stubber = self.resources.enter_context(stub.Stubber(client))
        if queue is not None:
            queue(self.stubber)
        return client

    def _close_if_needed(self) -> None:
        """If an assertion or initialization fails early and the client was not closed by the caller.

        Still call the real close on fixture exit to reclaim the local connection pool.
        """
        if not self.close.call_count:
            self.close()

    def _record_operation(
        self, *, params: abc.Mapping[str, object], model: sdk_model.OperationModel, **kwargs: object
    ) -> None:
        """Copy operation parameters before the Stubber validates them.

        Even a subsequent immediate rejection of an extra operation then retains the attempt without
        changing SDK parameters.
        """
        # Events may carry context and event names; the ledger copies only real operation parameters and ignores
        # attached information so later stand-in matching is unaffected.
        del kwargs
        self.operations.append((model.name, dict(params)))

    def assert_factory_call(self) -> None:
        """Verify the positional arguments and exact keyword set received by the factory.

        Also verify the half-second timeouts and single-attempt budget production passes in.
        """
        self.factory.assert_called_once()
        args, kwargs = self.factory.call_args
        assert args == ("s3",)
        assert set(kwargs) == {"endpoint_url", "region_name", "config"}
        assert kwargs["endpoint_url"] == _ENDPOINT
        assert kwargs["region_name"] == _REGION
        config = kwargs["config"]
        assert isinstance(config, sdk_config.Config)
        options: dict[str, object] = vars(config)
        assert options["connect_timeout"] == options["read_timeout"] == 0.5
        assert options["retries"] == {"total_max_attempts": 1}

    def assert_operation(self, name: str, params: dict[str, str]) -> None:
        """Confirm the single factory call consumes exactly one precise SDK request, production closes exactly once.

        The SDK never attempts to send the request over the network.
        """
        self.assert_factory_call()
        assert self.operations == [(name, params)]
        assert self.stubber is not None
        self.stubber.assert_no_pending_responses()
        self.close.assert_called_once_with()
        self.transport.assert_not_called()

    def assert_no_client_activity(self) -> None:
        """Confirm no SDK client was constructed and no operation, close, or transport was recorded.

        Strategy-specific tests assert factory calls independently.
        """
        assert self.stubber is None
        assert not self.operations
        self.close.assert_not_called()
        self.transport.assert_not_called()


@pytest.fixture(name="s3_probe")
def _s3_probe(tmp_path: pathlib.Path, monkeypatch: pytest.MonkeyPatch) -> abc.Iterator[_S3Probe]:
    """Intercept the factory and SDK transport before constructing the application and client.

    On exit, first reclaim application work, then restore the isolated configuration.
    """
    config = tmp_path / "aws-config"
    credentials = tmp_path / "aws-credentials"
    config.write_text("[default]\n", encoding="utf-8")
    credentials.write_text("", encoding="utf-8")
    with monkeypatch.context() as patches, contextlib.ExitStack() as resources:
        transport = mock.Mock(side_effect=_unexpected_sdk_call)
        factory = mock.Mock(side_effect=_unexpected_sdk_call)
        patches.setattr(httpsession.URLLib3Session, "send", transport)
        patches.setattr(boto3, "client", factory)
        # Clear inherited SDK configuration selection; the synthetic configuration contains only the default
        # profile, and the client always passes explicit fake credentials.
        for name in tuple(os.environ):
            if name.startswith("AWS_"):
                patches.delenv(name)
        patches.setenv("AWS_CONFIG_FILE", str(config))
        patches.setenv("AWS_SHARED_CREDENTIALS_FILE", str(credentials))
        patches.setenv("AWS_EC2_METADATA_DISABLED", "true")
        yield _S3Probe(patches, resources, factory, transport)


class _TrackedStream(io.BytesIO):
    """Record underlying read sizes and closes under the real StreamingBody.

    Simulate an SDK read timeout without constructing any actual connection.
    """

    def __init__(self, payload: bytes, *, fail_read: bool = False) -> None:
        super().__init__(payload)
        self.read_sizes: list[int | None] = []
        self.close_count = 0
        self.fail_read = fail_read

    def read(self, size: int | None = -1, /) -> bytes:
        """Record the actual size limit of every read.

        When a timeout is requested, raise the SDK error from the underlying stream, while the success
        path still returns real in-memory bytes.
        """
        self.read_sizes.append(size)
        if self.fail_read:
            raise exceptions.ReadTimeoutError(endpoint_url=_READ_MARKER)
        return super().read(size)

    def close(self) -> None:
        """Count underlying closes and then release the in-memory stream.

        Tests observe full reads and exceptional teardown through StreamingBody's real delegation.
        """
        self.close_count += 1
        super().close()


@contextlib.contextmanager
def _tracked_body(stream: _TrackedStream, length: int) -> abc.Iterator[sdk_response.StreamingBody]:
    """Preserve the actual stream wrapper's read semantics.

    The fixture falls back only when production did not close the underlying stream, letting assertions
    catch the omission.
    """
    body = sdk_response.StreamingBody(stream, length)
    try:
        yield body
    finally:
        if not stream.closed:
            body.close()


def _s3_settings(
    **options: Unpack[readiness_support.ReadinessStorageOptions],
) -> readiness_support.ReadinessStorageOptions:
    """Provide a non-empty synthetic bucket, lazy endpoint, and explicit region.

    Production Settings construction still fills uncovered strategy options.
    """
    return {
        "artifact_backend": "S3",
        "artifact_s3_bucket": _BUCKET,
        "artifact_s3_endpoint": _ENDPOINT,
        "artifact_s3_region": _REGION,
        **options,
    }


def _read_settings(digest_source: bytes) -> readiness_support.ReadinessStorageOptions:
    """Fix the configured length at five bytes, with the digest generated from a separate byte sample chosen by the.

    Test, so length and hash faults can each take effect independently.
    """
    return _s3_settings(
        readiness_s3_strategy="read-object",
        readiness_s3_object_key=_KEY,
        readiness_s3_object_sha256=hashlib.sha256(digest_source).hexdigest(),
        readiness_s3_object_size=5,
    )


def _queue_body(stubber: stub.Stubber, body: sdk_response.StreamingBody, length: int) -> None:
    """Queue metadata follows the real stand-in bytes rather than the expected length.

    Short and long streams are both degraded by the application's own length check.
    """
    stubber.add_response(
        "get_object", {"Body": body, "ContentLength": length}, expected_params=_OBJECT_PARAMS
    )


async def test_default_disabled_s3_creates_no_sdk_client(
    readiness_server: readiness_support.ReadinessServer, s3_probe: _S3Probe
) -> None:
    """Give the default-disabled strategy a valid bucket, requiring public and legacy readiness to degrade.

    Both liveness entry points to remain successful, and zero SDK activity.
    """
    async with readiness_server(_s3_settings()) as context:
        assert context["config"].readiness_s3_strategy == "disabled"
        assert "readiness_s3_strategy" not in context["config"].model_fields_set
        response = await context["client"].get("/health/ready")
        readiness_support.assert_public_response(response, context["config"], "storage", _PRIVATE)
        await readiness_support.assert_legacy_ready(context, ready=False, markers=_PRIVATE)
        await readiness_support.assert_live_aliases(context, _PRIVATE)
        s3_probe.factory.assert_not_called()
        s3_probe.assert_no_client_activity()


@pytest.mark.parametrize(
    ("actual", "digest_source", "failed"),
    (
        pytest.param(b"probe", b"probe", None, id="match"),
        pytest.param(b"other", b"probe", "storage", id="same-length-bad-hash"),
        pytest.param(b"prob", b"prob", "storage", id="short"),
        pytest.param(b"probe!", b"probe!", "storage", id="one-byte-long"),
    ),
)
async def test_s3_read_object_checks_length_and_digest(
    readiness_server: readiness_support.ReadinessServer,
    s3_probe: _S3Probe,
    actual: bytes,
    digest_source: bytes,
    failed: Literal["storage"] | None,
) -> None:
    """Allow exactly one precise GetObject; success must satisfy the independently configured length and digest.

    The probe reads only one extra byte.
    """
    stream = _TrackedStream(actual)
    with _tracked_body(stream, len(actual)) as body:
        s3_probe.factory.side_effect = functools.partial(
            s3_probe.open_client, queue=lambda stubber: _queue_body(stubber, body, len(actual))
        )
        async with readiness_server(_read_settings(digest_source)) as context:
            response = await context["client"].get("/health/ready")
            readiness_support.assert_public_response(response, context["config"], failed, _PRIVATE)
            s3_probe.assert_operation("GetObject", _OBJECT_PARAMS)
            assert stream.read_sizes == [6]
            assert stream.close_count == 1 and stream.closed


async def test_s3_explicit_head_bucket_does_not_read_objects(
    readiness_server: readiness_support.ReadinessServer, s3_probe: _S3Probe
) -> None:
    """An explicit head-bucket strategy allows only HeadBucket and needs no object key.

    On success the other four real dependencies must also be ready.
    """
    bucket_params = {"Bucket": _BUCKET}
    s3_probe.factory.side_effect = functools.partial(
        s3_probe.open_client,
        queue=lambda stubber: stubber.add_response(
            "head_bucket", {}, expected_params=bucket_params
        ),
    )
    async with readiness_server(_s3_settings(readiness_s3_strategy="head-bucket")) as context:
        assert context["config"].readiness_s3_object_key is None
        response = await context["client"].get("/health/ready")
        readiness_support.assert_public_response(response, context["config"], markers=_PRIVATE)
        s3_probe.assert_operation("HeadBucket", bucket_params)


async def test_s3_service_error_degrades_and_closes_client(
    readiness_server: readiness_support.ReadinessServer, s3_probe: _S3Probe
) -> None:
    """When the object service denies access it provides no Body.

    The public route degrades only storage and hides service diagnostics, still closing the client as agreed.
    """
    s3_probe.factory.side_effect = functools.partial(
        s3_probe.open_client,
        queue=lambda stubber: stubber.add_client_error(
            "get_object",
            service_error_code="AccessDenied",
            service_message=_SERVICE_MARKER,
            http_status_code=403,
            expected_params=_OBJECT_PARAMS,
        ),
    )
    async with readiness_server(_read_settings(b"probe")) as context:
        response = await context["client"].get("/health/ready")
        readiness_support.assert_public_response(response, context["config"], "storage", _PRIVATE)
        s3_probe.assert_operation("GetObject", _OBJECT_PARAMS)


async def test_s3_stream_read_error_degrades_and_closes_body_and_client(
    readiness_server: readiness_support.ReadinessServer, s3_probe: _S3Probe
) -> None:
    """The real stream wrapper passes a synthetic read timeout to the storage probe.

    The public result must degrade with redaction, and the stream and client each close once.
    """
    stream = _TrackedStream(b"probe", fail_read=True)
    with _tracked_body(stream, 5) as body:
        s3_probe.factory.side_effect = functools.partial(
            s3_probe.open_client, queue=lambda stubber: _queue_body(stubber, body, 5)
        )
        async with readiness_server(_read_settings(b"probe")) as context:
            response = await context["client"].get("/health/ready")
            readiness_support.assert_public_response(
                response, context["config"], "storage", _PRIVATE
            )
            s3_probe.assert_operation("GetObject", _OBJECT_PARAMS)
            assert stream.read_sizes == [6]
            assert stream.close_count == 1 and stream.closed


async def test_s3_factory_stall_degrades_before_worker_release(
    readiness_server: readiness_support.ReadinessServer,
    s3_probe: _S3Probe,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Hold the factory with a thread latch to verify the actual two-second storage timeout precedes the three-second.

    Outer deadline, and an expired request does not restart work still owned.
    """
    loop = asyncio.get_running_loop()
    entered = asyncio.Event()
    release = threading.Event()
    finished = threading.Event()
    cached_time = 20.0
    monkeypatch.setattr(readiness, "monotonic", lambda: cached_time)

    def stalled_factory(*args: object, **kwargs: object) -> Never:
        """Report that the factory has entered to the request coroutine, then wait at a bounded latch.

        On release, return a synthetic SDK error without enabling any credential provider.
        """
        # The factory proxy already retains exact call arguments for the outer assertion; the latch branch only
        # controls entry and release order and needs no view of configuration content.
        del args, kwargs
        loop.call_soon_threadsafe(entered.set)
        try:
            if not release.wait(timeout=30):
                raise AssertionError("S3 factory gate was not released")
            raise exceptions.NoCredentialsError()
        finally:
            finished.set()

    s3_probe.factory.side_effect = stalled_factory
    async with readiness_server(_read_settings(b"probe")) as context:
        started = time.monotonic()
        request = asyncio.create_task(context["client"].get("/health/ready", timeout=10))
        try:
            await asyncio.wait_for(entered.wait(), timeout=10)
            response = await request
            elapsed = time.monotonic() - started
            readiness_support.assert_public_response(
                response, context["config"], "storage", _PRIVATE
            )
            _LOGGER.info("Readiness S3 factory deadline elapsed: %.3fs", elapsed)
            assert 1.9 <= elapsed < 2.8
            assert not release.is_set() and not finished.is_set()

            # Only expire the cache; the probe's actual timer keeps running; if the old thread loses ownership,
            # the factory receives another call.
            cached_time += 1
            response = await context["client"].get("/health/ready", timeout=10)
            readiness_support.assert_public_response(
                response, context["config"], "storage", _PRIVATE
            )
            assert not finished.is_set()
            s3_probe.assert_factory_call()
            s3_probe.assert_no_client_activity()
        finally:
            release.set()
            await asyncio.gather(request, return_exceptions=True)
    assert finished.is_set()
    s3_probe.assert_factory_call()
    s3_probe.assert_no_client_activity()


def test_sdk_ledger_records_delete_attempt_before_stubber_rejects(s3_probe: _S3Probe) -> None:
    """Prove on a real SDK client without a database that early observation records an unqueued delete.

    Verify the original ledger stays unchanged after unregistering.
    """
    client = s3_probe.open_client(
        "s3",
        endpoint_url=_ENDPOINT,
        region_name=_REGION,
        config=sdk_config.Config(
            connect_timeout=0.5, read_timeout=0.5, retries={"total_max_attempts": 1}
        ),
    )
    try:
        with pytest.raises(exceptions.UnStubbedResponseError):
            client.delete_object(Bucket=_BUCKET, Key=_KEY)
        assert s3_probe.operations == [("DeleteObject", _OBJECT_PARAMS)]

        client.meta.events.unregister(_EVENT, unique_id=_OBSERVER)
        with pytest.raises(exceptions.UnStubbedResponseError):
            client.delete_object(Bucket=_BUCKET, Key="synthetic/v02/unobserved-control")
        assert s3_probe.operations == [("DeleteObject", _OBJECT_PARAMS)]
        assert s3_probe.stubber is not None
        s3_probe.stubber.assert_no_pending_responses()
    finally:
        client.close()
    s3_probe.close.assert_called_once_with()
    s3_probe.factory.assert_not_called()
    s3_probe.transport.assert_not_called()


def test_s3_probe_records_safe_service_failure(s3_probe, tmp_path, caplog):
    configuration = readiness.Settings.model_construct(
        artifact_directory=str(tmp_path), **_read_settings(b"probe")
    )
    monitor = readiness.ReadinessMonitor(configuration, mock.Mock(), None)
    s3_probe.factory.side_effect = functools.partial(
        s3_probe.open_client,
        queue=lambda stubber: stubber.add_client_error(
            "get_object",
            service_message=_SERVICE_MARKER,
            http_status_code=403,
            expected_params=_OBJECT_PARAMS,
        ),
    )
    with pytest.raises(exceptions.ClientError):
        monitor._storage()
    records = [r for r in caplog.records if getattr(r, "veriq_tag", "") == "_com_http_failure"]
    assert len(records) == 1
    fields = records[0].veriq_fields
    assert fields["errno"] == 403
    assert all(marker not in repr(fields) for marker in _PRIVATE)
    s3_probe.assert_operation("GetObject", _OBJECT_PARAMS)
