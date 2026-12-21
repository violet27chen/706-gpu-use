from __future__ import annotations

import secrets
import string
from typing import Optional

from sqlalchemy.orm import Session

from .models import OperationLog, User

_ALPHABET = string.ascii_letters + string.digits


def generate_strong_password(length: int = 16) -> str:
    return "".join(secrets.choice(_ALPHABET) for _ in range(length))


def generate_token(length: int = 32) -> str:
    return "".join(secrets.choice(_ALPHABET) for _ in range(length))


def log_action(
    db: Session,
    actor: User,
    action: str,
    target: str,
    detail: str = "",
) -> None:
    db.add(
        OperationLog(
            actor_id=actor.id,
            actor_name=actor.username,
            action=action,
            target=target,
            detail=detail,
        )
    )
    db.commit()


def optional_int(value: Optional[int]) -> Optional[int]:
    return int(value) if value is not None else None
