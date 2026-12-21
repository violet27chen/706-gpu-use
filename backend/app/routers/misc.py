from __future__ import annotations

from typing import Any, Dict, List

from fastapi import APIRouter, Depends
from sqlalchemy.orm import Session

from .. import system_metrics
from ..auth import get_current_user, require_admin
from ..database import get_db
from ..models import OperationLog, User
from ..serializers import log_out

router = APIRouter(tags=["misc"])


@router.get("/api/system/metrics")
def system_overview(_user: User = Depends(get_current_user)) -> Dict[str, Any]:
    return system_metrics.overview()


@router.get("/api/logs")
def list_logs(
    db: Session = Depends(get_db), _admin: User = Depends(require_admin)
) -> List[Dict[str, Any]]:
    logs = db.query(OperationLog).order_by(OperationLog.id.desc()).limit(200).all()
    return [log_out(log) for log in logs]
