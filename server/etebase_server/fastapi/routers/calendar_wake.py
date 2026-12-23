import base64
import logging
import typing as t

from cryptography.hazmat.primitives.asymmetric import ec
from django.db import Error as DatabaseError
from fastapi import APIRouter, Depends, Path, Request
from fastapi.exceptions import RequestValidationError
from fastapi.responses import JSONResponse, Response
from pydantic import BaseModel, Field
from starlette.exceptions import HTTPException

from .. import calendar_wake
from ..db_hack import django_db_cleanup_decorator
from ..dependencies import AuthData, get_auth_data
from ..exceptions import HttpError
from ..request_limits import BoundedBodyRoute
from ..utils import PERMISSIONS_READ, PERMISSIONS_READWRITE

NO_STORE = {"Cache-Control": "no-store"}
logger = logging.getLogger("etebase_server.calendar_wake")


def _error(status_code, code, headers=None):
    return JSONResponse({"code": code}, status_code=status_code, headers={**(headers or {}), **NO_STORE})


class CalendarWakeRoute(BoundedBodyRoute):
    """JSON errors with a fixed code. The app-wide handlers would repeat rejected input."""

    def get_route_handler(self) -> t.Callable:
        handler = super().get_route_handler()

        async def wake_handler(request: Request):
            if calendar_wake.origin() is None:
                # The same answer as a server without this feature.
                return JSONResponse({"detail": "Not Found"}, status_code=404, headers=NO_STORE)
            try:
                response = await handler(request)
            except RequestValidationError:
                return _error(422, "invalid_request")
            except HTTPException as error:  # The base class: a missing Authorization header raises it.
                fallback = {401: "not_authenticated", 413: "request_too_large"}.get(
                    error.status_code, "invalid_request"
                )
                return _error(error.status_code, getattr(error, "code", fallback), error.headers)
            except DatabaseError:
                logger.error("calendar_wake=database_error")
                return _error(503, "temporarily_unavailable")
            response.headers["Cache-Control"] = "no-store"
            return response

        return wake_handler


router = APIRouter(route_class=CalendarWakeRoute)

EnrollmentId = t.Annotated[str, Path(pattern=r"^[A-Za-z0-9_-]{22}$")]
CollectionUid = t.Annotated[str, Field(pattern=r"^[A-Za-z0-9_-]{20,43}$")]


class Registration(BaseModel):
    endpoint: str = Field(max_length=300)
    p256dh: str = Field(pattern=r"^[A-Za-z0-9_-]{87}$")
    auth: str = Field(pattern=r"^[A-Za-z0-9_-]{22}$")
    collections: t.List[CollectionUid] = Field(min_length=1, max_length=200)


class Confirmation(BaseModel):
    challenge: str = Field(pattern=r"^[A-Za-z0-9_-]{43}$")


@router.get("/", dependencies=[Depends(get_auth_data), *PERMISSIONS_READ])
def information():
    return JSONResponse({"version": 1, "origin": calendar_wake.origin()})


@router.get("/registration/", dependencies=PERMISSIONS_READ)
@django_db_cleanup_decorator
def get_registration(auth: AuthData = Depends(get_auth_data)):
    return JSONResponse(calendar_wake.current(auth))


@router.put("/registration/{enrollment_id}/", dependencies=PERMISSIONS_READWRITE)
@django_db_cleanup_decorator
def put_registration(enrollment_id: EnrollmentId, data: Registration, auth: AuthData = Depends(get_auth_data)):
    if not calendar_wake.endpoint_allowed(data.endpoint):
        raise HttpError("endpoint_not_allowed", "This push address is not allowed.", status_code=422)
    p256dh = base64.urlsafe_b64decode(data.p256dh + "=")
    try:
        ec.EllipticCurvePublicKey.from_encoded_point(ec.SECP256R1(), p256dh)
    except ValueError:
        raise HttpError("invalid_request", "Invalid key.", status_code=422) from None
    return JSONResponse(
        calendar_wake.register(
            auth, enrollment_id, data.endpoint, p256dh, base64.urlsafe_b64decode(data.auth + "=="), data.collections
        )
    )


@router.post("/registration/{enrollment_id}/confirm/", dependencies=PERMISSIONS_READWRITE)
@django_db_cleanup_decorator
def confirm_registration(enrollment_id: EnrollmentId, data: Confirmation, auth: AuthData = Depends(get_auth_data)):
    return JSONResponse(calendar_wake.confirm(auth, enrollment_id, data.challenge))


@router.delete("/registration/{enrollment_id}/", dependencies=PERMISSIONS_READWRITE)
@django_db_cleanup_decorator
def delete_registration(enrollment_id: EnrollmentId, auth: AuthData = Depends(get_auth_data)):
    calendar_wake.remove(auth, enrollment_id)
    return Response(status_code=204)
