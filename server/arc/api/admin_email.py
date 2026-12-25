"""The admin's view of account email (M22, spec FR-E1).

``GET /api/admin/email`` says whether email is configured and how — host,
port, TLS mode and sender, **never** the password, which the response model
has no field for. ``POST /api/admin/email/test`` queues a test message to the
calling admin's own address, so a relay's refusal shows up in the Jobs tab
before a real reset link depends on it.
"""

from __future__ import annotations

from fastapi import APIRouter, HTTPException, status
from pydantic import BaseModel, ConfigDict, Field

from arc.api.deps import AdminUser, SessionDep, SettingsDep
from arc.services.email import email_status
from arc.services.email import names as email_jobs

router = APIRouter(prefix="/api/admin/email", tags=["admin"])

#: The refusal for anything that needs email while it is not configured.
EMAIL_NOT_CONFIGURED = "email is not configured"


class EmailStatusOut(BaseModel):
    """What an admin may see of the SMTP configuration."""

    model_config = ConfigDict(populate_by_name=True)

    configured: bool
    host: str | None
    port: int
    tls: str
    #: Serialised as ``from``, which is a Python keyword.
    sender: str | None = Field(serialization_alias="from")


class EmailTestQueued(BaseModel):
    job_id: int


@router.get("", response_model=EmailStatusOut, summary="Account email status (admin)")
async def show(admin: AdminUser, settings: SettingsDep) -> EmailStatusOut:
    current = email_status(settings)
    return EmailStatusOut(
        configured=current.configured,
        host=current.host,
        port=current.port,
        tls=current.tls,
        sender=current.sender,
    )


@router.post(
    "/test",
    response_model=EmailTestQueued,
    status_code=status.HTTP_202_ACCEPTED,
    summary="Send a test message to your own address (admin)",
    responses={409: {"description": EMAIL_NOT_CONFIGURED}},
)
async def send_test(
    admin: AdminUser, session: SessionDep, settings: SettingsDep
) -> EmailTestQueued:
    if not email_status(settings).configured:
        raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail=EMAIL_NOT_CONFIGURED)
    job = await email_jobs.enqueue_test(session, admin.id)
    await session.commit()
    return EmailTestQueued(job_id=job.id)


__all__ = ["EMAIL_NOT_CONFIGURED", "router"]
