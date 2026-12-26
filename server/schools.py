from fastapi import APIRouter, HTTPException, Request
from pydantic import BaseModel
import os
import psycopg
from psycopg.rows import dict_row
from auth import CreateOwnSchoolPayload, create_own_school, get_session_context

router = APIRouter(prefix='/api')

DATABASE_URL = os.environ.get('DATABASE_URL')
USE_DB = bool(DATABASE_URL)


class CreateSchool(BaseModel):
    name: str
    slug: str | None = None


class InviteRequest(BaseModel):
    school_id: int
    teacher_id: str


if not USE_DB:
    # JSON fallback storage
    import storage as db


def _db_query(query: str, params: tuple = ()):  # returns list[dict]
    with psycopg.connect(DATABASE_URL) as conn:
        with conn.cursor(row_factory=dict_row) as cur:
            cur.execute(query, params)
            return cur.fetchall()


def _db_execute(query: str, params: tuple = (), returning: bool = False):
    with psycopg.connect(DATABASE_URL, autocommit=True) as conn:
        with conn.cursor(row_factory=dict_row) as cur:
            cur.execute(query, params)
            if returning:
                return cur.fetchone()
            return cur.rowcount


def _require_school_admin(request: Request, school_id: int) -> None:
    _user, memberships, _record = get_session_context(request)
    allowed = any(
        int(item.get('id', 0)) == int(school_id)
        and (item.get('role') or '').lower() in {'admin', 'owner', 'manager', 'super_admin'}
        for item in memberships
    )
    if not allowed:
        raise HTTPException(status_code=403, detail='not-authorized')


@router.get('/schools')
def get_schools(request: Request):
    _user, memberships, _record = get_session_context(request)
    school_ids = [int(item['id']) for item in memberships if item.get('id') is not None]
    if not USE_DB:
        allowed = set(school_ids)
        return [item for item in db.list_schools() if int(item.get('id', 0)) in allowed]
    if not school_ids:
        return []
    rows = _db_query(
        'SELECT id, name, slug, metadata, created_at FROM schools WHERE id = ANY(%s) ORDER BY id',
        (school_ids,),
    )
    return rows


@router.post('/schools')
def create_school(payload: CreateSchool, request: Request):
    """Oturum sahibi icin okul olusturur (eski adres; asil uc POST /api/auth/schools).

    Eskiden kimlik istemiyordu: herkes sinirsiz okul kaydi acabiliyordu.
    """
    _user, onceki, _record = get_session_context(request)
    eski = {int(m['id']) for m in onceki}
    sonuc = create_own_school(CreateOwnSchoolPayload(name=payload.name), request)
    yeni = next((m for m in sonuc.schools if int(m['id']) not in eski), None)
    if not yeni:
        raise HTTPException(status_code=400, detail='failed-to-create-school')
    return yeni


@router.post('/schools/invite')
def invite_teacher(payload: InviteRequest, request: Request):
    _require_school_admin(request, payload.school_id)
    if not USE_DB:
        rec = db.add_teacher_school(payload.teacher_id, payload.school_id)
        return {'ok': True, 'assigned': rec}

    rec = _db_execute(
        """INSERT INTO teacher_schools (teacher_id, school_id)
             VALUES (%s, %s)
             ON CONFLICT (teacher_id, school_id) DO NOTHING
             RETURNING teacher_id, school_id""",
        (payload.teacher_id, payload.school_id),
        returning=True,
    )
    if rec is None:
        return {'ok': False, 'reason': 'already-assigned'}
    return {'ok': True, 'assigned': rec}


@router.post('/schools/remove-teacher')
def remove_teacher(payload: InviteRequest, request: Request):
    _require_school_admin(request, payload.school_id)
    if not USE_DB:
        ok = db.remove_teacher_school(payload.teacher_id, payload.school_id)
        return {'ok': ok}

    count = _db_execute(
        'DELETE FROM teacher_schools WHERE teacher_id = %s AND school_id = %s',
        (payload.teacher_id, payload.school_id),
    )
    return {'ok': count > 0}
