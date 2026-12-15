import type { Schedule, SubstitutionAssignment, TimetableData } from '../types';
import type { BoardConfig, PublicBoardPayload } from '../utils/board';
import { getApiBaseUrl } from './authClient';

const API_BASE = getApiBaseUrl();

export interface BoardInfo {
  token: string;
  config: Partial<BoardConfig>;
  publishedAt: string | null;
}

const BOARD_ERRORS: Record<string, string> = {
  'not-authorized-for-school': 'Bu okulun panosunu düzenleme yetkiniz yok.',
  'board-config-too-large': 'Duyurular çok uzun; birkaçını kısaltın.',
  'board-schedule-too-large': 'Program panoya gönderilemeyecek kadar büyük.',
  'missing-session-token': 'Oturum bulunamadı, lütfen tekrar giriş yapın.',
  'invalid-session-token': 'Oturumunuz sona ermiş, lütfen tekrar giriş yapın.',
};

const readError = async (response: Response, fallback: string): Promise<Error> => {
  try {
    const body = await response.json();
    const code = typeof body?.detail === 'string' ? body.detail : '';
    return new Error(BOARD_ERRORS[code] || fallback);
  } catch {
    return new Error(fallback);
  }
};

export const boardUrl = (token: string): string => {
  const origin = typeof window !== 'undefined' && /^https?:/.test(window.location.origin)
    ? window.location.origin
    : 'https://idare.ozarik.org';
  // Android uygulamasinin icinden acilinca origin "https://localhost" olur; tahtaya o gitmez.
  const base = /localhost|127\.0\.0\.1/.test(origin) && !(import.meta as any).env?.DEV
    ? 'https://idare.ozarik.org'
    : origin;
  return `${base}/pano/${token}`;
};

export async function getBoard(sessionToken: string, schoolId: number): Promise<BoardInfo> {
  const response = await fetch(`${API_BASE}/api/board?school_id=${schoolId}`, {
    headers: { Authorization: `Bearer ${sessionToken}` },
  });
  if (!response.ok) throw await readError(response, 'Pano bilgisi alınamadı.');
  return response.json();
}

export async function publishBoard(
  sessionToken: string,
  schoolId: number,
  config: BoardConfig,
  program: { schedule: Schedule; data: TimetableData; substitutionAssignments: SubstitutionAssignment[] } | null,
): Promise<BoardInfo> {
  const response = await fetch(`${API_BASE}/api/board`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${sessionToken}` },
    body: JSON.stringify({
      school_id: schoolId,
      config,
      schedule: program?.schedule ?? null,
      data: program?.data ?? null,
      substitutionAssignments: program?.substitutionAssignments ?? [],
    }),
  });
  if (!response.ok) throw await readError(response, 'Pano güncellenemedi.');
  return response.json();
}

export async function rotateBoardToken(sessionToken: string, schoolId: number): Promise<string> {
  const response = await fetch(`${API_BASE}/api/board/rotate`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${sessionToken}` },
    body: JSON.stringify({ school_id: schoolId }),
  });
  if (!response.ok) throw await readError(response, 'Yeni bağlantı oluşturulamadı.');
  const body = await response.json();
  return body.token;
}

export type PublicBoardResult =
  | { status: 'ok'; payload: PublicBoardPayload; etag: string | null; serverTime: number | null }
  | { status: 'unchanged'; serverTime: number | null }
  | { status: 'not-found' };

/** Tahtanin okudugu uc. Degisiklik yoksa sunucu govdesiz 304 doner. */
export async function fetchPublicBoard(token: string, etag: string | null): Promise<PublicBoardResult> {
  const response = await fetch(`${API_BASE}/api/board/public/${encodeURIComponent(token)}`, {
    cache: 'no-store',
    headers: etag ? { 'If-None-Match': etag } : undefined,
  });
  const serverTimeHeader = Number(response.headers.get('X-Server-Time'));
  const serverTime = Number.isFinite(serverTimeHeader) && serverTimeHeader > 0 ? serverTimeHeader : null;
  if (response.status === 304) return { status: 'unchanged', serverTime };
  if (response.status === 404) return { status: 'not-found' };
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  const payload = (await response.json()) as PublicBoardPayload;
  return { status: 'ok', payload, etag: response.headers.get('ETag'), serverTime };
}
