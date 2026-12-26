from __future__ import annotations

import os
import secrets
import string
import time
from threading import Lock

import bcrypt
from datetime import datetime, timedelta, timezone
from typing import Any, Dict, List, Optional

from fastapi import APIRouter, HTTPException, Request
from pydantic import BaseModel, EmailStr, Field

import psycopg  # type: ignore
from psycopg import errors as psycopg_errors  # type: ignore
from psycopg.rows import dict_row  # type: ignore
from psycopg.types.json import Json  # type: ignore
from revenuecat import fetch_entitlement

DATABASE_URL = os.environ.get('DATABASE_URL')
USE_DB = bool(DATABASE_URL)

if not USE_DB:  # pragma: no cover - fallback only used in local/dev mode
    import storage as db  # type: ignore


router = APIRouter(prefix='/api/auth', tags=['auth'])


CODE_PURPOSE = 'web_bridge_code'
SESSION_PURPOSE = 'web_session'
DEFAULT_SESSION_LIFETIME = timedelta(hours=12)
TEACHER_SESSION_LIFETIME = timedelta(days=90)
PASSWORD_MIN_LENGTH = 4
PASSWORD_MAX_LENGTH = 32


# Kod ve sifre denemelerine fren. Web kodu 6, ogretmen sifresi 4 haneli olabiliyor;
# sinirsiz denemeyle bulunabilirler. Yalniz BASARISIZ denemeler sayilir ki ayni okul
# aginin arkasindaki kullanicilar birbirini kilitlemesin.
_FAIL_WINDOW = 15 * 60
_FAIL_LIMIT = 20
_fail_lock = Lock()
_fail_hits: Dict[str, List[float]] = {}


def _client_ip(request: Request) -> str:
    forwarded = (request.headers.get('x-forwarded-for') or '').split(',')[0].strip()
    return forwarded or (request.client.host if request.client else '') or 'unknown'


def _check_login_throttle(*keys: str) -> None:
    now = time.time()
    with _fail_lock:
        for key in keys:
            recent = [t for t in _fail_hits.get(key, []) if now - t < _FAIL_WINDOW]
            if recent:
                _fail_hits[key] = recent
            else:
                _fail_hits.pop(key, None)
            if len(recent) >= _FAIL_LIMIT:
                raise HTTPException(status_code=429, detail='too-many-attempts', headers={'Retry-After': str(_FAIL_WINDOW)})


def _note_login_failure(*keys: str) -> None:
    now = time.time()
    with _fail_lock:
        for key in keys:
            _fail_hits.setdefault(key, []).append(now)
        if len(_fail_hits) > 5000:
            for key in [k for k, v in _fail_hits.items() if now - v[-1] > _FAIL_WINDOW]:
                _fail_hits.pop(key, None)


class RequestCodePayload(BaseModel):
    # Uc de okunmaz; eski istemciler gonderdigi icin kabul edilir.
    email: Optional[str] = None
    name: Optional[str] = None
    school_id: Optional[int] = None


class RequestCodeResponse(BaseModel):
    ok: bool = True
    code: str
    token: str
    expires_at: datetime
    user: Dict[str, Any]
    schools: List[Dict[str, Any]]


class VerifyPayload(BaseModel):
    code: Optional[str] = None
    token: Optional[str] = None


class SessionResponse(BaseModel):
    ok: bool = True
    session_token: Optional[str] = None
    expires_at: Optional[datetime] = None
    user: Dict[str, Any]
    schools: List[Dict[str, Any]]
    subscription: Optional[Dict[str, Any]] = None


class LinkTeacherPayload(BaseModel):
    school_id: int
    teacher_id: str
    email: EmailStr
    name: Optional[str] = None


class TeacherLinkRecord(BaseModel):
    school_id: int
    teacher_id: str
    email: EmailStr
    name: Optional[str] = None
    user_id: int
    linked_at: Optional[datetime] = None


class TeacherLinkListResponse(BaseModel):
    items: List[TeacherLinkRecord]


class UnlinkTeacherPayload(BaseModel):
    school_id: int
    teacher_id: str

class PasswordLoginPayload(BaseModel):
    email: EmailStr
    password: str
    school_id: Optional[int] = None


class ResetTeacherPasswordPayload(BaseModel):
    school_id: int
    teacher_id: str
    password: Optional[str] = Field(default=None, min_length=PASSWORD_MIN_LENGTH, max_length=PASSWORD_MAX_LENGTH)


def _generate_code(length: int = 6) -> str:
    digits = string.digits
    return ''.join(secrets.choice(digits) for _ in range(length))


def _generate_token() -> str:
    return secrets.token_urlsafe(32)


def _now() -> datetime:
    return datetime.now(timezone.utc)


# -- Database helpers --------------------------------------------------------


def _hash_password(raw_password: str) -> str:
    return bcrypt.hashpw(raw_password.encode('utf-8'), bcrypt.gensalt()).decode('utf-8')


def _verify_password(raw_password: str, hashed: str) -> bool:
    try:
        return bcrypt.checkpw(raw_password.encode('utf-8'), hashed.encode('utf-8'))
    except Exception:  # pragma: no cover - bcrypt errors treated as invalid password
        return False


def _generate_numeric_password(length: int = 4) -> str:
    length = max(PASSWORD_MIN_LENGTH, min(length, PASSWORD_MAX_LENGTH))
    return ''.join(secrets.choice(string.digits) for _ in range(length))


def _is_teacher_role(role: Optional[str]) -> bool:
    return (role or '').lower() == 'teacher'


def _validate_teacher_password(raw: str) -> None:
    if len(raw) < PASSWORD_MIN_LENGTH or len(raw) > PASSWORD_MAX_LENGTH:
        raise HTTPException(status_code=422, detail='password-length-invalid')
    if not raw.isdigit():
        raise HTTPException(status_code=422, detail='password-must-be-numeric')


def _db_execute(query: str, params: tuple = (), *, returning: bool = False) -> Optional[Dict[str, Any]]:
    if not USE_DB:
        raise RuntimeError('database helpers should not be used without DATABASE_URL')
    with psycopg.connect(DATABASE_URL, autocommit=True) as conn:  # type: ignore[arg-type]
        with conn.cursor(row_factory=dict_row) as cur:
            cur.execute(query, params)
            if returning:
                return cur.fetchone()
            return None


def _db_query(query: str, params: tuple = ()) -> List[Dict[str, Any]]:
    if not USE_DB:
        raise RuntimeError('database helpers should not be used without DATABASE_URL')
    with psycopg.connect(DATABASE_URL) as conn:  # type: ignore[arg-type]
        with conn.cursor(row_factory=dict_row) as cur:
            cur.execute(query, params)
            return cur.fetchall()


def _db_upsert_user(email: str, name: Optional[str], *, default_role: str = 'admin') -> Dict[str, Any]:
    row = _db_query('SELECT id, email, name, role FROM users WHERE email = %s', (email.lower(),))
    if row:
        user = dict(row[0])
        if name and not user.get('name'):
            _db_execute('UPDATE users SET name = %s WHERE id = %s', (name, user['id']))
            user['name'] = name
        return user
    created = _db_execute(
        'INSERT INTO users (email, name, role) VALUES (%s, %s, %s) RETURNING id, email, name, role',
        (email.lower(), name, default_role or 'admin'),
        returning=True,
    )
    if not created:
        raise HTTPException(status_code=500, detail='user-create-failed')
    return dict(created)

def _db_update_user_password(user_id: int, password_hash: str) -> None:
    _db_execute('UPDATE users SET password_hash = %s WHERE id = %s', (password_hash, user_id))

def _db_find_user_by_email(email: str) -> Optional[Dict[str, Any]]:
    rows = _db_query('SELECT id, email, name, role, password_hash FROM users WHERE email = %s', (email.lower(),))
    return dict(rows[0]) if rows else None

def _db_get_teacher_link_record(school_id: int, teacher_id: str) -> Optional[Dict[str, Any]]:
    _ensure_teacher_link_table()
    rows = _db_query(
        '''SELECT tul.school_id,
                  tul.teacher_id,
                  tul.user_id,
                  tul.created_at,
                  u.email,
                  u.name
           FROM teacher_user_links tul
           JOIN users u ON u.id = tul.user_id
           WHERE tul.school_id = %s AND tul.teacher_id = %s
           LIMIT 1''',
        (school_id, teacher_id),
    )
    return dict(rows[0]) if rows else None


def _db_attach_school(user_id: int, school_id: int, role: str = 'admin') -> None:
    try:
        existing = _db_query(
            'SELECT role FROM school_users WHERE user_id = %s AND school_id = %s',
            (user_id, school_id),
        )
        if existing:
            current_role = existing[0]['role']
            if current_role != (role or current_role):
                _db_execute(
                    'UPDATE school_users SET role = %s WHERE user_id = %s AND school_id = %s',
                    (role or current_role, user_id, school_id),
                )
        else:
            _db_execute(
                'INSERT INTO school_users (user_id, school_id, role) VALUES (%s, %s, %s)',
                (user_id, school_id, role or 'admin'),
            )
    except psycopg_errors.ForeignKeyViolation as exc:
        raise HTTPException(status_code=404, detail='school-not-found') from exc


def _db_get_school_memberships(user_id: int) -> List[Dict[str, Any]]:
    _ensure_teacher_link_table()
    rows = _db_query(
        '''SELECT su.school_id AS id,
                  su.role,
                  s.name,
                  tul.teacher_id
           FROM school_users su
           LEFT JOIN schools s ON s.id = su.school_id
           LEFT JOIN teacher_user_links tul
             ON tul.school_id = su.school_id AND tul.user_id = su.user_id
           WHERE su.user_id = %s
           ORDER BY su.school_id''',
        (user_id,),
    )
    return [dict(row) for row in rows]


def _db_insert_login_token(
    user_id: int,
    *,
    token: str,
    code: Optional[str],
    purpose: str,
    expires_at: datetime,
    metadata: Optional[Dict[str, Any]] = None,
    consumed: bool = False,
) -> Dict[str, Any]:
    rec = _db_execute(
        '''INSERT INTO login_tokens (user_id, token, code, purpose, expires_at, metadata, consumed)
           VALUES (%s, %s, %s, %s, %s, %s, %s)
           RETURNING id, user_id, token, code, purpose, expires_at, metadata, consumed''',
        (user_id, token, code, purpose, expires_at, Json(metadata) if metadata is not None else None, consumed),
        returning=True,
    )
    if not rec:
        raise HTTPException(status_code=500, detail='token-create-failed')
    return dict(rec)


def _db_find_token_by_code(code: str, purpose: str) -> Optional[Dict[str, Any]]:
    rows = _db_query(
        '''SELECT id, user_id, token, code, purpose, expires_at, metadata, consumed
           FROM login_tokens
           WHERE purpose = %s AND code = %s
           ORDER BY id DESC''',
        (purpose, code),
    )
    now = _now()
    for row in rows:
        if row.get('consumed'):
            continue
        expires = row.get('expires_at')
        if expires and expires < now:
            continue
        return dict(row)
    return None


def _db_mark_token_consumed(token: str) -> None:
    _db_execute('UPDATE login_tokens SET consumed = TRUE WHERE token = %s', (token,))


def _db_update_token_expiry(token: str, expires_at: datetime) -> None:
    _db_execute('UPDATE login_tokens SET expires_at = %s WHERE token = %s', (expires_at, token))


def _db_find_session(token: str) -> Optional[Dict[str, Any]]:
    rows = _db_query(
        '''SELECT id, user_id, token, purpose, expires_at, metadata, consumed
           FROM login_tokens
           WHERE purpose = %s AND token = %s
           ORDER BY id DESC
           LIMIT 1''',
        (SESSION_PURPOSE, token),
    )
    if not rows:
        return None
    rec = dict(rows[0])
    expires = rec.get('expires_at')
    if expires and expires < _now():
        return None
    return rec


def _db_get_user(user_id: int) -> Optional[Dict[str, Any]]:
    rows = _db_query('SELECT id, email, name, role FROM users WHERE id = %s', (user_id,))
    return dict(rows[0]) if rows else None


def _db_get_subscription(user_id: int) -> Optional[Dict[str, Any]]:
    rows = _db_query(
        '''SELECT id, user_id, provider, start_at, expires_at, status
           FROM subscriptions
           WHERE user_id = %s
           ORDER BY COALESCE(expires_at, start_at) DESC
           LIMIT 1''',
        (str(user_id),),
    )
    if not rows:
        return None
    rec = dict(rows[0])
    expires = rec.get('expires_at')
    if expires and expires < _now():
        rec['status'] = 'expired'
    return rec


def _ensure_teacher_link_table() -> None:
    if not USE_DB:
        return
    _db_execute(
        '''CREATE TABLE IF NOT EXISTS teacher_user_links (
             id SERIAL PRIMARY KEY,
             school_id INTEGER NOT NULL REFERENCES schools(id) ON DELETE CASCADE,
             teacher_id TEXT NOT NULL,
             user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
             created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
             UNIQUE (school_id, teacher_id),
             UNIQUE (school_id, user_id)
           )'''
    )


def _db_insert_teacher_school(teacher_id: str, school_id: int) -> None:
    _db_execute(
        '''INSERT INTO teacher_schools (teacher_id, school_id)
           VALUES (%s, %s)
           ON CONFLICT (teacher_id, school_id) DO NOTHING''',
        (teacher_id, school_id),
    )


def _db_upsert_teacher_link(school_id: int, teacher_id: str, user_id: int) -> Dict[str, Any]:
    _ensure_teacher_link_table()
    rec = _db_execute(
        '''INSERT INTO teacher_user_links (school_id, teacher_id, user_id)
           VALUES (%s, %s, %s)
           ON CONFLICT (school_id, teacher_id)
           DO UPDATE SET user_id = EXCLUDED.user_id
           RETURNING id, school_id, teacher_id, user_id, created_at''',
        (school_id, teacher_id, user_id),
        returning=True,
    )
    if not rec:
        raise HTTPException(status_code=500, detail='teacher-link-upsert-failed')
    return rec


def _db_get_teacher_links(user_id: int) -> List[Dict[str, Any]]:
    _ensure_teacher_link_table()
    rows = _db_query(
        '''SELECT school_id, teacher_id FROM teacher_user_links WHERE user_id = %s''',
        (user_id,),
    )
    return [dict(row) for row in rows]


def _db_list_teacher_links_for_school(school_id: int) -> List[Dict[str, Any]]:
    _ensure_teacher_link_table()
    rows = _db_query(
        '''SELECT tul.school_id,
                  tul.teacher_id,
                  tul.user_id,
                  tul.created_at,
                  u.email,
                  u.name
           FROM teacher_user_links tul
           JOIN users u ON u.id = tul.user_id
           WHERE tul.school_id = %s
           ORDER BY COALESCE(u.name, ''), tul.teacher_id''',
        (school_id,),
    )
    return [dict(row) for row in rows]


def _db_delete_teacher_link(school_id: int, teacher_id: str) -> bool:
    _ensure_teacher_link_table()
    rec = _db_execute(
        '''DELETE FROM teacher_user_links
           WHERE school_id = %s AND teacher_id = %s
           RETURNING id''',
        (school_id, teacher_id),
        returning=True,
    )
    return bool(rec)


def _db_delete_teacher_school(teacher_id: str, school_id: int) -> None:
    _db_execute(
        'DELETE FROM teacher_schools WHERE teacher_id = %s AND school_id = %s',
        (teacher_id, school_id),
    )


# -- JSON storage helpers ----------------------------------------------------


def _storage_upsert_user(email: str, name: Optional[str], *, default_role: str = 'admin') -> Dict[str, Any]:
    user = db.upsert_user(email, name, role=default_role or 'admin')  # type: ignore[attr-defined]
    return {k: user[k] for k in ('id', 'email', 'name', 'role') if k in user}


def _storage_update_user_password(user_id: int, password_hash: str) -> None:
    db.update_user_password(user_id, password_hash)  # type: ignore[attr-defined]


def _storage_get_teacher_link_record(school_id: int, teacher_id: str) -> Optional[Dict[str, Any]]:
    return db.get_teacher_user_link(school_id, teacher_id)  # type: ignore[attr-defined]


def _storage_attach_school(user_id: int, school_id: int, role: str = 'admin') -> None:
    db.add_school_user(user_id, school_id, role)  # type: ignore[attr-defined]


def _storage_get_school_memberships(user_id: int) -> List[Dict[str, Any]]:
    memberships = db.get_school_users_by_user(user_id)  # type: ignore[attr-defined]
    teacher_links = {f"{link.get('school_id')}": link.get('teacher_id') for link in db.get_teacher_links_for_user(user_id)}  # type: ignore[attr-defined]
    result: List[Dict[str, Any]] = []
    for item in memberships:
        school = db.get_school_by_id(item.get('school_id'))  # type: ignore[attr-defined]
        result.append({
            'id': item.get('school_id'),
            'role': item.get('role'),
            'name': school.get('name') if school else None,
            'teacher_id': teacher_links.get(str(item.get('school_id'))),
        })
    return result


def _storage_insert_token(
    user_id: int,
    *,
    token: str,
    code: Optional[str],
    purpose: str,
    expires_at: datetime,
    metadata: Optional[Dict[str, Any]] = None,
    consumed: bool = False,
) -> Dict[str, Any]:
    record = db.add_login_token(user_id, token, code, purpose, expires_at, metadata, consumed)  # type: ignore[attr-defined]
    return record


def _storage_find_token_by_code(code: str, purpose: str) -> Optional[Dict[str, Any]]:
    return db.find_login_token_by_code(code, purpose)  # type: ignore[attr-defined]


def _storage_mark_consumed(token: str) -> None:
    db.mark_login_token_consumed(token)  # type: ignore[attr-defined]


def _storage_update_token_expiry(token: str, expires_at: datetime) -> None:
    db.update_login_token_expiry(token, expires_at)  # type: ignore[attr-defined]


def _storage_find_session(token: str) -> Optional[Dict[str, Any]]:
    return db.find_login_token(token, SESSION_PURPOSE)  # type: ignore[attr-defined]


def _storage_get_user(user_id: int) -> Optional[Dict[str, Any]]:
    user = db.get_user_by_id(user_id)  # type: ignore[attr-defined]
    if not user:
        return None
    return {k: user[k] for k in ('id', 'email', 'name', 'role') if k in user}


def _storage_get_subscription(user_id: int) -> Optional[Dict[str, Any]]:
    return db.get_subscription_for_user(user_id)  # type: ignore[attr-defined]


def _storage_insert_teacher_school(teacher_id: str, school_id: int) -> None:
    db.add_teacher_school(teacher_id, school_id)  # type: ignore[attr-defined]


def _storage_upsert_teacher_link(school_id: int, teacher_id: str, user_id: int) -> Dict[str, Any]:
    return db.upsert_teacher_user_link(school_id, teacher_id, user_id)  # type: ignore[attr-defined]


def _storage_get_teacher_links(user_id: int) -> List[Dict[str, Any]]:
    return db.get_teacher_links_for_user(user_id)  # type: ignore[attr-defined]


def _storage_list_teacher_links_for_school(school_id: int) -> List[Dict[str, Any]]:
    records = db.get_teacher_links_for_school(school_id)  # type: ignore[attr-defined]
    result: List[Dict[str, Any]] = []
    for rec in records:
        user_id = rec.get('user_id')
        user = db.get_user_by_id(user_id) if user_id is not None else None  # type: ignore[attr-defined]
        result.append({
            'school_id': rec.get('school_id'),
            'teacher_id': rec.get('teacher_id'),
            'user_id': user_id,
            'email': user.get('email') if user else None,
            'name': user.get('name') if user else None,
            'created_at': rec.get('created_at'),
        })
    return result


def _storage_delete_teacher_link(school_id: int, teacher_id: str) -> bool:
    return db.delete_teacher_user_link(school_id, teacher_id)  # type: ignore[attr-defined]


def _storage_delete_teacher_school(teacher_id: str, school_id: int) -> None:
    db.remove_teacher_school(teacher_id, school_id)  # type: ignore[attr-defined]


# -- Common helpers ----------------------------------------------------------


def _upsert_user(email: str, name: Optional[str], *, default_role: str = 'admin') -> Dict[str, Any]:
    return _db_upsert_user(email, name, default_role=default_role) if USE_DB else _storage_upsert_user(email, name, default_role=default_role)


def _find_user_by_email(email: str) -> Optional[Dict[str, Any]]:
    return _db_find_user_by_email(email) if USE_DB else db.get_user_by_email(email)  # type: ignore[attr-defined]


def _attach_school(user_id: int, school_id: Optional[int], role: str = 'admin') -> None:
    if school_id is None:
        return
    if USE_DB:
        _db_attach_school(user_id, school_id, role)
    else:  # pragma: no cover
        _storage_attach_school(user_id, school_id, role)


def _get_school_memberships(user_id: int) -> List[Dict[str, Any]]:
    return _db_get_school_memberships(user_id) if USE_DB else _storage_get_school_memberships(user_id)


def _insert_teacher_school(teacher_id: str, school_id: int) -> None:
    if USE_DB:
        _db_insert_teacher_school(teacher_id, school_id)
    else:  # pragma: no cover
        _storage_insert_teacher_school(teacher_id, school_id)


def _upsert_teacher_link(school_id: int, teacher_id: str, user_id: int) -> Dict[str, Any]:
    if USE_DB:
        return _db_upsert_teacher_link(school_id, teacher_id, user_id)
    return _storage_upsert_teacher_link(school_id, teacher_id, user_id)  # pragma: no cover


def _get_teacher_links(user_id: int) -> List[Dict[str, Any]]:
    return _db_get_teacher_links(user_id) if USE_DB else _storage_get_teacher_links(user_id)


def _list_teacher_links_for_school(school_id: int) -> List[Dict[str, Any]]:
    return _db_list_teacher_links_for_school(school_id) if USE_DB else _storage_list_teacher_links_for_school(school_id)


def _delete_teacher_link_record(school_id: int, teacher_id: str) -> bool:
    return _db_delete_teacher_link(school_id, teacher_id) if USE_DB else _storage_delete_teacher_link(school_id, teacher_id)


def _set_user_password(user_id: int, raw_password: str) -> str:
    hashed = _hash_password(raw_password)
    if USE_DB:
        _db_update_user_password(user_id, hashed)
    else:
        _storage_update_user_password(user_id, hashed)
    return hashed


def _get_teacher_link_record(school_id: int, teacher_id: str) -> Optional[Dict[str, Any]]:
    return _db_get_teacher_link_record(school_id, teacher_id) if USE_DB else _storage_get_teacher_link_record(school_id, teacher_id)


def _delete_teacher_school_record(teacher_id: str, school_id: int) -> None:
    if USE_DB:
        _db_delete_teacher_school(teacher_id, school_id)
    else:  # pragma: no cover
        _storage_delete_teacher_school(teacher_id, school_id)


def get_teacher_links_for_user(user_id: int) -> List[Dict[str, Any]]:
    """
    Expose teacher link mappings for other modules (e.g., schedule API).
    """
    return _get_teacher_links(user_id)


def _insert_login_token(
    user_id: int,
    *,
    token: str,
    code: Optional[str],
    purpose: str,
    expires_at: datetime,
    metadata: Optional[Dict[str, Any]] = None,
    consumed: bool = False,
) -> Dict[str, Any]:
    if USE_DB:
        return _db_insert_login_token(user_id, token=token, code=code, purpose=purpose, expires_at=expires_at, metadata=metadata, consumed=consumed)
    return _storage_insert_token(user_id, token=token, code=code, purpose=purpose, expires_at=expires_at, metadata=metadata, consumed=consumed)


def _find_token_by_code(code: str, purpose: str) -> Optional[Dict[str, Any]]:
    return _db_find_token_by_code(code, purpose) if USE_DB else _storage_find_token_by_code(code, purpose)


def _mark_token_consumed(token: str) -> None:
    if USE_DB:
        _db_mark_token_consumed(token)
    else:  # pragma: no cover
        _storage_mark_consumed(token)


def _update_token_expiry(token: str, expires_at: datetime) -> None:
    if USE_DB:
        _db_update_token_expiry(token, expires_at)
    else:  # pragma: no cover
        _storage_update_token_expiry(token, expires_at)


def _find_session(token: str) -> Optional[Dict[str, Any]]:
    return _db_find_session(token) if USE_DB else _storage_find_session(token)


def _get_user(user_id: int) -> Optional[Dict[str, Any]]:
    return _db_get_user(user_id) if USE_DB else _storage_get_user(user_id)


def _get_subscription(user_id: int) -> Optional[Dict[str, Any]]:
    return _db_get_subscription(user_id) if USE_DB else _storage_get_subscription(user_id)


def _session_payload(user: Dict[str, Any], school_memberships: List[Dict[str, Any]], session_token: Optional[str] = None, expires_at: Optional[datetime] = None) -> SessionResponse:
    subscription = _get_subscription(user['id'])
    email = user.get('email')
    rc_entitlement = fetch_entitlement(email) if email else None
    if rc_entitlement:
        expires_at_dt = rc_entitlement.get('parsed_expires_date')
        start_at_dt = rc_entitlement.get('parsed_purchase_date')
        subscription = {
            'provider': 'revenuecat',
            'status': 'active' if rc_entitlement.get('is_active') else 'inactive',
            'product_id': rc_entitlement.get('product_identifier'),
            'entitlement_id': os.environ.get('RC_ENTITLEMENT_ID'),
            'expires_at': expires_at_dt.isoformat() if expires_at_dt else None,
            'start_at': start_at_dt.isoformat() if start_at_dt else None,
        }
    return SessionResponse(
        session_token=session_token,
        expires_at=expires_at,
        user=user,
        schools=school_memberships,
        subscription=subscription,
    )


def _touch_last_seen(user_id: int) -> None:
    """Son gorulme zamanini en fazla 5 dakikada bir yazar; giris akisini asla bozmaz."""
    if not USE_DB:
        return
    try:
        _db_execute(
            "UPDATE users SET last_seen_at = now() WHERE id = %s "
            "AND (last_seen_at IS NULL OR last_seen_at < now() - interval '5 minutes')",
            (user_id,),
        )
    except Exception:  # pylint: disable=broad-except
        pass


# -- Routes ------------------------------------------------------------------


@router.post('/login-password', response_model=SessionResponse)
def login_with_password(payload: PasswordLoginPayload, request: Request) -> SessionResponse:
    fren = (f'ip:{_client_ip(request)}', f'mail:{payload.email.lower()}')
    _check_login_throttle(*fren)
    user = _find_user_by_email(payload.email)
    if not user or not user.get('password_hash'):
        _note_login_failure(*fren)
        raise HTTPException(status_code=401, detail='invalid-credentials')
    if not _verify_password(payload.password, user['password_hash']):
        _note_login_failure(*fren)
        raise HTTPException(status_code=401, detail='invalid-credentials')
    memberships = _get_school_memberships(user['id'])
    if not memberships:
        raise HTTPException(status_code=403, detail='no-school-memberships')
    if payload.school_id is not None:
        allowed = any(int(m.get('id', 0)) == int(payload.school_id) for m in memberships)
        if not allowed:
            raise HTTPException(status_code=403, detail='not-member-of-school')
    is_teacher = _is_teacher_role(user.get('role')) or any(_is_teacher_role(m.get('role')) for m in memberships)
    session_lifetime = TEACHER_SESSION_LIFETIME if is_teacher else DEFAULT_SESSION_LIFETIME
    session_token = _generate_token()
    expires_at = _now() + session_lifetime
    _insert_login_token(
        user['id'],
        token=session_token,
        code=None,
        purpose=SESSION_PURPOSE,
        expires_at=expires_at,
        metadata={'login_method': 'password'},
    )
    _touch_last_seen(user['id'])
    user.pop('password_hash', None)
    return _session_payload(user, memberships, session_token=session_token, expires_at=expires_at)


@router.post('/request-code', response_model=RequestCodeResponse)
def request_code(payload: RequestCodePayload, request: Request) -> RequestCodeResponse:
    """Telefonda oturumu acik kisiye, web'de girmesi icin tek kullanimlik kod verir.

    Kod YALNIZ oturum sahibi icin uretilir. Eskiden oturum istenmiyordu ve govdeye
    yazilan herhangi bir e-posta icin kod cevapta donuyordu; yani e-postayi bilen
    herkes o hesaba girebiliyor, school_id yazan da o okula yonetici olarak
    ekleniyordu. Govdedeki alanlar eski istemciler icin kabul edilir ama okunmaz.
    """
    user, memberships, _record = get_session_context(request)

    code = _generate_code()
    token = _generate_token()
    expires_at = _now() + timedelta(minutes=10)
    _insert_login_token(
        user['id'],
        token=token,
        code=code,
        purpose=CODE_PURPOSE,
        expires_at=expires_at,
        metadata={'login_method': 'code'},
    )
    user.pop('password_hash', None)
    return RequestCodeResponse(code=code, token=token, expires_at=expires_at, user=user, schools=memberships)


@router.post('/link-teacher')
def link_teacher(payload: LinkTeacherPayload, request: Request) -> Dict[str, Any]:
    requester, memberships, _ = get_session_context(request)
    allowed = any(
        m.get('id') == payload.school_id and (m.get('role') in ('admin', 'owner', 'manager', 'super_admin'))
        for m in memberships
    )
    if not allowed:
        raise HTTPException(status_code=403, detail='not-authorized')

    teacher_user = _upsert_user(payload.email, payload.name, default_role='teacher')
    _attach_school(teacher_user['id'], payload.school_id, role='teacher')
    _insert_teacher_school(payload.teacher_id, payload.school_id)
    link_record = _upsert_teacher_link(payload.school_id, payload.teacher_id, teacher_user['id'])

    return {
        'ok': True,
        'teacher': {
            'school_id': payload.school_id,
            'teacher_id': payload.teacher_id,
            'user_id': teacher_user['id'],
            'email': teacher_user['email'],
            'name': teacher_user.get('name'),
        },
        'linked_by': {
            'id': requester.get('id'),
            'email': requester.get('email'),
            'name': requester.get('name'),
        },
        'link': link_record,
    }


@router.post('/teacher-password/reset')
def reset_teacher_password(payload: ResetTeacherPasswordPayload, request: Request) -> Dict[str, Any]:
    requester, memberships, _ = get_session_context(request)
    allowed = any(
        m.get('id') == payload.school_id and (m.get('role') in ('admin', 'owner', 'manager', 'super_admin'))
        for m in memberships
    )
    if not allowed:
        raise HTTPException(status_code=403, detail='not-authorized')

    record = _get_teacher_link_record(payload.school_id, payload.teacher_id)
    if not record:
        raise HTTPException(status_code=404, detail='teacher-link-not-found')
    user_id = record.get('user_id')
    if not user_id:
        raise HTTPException(status_code=400, detail='teacher-user-missing')

    if payload.password is None:
        raw_password = _generate_numeric_password(PASSWORD_MIN_LENGTH)
    else:
        raw_password = payload.password.strip()
        _validate_teacher_password(raw_password)

    _set_user_password(int(user_id), raw_password)

    return {
        'ok': True,
        'password': raw_password,
        'teacher': {
            'school_id': payload.school_id,
            'teacher_id': payload.teacher_id,
            'user_id': user_id,
            'email': record.get('email'),
            'name': record.get('name'),
        },
        'reset_by': {
            'id': requester.get('id'),
            'email': requester.get('email'),
            'name': requester.get('name'),
        },
    }


@router.get('/teacher-links', response_model=TeacherLinkListResponse)
def list_teacher_links(request: Request, school_id: int) -> TeacherLinkListResponse:
    user, memberships, _ = get_session_context(request)
    allowed = any(
        m.get('id') == school_id and (m.get('role') in ('admin', 'owner', 'manager', 'super_admin'))
        for m in memberships
    )
    if not allowed:
        raise HTTPException(status_code=403, detail='not-authorized')

    records = _list_teacher_links_for_school(school_id)
    items: List[TeacherLinkRecord] = []
    for rec in records:
        user_id = rec.get('user_id')
        email = rec.get('email')
        name = rec.get('name')
        if user_id and (email is None or name is None):
            linked_user = _get_user(user_id)
            if linked_user:
                email = email or linked_user.get('email')
                name = name or linked_user.get('name')
        if not email:
            # skip malformed records
            continue
        items.append(
            TeacherLinkRecord(
                school_id=rec.get('school_id'),
                teacher_id=rec.get('teacher_id'),
                user_id=user_id,
                email=email,
                name=name,
                linked_at=rec.get('created_at'),
            )
        )
    return TeacherLinkListResponse(items=items)


@router.delete('/teacher-links')
def unlink_teacher(payload: UnlinkTeacherPayload, request: Request) -> Dict[str, Any]:
    user, memberships, _ = get_session_context(request)
    allowed = any(
        m.get('id') == payload.school_id and (m.get('role') in ('admin', 'owner', 'manager', 'super_admin'))
        for m in memberships
    )
    if not allowed:
        raise HTTPException(status_code=403, detail='not-authorized')

    removed = _delete_teacher_link_record(payload.school_id, payload.teacher_id)
    if not removed:
        raise HTTPException(status_code=404, detail='teacher-link-not-found')

    _delete_teacher_school_record(payload.teacher_id, payload.school_id)
    return {'ok': True}


@router.post('/verify', response_model=SessionResponse)
def verify_code(payload: VerifyPayload, request: Request) -> SessionResponse:
    fren = f'ip:{_client_ip(request)}'
    _check_login_throttle(fren)
    code = payload.code.strip() if payload.code else None
    token = payload.token
    if not code and not token:
        raise HTTPException(status_code=400, detail='code-or-token-required')

    record: Optional[Dict[str, Any]] = None
    if code:
        record = _find_token_by_code(code, CODE_PURPOSE)
    if record is None and token:
        record = _find_session(token)
    if record is None:
        _note_login_failure(fren)
        raise HTTPException(status_code=404, detail='code-not-found')

    user = _get_user(record['user_id'])
    if not user:
        raise HTTPException(status_code=404, detail='user-not-found')

    memberships = _get_school_memberships(user['id'])
    _touch_last_seen(user['id'])
    teacher_roles = {'teacher'}
    is_teacher = (user.get('role') or '').lower() in teacher_roles or any(
        (m.get('role') or '').lower() in teacher_roles for m in memberships
    )
    session_lifetime = TEACHER_SESSION_LIFETIME if is_teacher else DEFAULT_SESSION_LIFETIME

    # If this is a one-time code, consume it and issue a session
    if record.get('purpose') == CODE_PURPOSE:
        _mark_token_consumed(record['token'])
        session_token = _generate_token()
        expires_at = _now() + session_lifetime
        _insert_login_token(
            record['user_id'],
            token=session_token,
            code=None,
            purpose=SESSION_PURPOSE,
            expires_at=expires_at,
            metadata=record.get('metadata') or {},
        )
    else:
        session_token = record['token']
        expires_at = record.get('expires_at')
        if is_teacher and (expires_at is None or expires_at < _now() + timedelta(days=1)):
            new_expiry = _now() + session_lifetime
            _update_token_expiry(session_token, new_expiry)
            expires_at = new_expiry

    return _session_payload(user, memberships, session_token=session_token, expires_at=expires_at)


# -- Google ile giriş ----------------------------------------------------------

GOOGLE_SESSION_LIFETIME = timedelta(days=30)
# Istemci kimligi gizli degildir; ortam degiskeniyle (virgulle ayrilmis) degistirilebilir.
_DEFAULT_GOOGLE_CLIENT_IDS = '138011207344-nb82m06verjm5jmfdfr1unnsbcqg2o1v.apps.googleusercontent.com'


def _google_client_ids() -> List[str]:
    raw = os.environ.get('GOOGLE_CLIENT_IDS') or _DEFAULT_GOOGLE_CLIENT_IDS
    return [item.strip() for item in raw.split(',') if item.strip()]


class GoogleLoginPayload(BaseModel):
    credential: str


def _verify_google_credential(credential: str) -> Dict[str, Any]:
    """Google ID tokenini imza, sure, yayinci ve istemci kimligine gore dogrular."""
    from google.auth import exceptions as google_exceptions
    from google.auth.transport import requests as google_requests
    from google.oauth2 import id_token as google_id_token

    try:
        claims = google_id_token.verify_oauth2_token(
            credential,
            google_requests.Request(),
            audience=_google_client_ids(),
            clock_skew_in_seconds=10,
        )
    except google_exceptions.TransportError as exc:
        # Google'in imza anahtarlarina ulasilamadi: kullanicinin hatasi degil.
        raise HTTPException(status_code=503, detail='google-unreachable') from exc
    except (ValueError, google_exceptions.GoogleAuthError) as exc:
        raise HTTPException(status_code=401, detail='invalid-google-credential') from exc
    return dict(claims)


def _db_google_user(sub: str, email: str, name: Optional[str]) -> Dict[str, Any]:
    """Google kimligini hesaba baglar: once sub, sonra e-posta ile eslestirir, yoksa olusturur."""
    rows = _db_query('SELECT id, email, name, role, google_sub FROM users WHERE google_sub = %s', (sub,))
    if rows:
        user = dict(rows[0])
    else:
        rows = _db_query('SELECT id, email, name, role, google_sub FROM users WHERE email = %s', (email,))
        if rows:
            user = dict(rows[0])
            if user.get('google_sub') and user['google_sub'] != sub:
                raise HTTPException(status_code=409, detail='google-account-mismatch')
            _db_execute('UPDATE users SET google_sub = %s WHERE id = %s', (sub, user['id']))
        else:
            created = _db_execute(
                'INSERT INTO users (email, name, role, google_sub) VALUES (%s, %s, %s, %s) '
                'RETURNING id, email, name, role, google_sub',
                (email, name, 'admin', sub),
                returning=True,
            )
            if not created:
                raise HTTPException(status_code=500, detail='user-create-failed')
            user = dict(created)
    if name and not user.get('name'):
        _db_execute('UPDATE users SET name = %s WHERE id = %s', (name, user['id']))
        user['name'] = name
    _db_execute('UPDATE users SET last_login_at = now() WHERE id = %s', (user['id'],))
    user.pop('google_sub', None)
    return user


@router.post('/google', response_model=SessionResponse)
def login_with_google(payload: GoogleLoginPayload) -> SessionResponse:
    credential = (payload.credential or '').strip()
    if not 20 <= len(credential) <= 4096:
        raise HTTPException(status_code=400, detail='invalid-google-credential')

    claims = _verify_google_credential(credential)
    sub = str(claims.get('sub') or '')
    email = str(claims.get('email') or '').strip().lower()
    if not sub or not email:
        raise HTTPException(status_code=401, detail='invalid-google-credential')
    if claims.get('email_verified') not in (True, 'true'):
        raise HTTPException(status_code=403, detail='google-email-not-verified')
    name = str(claims.get('name') or '').strip() or None

    user = _db_google_user(sub, email, name) if USE_DB else _upsert_user(email, name)
    _touch_last_seen(user['id'])
    memberships = _get_school_memberships(user['id'])
    is_teacher = _is_teacher_role(user.get('role')) or any(_is_teacher_role(m.get('role')) for m in memberships)
    session_lifetime = TEACHER_SESSION_LIFETIME if is_teacher else GOOGLE_SESSION_LIFETIME

    session_token = _generate_token()
    expires_at = _now() + session_lifetime
    _insert_login_token(
        user['id'],
        token=session_token,
        code=None,
        purpose=SESSION_PURPOSE,
        expires_at=expires_at,
        metadata={'login_method': 'google'},
    )
    return _session_payload(user, memberships, session_token=session_token, expires_at=expires_at)


class CreateOwnSchoolPayload(BaseModel):
    name: str


MAX_SCHOOLS_PER_USER = 10


@router.post('/schools', response_model=SessionResponse)
def create_own_school(payload: CreateOwnSchoolPayload, request: Request) -> SessionResponse:
    """Oturum sahibi icin okul olusturur ve kullaniciyi okula yonetici olarak baglar.

    Eski POST /api/schools ucu artik oturum istiyor ve buraya yonleniyor.
    """
    user, memberships, record = get_session_context(request)
    name = ' '.join((payload.name or '').split())
    if not 2 <= len(name) <= 120:
        raise HTTPException(status_code=400, detail='invalid-school-name')
    if _is_teacher_role(user.get('role')):
        raise HTTPException(status_code=403, detail='teachers-cannot-create-schools')
    if len(memberships) >= MAX_SCHOOLS_PER_USER:
        raise HTTPException(status_code=429, detail='too-many-schools')

    if USE_DB:
        created = _db_execute('INSERT INTO schools (name) VALUES (%s) RETURNING id', (name,), returning=True)
        if not created:
            raise HTTPException(status_code=500, detail='school-create-failed')
        school_id = int(created['id'])
    else:  # pragma: no cover - yerel gelistirme
        school_id = int(db.create_school(name, None)['id'])  # type: ignore[attr-defined]

    _attach_school(user['id'], school_id, role='admin')
    memberships = _get_school_memberships(user['id'])
    return _session_payload(user, memberships, session_token=record.get('token'), expires_at=record.get('expires_at'))


@router.get('/me', response_model=SessionResponse)
def session_info(request: Request) -> SessionResponse:
    user, memberships, record = get_session_context(request)
    _touch_last_seen(user['id'])
    return _session_payload(user, memberships, session_token=record.get('token'), expires_at=record.get('expires_at'))


def get_session_context(request: Request) -> tuple[Dict[str, Any], List[Dict[str, Any]], Dict[str, Any]]:
    auth_header = request.headers.get('Authorization') or request.headers.get('authorization')
    if not auth_header or not auth_header.lower().startswith('bearer '):
        raise HTTPException(status_code=401, detail='missing-session-token')
    token = auth_header.split(' ', 1)[1].strip()
    record = _find_session(token)
    if not record:
        raise HTTPException(status_code=401, detail='invalid-session-token')

    user = _get_user(record['user_id'])
    if not user:
        raise HTTPException(status_code=404, detail='user-not-found')

    memberships = _get_school_memberships(user['id'])

    return user, memberships, record




