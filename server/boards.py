"""Okul panosu: ogretmenler odasi / koridor ekraninda giris yapmadan acilan canli pano.

Idareci uygulamada "Panoya gonder" deyince program, veri ve pano ayarlari (zil saatleri,
duyurular) sunucuya yazilir. Tahta /pano/<token> adresini acar ve yalnizca
GET /api/board/public/<token> ucunu okur. Saat ve geri sayim tahtanin kendi
tarayicisinda hesaplanir; pano birkac dakikada bir "degisti mi" diye sorar ve
degisiklik yoksa 304 (govdesiz) cevap alir. Sunucuya binen yuk bu kadardir.
"""

from __future__ import annotations

import hashlib
import json
import os
import secrets
from datetime import datetime, timedelta, timezone
from threading import Lock
from typing import Any, Dict, List, Optional

import psycopg
from fastapi import APIRouter, HTTPException, Request, Response
from psycopg.rows import dict_row
from psycopg.types.json import Json
from pydantic import BaseModel, Field

from auth import get_session_context
from catalog_router import _require_school_membership
from published_schedule_repository import get_published_schedule, upsert_published_schedule
import storage


router = APIRouter(prefix='/api/board', tags=['board'])

DATABASE_URL = os.environ.get('DATABASE_URL')
USE_DB = bool(DATABASE_URL)

# Karisik okunan harfler (0/o, 1/l/i) yok: kod tahtaya elle de yazilabilsin.
_TOKEN_ALPHABET = 'abcdefghjkmnpqrstuvwxyz23456789'
_TOKEN_LENGTH = 10
_MAX_CONFIG_BYTES = 64 * 1024
_MAX_PUBLISH_BYTES = 3 * 1024 * 1024


def _new_token() -> str:
    return ''.join(secrets.choice(_TOKEN_ALPHABET) for _ in range(_TOKEN_LENGTH))


def _json_size(value: Any) -> int:
    return len(json.dumps(value, ensure_ascii=False, default=str).encode('utf-8'))


# --- Depo --------------------------------------------------------------------


def _get_board(school_id: int) -> Optional[Dict[str, Any]]:
    if not USE_DB:
        for rec in storage._read().get('school_boards', []):
            if rec.get('school_id') == school_id:
                return dict(rec)
        return None
    with psycopg.connect(DATABASE_URL) as conn:
        with conn.cursor(row_factory=dict_row) as cur:
            cur.execute(
                'SELECT school_id, token, config, updated_at FROM school_boards WHERE school_id = %s',
                (school_id,),
            )
            row = cur.fetchone()
    return dict(row) if row else None


def _get_board_by_token(token: str) -> Optional[Dict[str, Any]]:
    if not USE_DB:
        for rec in storage._read().get('school_boards', []):
            if rec.get('token') == token:
                return dict(rec)
        return None
    with psycopg.connect(DATABASE_URL) as conn:
        with conn.cursor(row_factory=dict_row) as cur:
            cur.execute(
                'SELECT school_id, token, config, updated_at FROM school_boards WHERE token = %s',
                (token,),
            )
            row = cur.fetchone()
    return dict(row) if row else None


def _save_board(school_id: int, *, config: Optional[Dict[str, Any]] = None, rotate: bool = False) -> Dict[str, Any]:
    """Panoyu yazar; yoksa yeni kodla acar. config None ise ayarlar korunur."""
    existing = _get_board(school_id)
    token = _new_token() if (rotate or not existing) else existing['token']
    new_config = config if config is not None else ((existing or {}).get('config') or {})
    now = datetime.now(timezone.utc)

    if not USE_DB:
        obj = storage._read()
        boards = [b for b in obj.setdefault('school_boards', []) if b.get('school_id') != school_id]
        record = {'school_id': school_id, 'token': token, 'config': new_config, 'updated_at': now.isoformat()}
        boards.append(record)
        obj['school_boards'] = boards
        storage._write(obj)
        return record

    with psycopg.connect(DATABASE_URL) as conn:
        with conn.cursor(row_factory=dict_row) as cur:
            cur.execute(
                """INSERT INTO school_boards (school_id, token, config, updated_at)
                   VALUES (%s, %s, %s, now())
                   ON CONFLICT (school_id) DO UPDATE
                   SET token = EXCLUDED.token, config = EXCLUDED.config, updated_at = now()
                   RETURNING school_id, token, config, updated_at""",
                (school_id, token, Json(new_config)),
            )
            row = cur.fetchone()
    if not row:
        raise HTTPException(status_code=500, detail='board-save-failed')
    return dict(row)


def _iso(value: Any) -> Optional[str]:
    if value is None:
        return None
    if isinstance(value, datetime):
        return value.isoformat()
    return str(value)


# --- Idareci uclari (oturum gerekir) ------------------------------------------


class BoardPublishPayload(BaseModel):
    school_id: int
    config: Dict[str, Any] = Field(default_factory=dict)
    # Program ve veri: None ise yalniz ayarlar (zil, duyuru) guncellenir.
    schedule: Optional[Dict[str, Any]] = None
    data: Optional[Dict[str, Any]] = None
    substitutionAssignments: List[Dict[str, Any]] = Field(default_factory=list)


class BoardRotatePayload(BaseModel):
    school_id: int


@router.get('')
def get_board(request: Request, school_id: int) -> Dict[str, Any]:
    _require_school_membership(request, school_id)
    board = _get_board(school_id) or _save_board(school_id, config={})
    published = get_published_schedule(school_id)
    return {
        'token': board['token'],
        'config': board.get('config') or {},
        'publishedAt': _iso(published.get('published_at')) if published else None,
    }


@router.put('')
def publish_board(request: Request, payload: BoardPublishPayload) -> Dict[str, Any]:
    _require_school_membership(request, payload.school_id)
    user, _memberships, _ = get_session_context(request)
    if _json_size(payload.config) > _MAX_CONFIG_BYTES:
        raise HTTPException(status_code=413, detail='board-config-too-large')

    published_at = None
    if payload.schedule is not None and payload.data is not None:
        if _json_size({'s': payload.schedule, 'd': payload.data}) > _MAX_PUBLISH_BYTES:
            raise HTTPException(status_code=413, detail='board-schedule-too-large')
        published_at = datetime.now(timezone.utc).isoformat()
        upsert_published_schedule({
            'school_id': payload.school_id,
            'schedule': payload.schedule,
            'data': payload.data,
            'published_at': published_at,
            'substitution_assignments': payload.substitutionAssignments or [],
            'published_by': {'user_id': user.get('id'), 'name': user.get('name'), 'email': user.get('email')},
        })
    else:
        existing = get_published_schedule(payload.school_id)
        published_at = _iso(existing.get('published_at')) if existing else None

    board = _save_board(payload.school_id, config=payload.config)
    return {'token': board['token'], 'config': board.get('config') or {}, 'publishedAt': published_at}


@router.post('/rotate')
def rotate_board(request: Request, payload: BoardRotatePayload) -> Dict[str, Any]:
    _require_school_membership(request, payload.school_id)
    board = _save_board(payload.school_id, rotate=True)
    return {'token': board['token']}


# --- Tahtanin okudugu uc (oturum yok, yalniz gizli kod) ----------------------


def _pick(items: Any, fields: List[str]) -> List[Dict[str, Any]]:
    if not isinstance(items, list):
        return []
    return [{f: item.get(f) for f in fields if f in item} for item in items if isinstance(item, dict)]


@router.get('/public/{token}')
def public_board(token: str, request: Request, response: Response):
    token = (token or '').strip().lower()
    if len(token) != _TOKEN_LENGTH or any(ch not in _TOKEN_ALPHABET for ch in token):
        raise HTTPException(status_code=404, detail='board-not-found')
    board = _get_board_by_token(token)
    if not board:
        raise HTTPException(status_code=404, detail='board-not-found')
    published = get_published_schedule(board['school_id'])

    version_source = f"{_iso(board.get('updated_at'))}|{_iso(published.get('published_at')) if published else ''}"
    etag = '"' + hashlib.sha1(version_source.encode('utf-8')).hexdigest()[:16] + '"'
    # Tahtalarin saati cogu zaman kaymis olur; pano kendi saatini bununla duzeltir.
    server_time = str(int(datetime.now(timezone.utc).timestamp() * 1000))
    headers = {'ETag': etag, 'Cache-Control': 'no-cache', 'X-Server-Time': server_time}
    if request.headers.get('if-none-match') == etag:
        return Response(status_code=304, headers=headers)

    for key, value in headers.items():
        response.headers[key] = value

    data = (published or {}).get('data') or {}
    # Tahtaya yalnizca ekranda gorunecek alanlar gider: musaitlik, brans, e-posta vb. gitmez.
    return {
        'config': board.get('config') or {},
        'publishedAt': _iso(published.get('published_at')) if published else None,
        'teachers': _pick(data.get('teachers'), ['id', 'name']),
        'classrooms': _pick(data.get('classrooms'), ['id', 'name', 'level', 'sessionType']),
        'subjects': _pick(data.get('subjects'), ['id', 'name']),
        'duties': _pick(data.get('duties'), ['teacherId', 'name', 'dayIndex', 'hourIndex']),
        'schedule': (published or {}).get('schedule') or {},
        'substitutions': _pick(
            (published or {}).get('substitution_assignments'),
            ['dayIndex', 'hourIndex', 'classroomId', 'absentTeacherId', 'substituteTeacherId',
             'substituteTeacherName', 'createdAt'],
        ),
    }


# --- Eslestirme: tahtaya link yazmadan baglama -------------------------------
#
# 1) Tahta /pano adresini acar, POST /pair/start ile kisa bir kod alir ve ekranda
#    kodu + QR'i gosterir. Donen secret'i yalniz tahta bilir.
# 2) Idareci telefondan QR'i okutur ya da kodu uygulamaya yazar: POST /pair/claim.
# 3) Tahta birkac saniyede bir GET /pair/{code}?secret=... sorar; eslesince panonun
#    gizli kodunu alir, kendine kaydeder ve /pano/<kod> adresine gecer.

_PAIR_ALPHABET = 'ACDEFHJKMNPRTUVWXY34679'  # tahtadan okunurken karismayan harfler
_PAIR_CODE_LENGTH = 6
_PAIR_TTL = timedelta(minutes=10)
_PAIR_MAX_ACTIVE = 5000

_memory_pairings: Dict[str, Dict[str, Any]] = {}
_memory_lock = Lock()


def _new_pair_code() -> str:
    return ''.join(secrets.choice(_PAIR_ALPHABET) for _ in range(_PAIR_CODE_LENGTH))


def _normalize_pair_code(code: str) -> str:
    return ''.join(ch for ch in (code or '').upper() if ch.isalnum())


class PairClaimPayload(BaseModel):
    school_id: int
    code: str
    mode: str = 'teachers'


@router.post('/pair/start')
def pair_start() -> Dict[str, Any]:
    now = datetime.now(timezone.utc)
    expires = now + _PAIR_TTL
    secret = secrets.token_urlsafe(18)

    if not USE_DB:
        with _memory_lock:
            for key in [k for k, v in _memory_pairings.items() if v['expires_at'] < now]:
                _memory_pairings.pop(key, None)
            code = _new_pair_code()
            while code in _memory_pairings:
                code = _new_pair_code()
            _memory_pairings[code] = {'secret': secret, 'school_id': None, 'mode': None, 'expires_at': expires}
        return {'code': code, 'secret': secret, 'expiresAt': expires.isoformat()}

    with psycopg.connect(DATABASE_URL) as conn:
        with conn.cursor() as cur:
            cur.execute('DELETE FROM board_pairings WHERE expires_at < now()')
            cur.execute('SELECT count(*) FROM board_pairings')
            if cur.fetchone()[0] >= _PAIR_MAX_ACTIVE:
                raise HTTPException(status_code=429, detail='too-many-pairings')
            for _ in range(5):
                code = _new_pair_code()
                cur.execute(
                    """INSERT INTO board_pairings (code, secret, expires_at) VALUES (%s, %s, %s)
                       ON CONFLICT (code) DO NOTHING""",
                    (code, secret, expires),
                )
                if cur.rowcount == 1:
                    return {'code': code, 'secret': secret, 'expiresAt': expires.isoformat()}
    raise HTTPException(status_code=503, detail='pairing-unavailable')


@router.get('/pair/{code}')
def pair_status(code: str, secret: str) -> Dict[str, Any]:
    code = _normalize_pair_code(code)
    now = datetime.now(timezone.utc)
    if not USE_DB:
        with _memory_lock:
            row = _memory_pairings.get(code)
            if not row or row['expires_at'] < now or not secrets.compare_digest(row['secret'], secret or ''):
                raise HTTPException(status_code=404, detail='pairing-not-found')
            if row['school_id'] is None:
                return {'status': 'waiting'}
            _memory_pairings.pop(code, None)
        board = _get_board(row['school_id']) or _save_board(row['school_id'], config={})
        return {'status': 'paired', 'token': board['token'], 'mode': row['mode'] or 'teachers'}

    with psycopg.connect(DATABASE_URL) as conn:
        with conn.cursor(row_factory=dict_row) as cur:
            cur.execute(
                'SELECT secret, school_id, mode, expires_at FROM board_pairings WHERE code = %s',
                (code,),
            )
            row = cur.fetchone()
            if not row or row['expires_at'] < now or not secrets.compare_digest(row['secret'], secret or ''):
                raise HTTPException(status_code=404, detail='pairing-not-found')
            if row['school_id'] is None:
                return {'status': 'waiting'}
            cur.execute('DELETE FROM board_pairings WHERE code = %s', (code,))
    board = _get_board(row['school_id']) or _save_board(row['school_id'], config={})
    return {'status': 'paired', 'token': board['token'], 'mode': row['mode'] or 'teachers'}


@router.post('/pair/claim')
def pair_claim(request: Request, payload: PairClaimPayload) -> Dict[str, Any]:
    _require_school_membership(request, payload.school_id)
    code = _normalize_pair_code(payload.code)
    mode = 'corridor' if payload.mode == 'corridor' else 'teachers'
    now = datetime.now(timezone.utc)
    if len(code) != _PAIR_CODE_LENGTH:
        raise HTTPException(status_code=404, detail='pairing-not-found')

    if not USE_DB:
        with _memory_lock:
            row = _memory_pairings.get(code)
            if not row or row['expires_at'] < now:
                raise HTTPException(status_code=404, detail='pairing-not-found')
            row['school_id'] = payload.school_id
            row['mode'] = mode
    else:
        with psycopg.connect(DATABASE_URL) as conn:
            with conn.cursor() as cur:
                cur.execute(
                    """UPDATE board_pairings SET school_id = %s, mode = %s
                       WHERE code = %s AND expires_at > now()""",
                    (payload.school_id, mode, code),
                )
                if cur.rowcount != 1:
                    raise HTTPException(status_code=404, detail='pairing-not-found')
    # Pano daha once hic acilmadiysa simdi acilsin ki tahta beklerken kod hazir olsun.
    if not _get_board(payload.school_id):
        _save_board(payload.school_id, config={})
    return {'ok': True, 'mode': mode}
