"""构造升级前仍持有设备租约的编译任务，供协议、运行与引擎兼容性测试验证旧数据的收尾行为。"""

from datetime import timedelta
from secrets import token_urlsafe
from uuid import uuid4

from veriq_server.db import Attempt, Job, database_time
from veriq_server.service import digest as token_digest, lock_installation
from veriq_server.services.capacity import CapacityService
from veriq_server.services.jobs import JobService
from veriq_server.settings import Settings


async def seed_historical_validation_attempt(db, job_id, runtime_id, public_url):
    """复原旧部署已领取的校验尝试，使用原有租约及容量关系，后续激活、上传、完成由正式协议处理。"""
    settings = Settings(
        database_url="mysql+asyncmy://unused@localhost/veriq_test",
        public_url=public_url,
        master_key="a" * 64,
        signing_key="b" * 64,
        environment="development",
    )
    secret = token_urlsafe(32)
    async with db.sessions.begin() as session:
        await lock_installation(session)
        job = await session.get(Job, job_id)
        assert job and job.kind == "VALIDATE" and job.state == "QUEUED"
        assert job.active_attempt_id is None and job.server_compilation_id is None
        capacity = CapacityService(session, settings)
        pools = await capacity.available(job, runtime_id)
        assert pools is not None
        current = await database_time(session)
        job.fence += 1
        attempt = Attempt(
            id=str(uuid4()),
            workspace_id=job.workspace_id,
            job_id=job.id,
            runtime_id=runtime_id,
            attempt_no=1,
            snapshot_hash=job.snapshot_hash,
            manifest_hash=job.manifest_hash,
            lease_token_hash=token_digest(secret),
            fencing_token=job.fence,
            lease_expires_at=current + timedelta(seconds=60),
            phase="LEASED",
            capacity_state="HELD",
            created_at=current,
            facts={},
            last_sequence=0,
        )
        session.add(attempt)
        await session.flush()
        job.active_attempt_id, job.state, job.wait_reason = attempt.id, "LEASED", None
        capacity.reserve(attempt, pools)
        return JobService(session, settings).response(job, attempt, secret, current)
