// Okul panosu: zil saatleri ve "su an ne oluyor" hesabi. Saf fonksiyonlar; hem
// idareci penceresi (BoardSetupModal) hem tahtadaki pano (BoardView) kullanir.

export type BellSlot = { start: string; end: string }; // "08:30"

export type AnnouncementTarget = 'all' | 'teachers' | 'corridor';

export interface BoardAnnouncement {
  id: string;
  text: string;
  /** Bu tarihe kadar (dahil) gosterilir, YYYY-MM-DD. Bos = suresiz. */
  until?: string;
  target: AnnouncementTarget;
}

export interface BoardConfig {
  version: 1;
  schoolName?: string;
  /** hourIndex sirasiyla: bells[0] = 1. ders. */
  bells: BellSlot[];
  /** Cuma saatleri farkliysa (or. uzun ogle arasi). Bos = hafta ici saatleri. */
  fridayBells?: BellSlot[] | null;
  announcements: BoardAnnouncement[];
  /** Panonun altinda diger ucretsiz egitim uygulamalari donsun mu. Tanimsiz = evet. */
  showApps?: boolean;
}

export interface BellGeneratorParams {
  firstStart: string;
  lessonMinutes: number;
  breakMinutes: number;
  /** Kacinci dersten sonra ogle arasi; 0 = yok. */
  lunchAfter: number;
  lunchMinutes: number;
  count: number;
}

export const DEFAULT_BELL_PARAMS: BellGeneratorParams = {
  firstStart: '08:30',
  lessonMinutes: 40,
  breakMinutes: 10,
  lunchAfter: 5,
  lunchMinutes: 40,
  count: 8,
};

export const createDefaultBoardConfig = (): BoardConfig => ({
  version: 1,
  bells: generateBells(DEFAULT_BELL_PARAMS),
  fridayBells: null,
  announcements: [],
});

const TIME_RE = /^([01]?\d|2[0-3]):([0-5]\d)$/;

export const parseTime = (value: string): number | null => {
  const m = TIME_RE.exec((value || '').trim());
  if (!m) return null;
  return Number(m[1]) * 60 + Number(m[2]);
};

export const formatTime = (minutes: number): string => {
  const m = ((Math.round(minutes) % 1440) + 1440) % 1440;
  return `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
};

export const generateBells = (p: BellGeneratorParams): BellSlot[] => {
  const start = parseTime(p.firstStart) ?? 510;
  const slots: BellSlot[] = [];
  let t = start;
  for (let i = 0; i < p.count; i++) {
    slots.push({ start: formatTime(t), end: formatTime(t + p.lessonMinutes) });
    t += p.lessonMinutes;
    t += p.lunchAfter > 0 && i + 1 === p.lunchAfter ? p.lunchMinutes : p.breakMinutes;
  }
  return slots;
};

/** Zil listesindeki hatalar, kullaniciya gosterilecek Turkce cumleler. Bos = gecerli. */
export const validateBells = (bells: BellSlot[]): string[] => {
  const errors: string[] = [];
  let prevEnd = -1;
  bells.forEach((slot, i) => {
    const s = parseTime(slot.start);
    const e = parseTime(slot.end);
    if (s === null || e === null) {
      errors.push(`${i + 1}. ders: saat SS:DD biçiminde olmalı (örn. 08:30).`);
      return;
    }
    if (e <= s) errors.push(`${i + 1}. ders: bitiş saati başlangıçtan sonra olmalı.`);
    if (s < prevEnd) errors.push(`${i + 1}. ders, önceki ders bitmeden başlıyor.`);
    prevEnd = e;
  });
  return errors;
};

// --- Saat: tahtanin saati yanlis olabilir, sunucu saatiyle duzeltilir ---------

export interface IstanbulClock {
  /** 0 = Pazartesi ... 6 = Pazar */
  weekday: number;
  /** Gun icindeki saniye */
  seconds: number;
  /** YYYY-MM-DD */
  date: string;
}

const WEEKDAY_INDEX: Record<string, number> = { Mon: 0, Tue: 1, Wed: 2, Thu: 3, Fri: 4, Sat: 5, Sun: 6 };

let istanbulFormatter: Intl.DateTimeFormat | null = null;

export const istanbulClock = (epochMs: number): IstanbulClock => {
  if (!istanbulFormatter) {
    istanbulFormatter = new Intl.DateTimeFormat('en-US', {
      timeZone: 'Europe/Istanbul',
      weekday: 'short',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hourCycle: 'h23',
    });
  }
  const parts: Record<string, string> = {};
  for (const part of istanbulFormatter.formatToParts(new Date(epochMs))) parts[part.type] = part.value;
  return {
    weekday: WEEKDAY_INDEX[parts.weekday] ?? 0,
    seconds: Number(parts.hour) * 3600 + Number(parts.minute) * 60 + Number(parts.second),
    date: `${parts.year}-${parts.month}-${parts.day}`,
  };
};

// --- Pano verisi --------------------------------------------------------------

export interface BoardAssignment {
  subjectId: string;
  teacherIds: string[];
  classroomId: string;
}

export interface PublicBoardPayload {
  config: Partial<BoardConfig>;
  publishedAt: string | null;
  teachers: { id: string; name: string }[];
  classrooms: { id: string; name: string; level?: string; sessionType?: string }[];
  subjects: { id: string; name: string }[];
  duties: { teacherId: string; name: string; dayIndex: number; hourIndex: number }[];
  schedule: Record<string, (BoardAssignment | null)[][]>;
  substitutions: {
    dayIndex: number;
    hourIndex: number;
    classroomId: string;
    absentTeacherId: string;
    substituteTeacherId: string;
    substituteTeacherName?: string;
    createdAt?: string;
  }[];
}

export type BoardPhase =
  | { kind: 'weekend' }
  | { kind: 'noLessons' }
  | { kind: 'beforeSchool'; next: number; startsAt: number }
  | { kind: 'lesson'; hour: number; endsAt: number; startedAt: number }
  | { kind: 'break'; lunch: boolean; next: number; startsAt: number; since: number }
  | { kind: 'afterSchool'; lastHour: number };

export const bellsForDay = (config: Partial<BoardConfig>, weekday: number): BellSlot[] => {
  if (weekday === 4 && config.fridayBells && config.fridayBells.length > 0) return config.fridayBells;
  return config.bells || [];
};

/** Bugun herhangi bir sinifta ders olan ilk ve son saat (hourIndex). */
export const activeHourRange = (
  schedule: PublicBoardPayload['schedule'],
  day: number,
): { first: number; last: number } | null => {
  let first = Infinity;
  let last = -1;
  for (const days of Object.values(schedule || {})) {
    const row = Array.isArray(days) ? days[day] : null;
    if (!Array.isArray(row)) continue;
    row.forEach((cell, h) => {
      if (cell) {
        first = Math.min(first, h);
        last = Math.max(last, h);
      }
    });
  }
  return last < 0 ? null : { first, last };
};

/** Zil saatleri ve bugunku programa gore "su an". secondsOfDay: gun icindeki saniye. */
export const computePhase = (
  bells: BellSlot[],
  range: { first: number; last: number } | null,
  weekday: number,
  secondsOfDay: number,
): BoardPhase => {
  if (weekday > 4) return { kind: 'weekend' };
  if (!range) return { kind: 'noLessons' };
  const nowMin = secondsOfDay / 60;
  const last = Math.min(range.last, bells.length - 1);
  const first = Math.min(range.first, last);
  if (last < 0) return { kind: 'noLessons' };

  const startOf = (h: number) => parseTime(bells[h]?.start) ?? 0;
  const endOf = (h: number) => parseTime(bells[h]?.end) ?? 0;

  if (nowMin < startOf(first)) return { kind: 'beforeSchool', next: first, startsAt: startOf(first) };
  for (let h = first; h <= last; h++) {
    if (nowMin < startOf(h)) {
      const since = endOf(h - 1);
      return { kind: 'break', lunch: startOf(h) - since >= 30, next: h, startsAt: startOf(h), since };
    }
    if (nowMin < endOf(h)) return { kind: 'lesson', hour: h, startedAt: startOf(h), endsAt: endOf(h) };
  }
  return { kind: 'afterSchool', lastHour: last };
};

/** Ekranda "hangi derse gore" gosterilecegi: derste o saat, teneffuste siradaki. */
export const focusHourOf = (phase: BoardPhase): number | null => {
  switch (phase.kind) {
    case 'lesson': return phase.hour;
    case 'break': return phase.next;
    case 'beforeSchool': return phase.next;
    default: return null;
  }
};

/** Bugun gecerli ders yeri gorevlendirmeleri: o gune ait ve son 7 gunde yapilmis. */
export const todaysSubstitutions = (
  subs: PublicBoardPayload['substitutions'],
  weekday: number,
  nowMs: number,
) =>
  (subs || []).filter(s => {
    if (s.dayIndex !== weekday) return false;
    const created = s.createdAt ? Date.parse(s.createdAt) : NaN;
    if (Number.isNaN(created)) return false;
    const age = nowMs - created;
    return age >= -60_000 && age < 7 * 24 * 3600 * 1000;
  });

export interface ClassRow {
  classroomId: string;
  classroomName: string;
  teacherNames: string[];
  subjectName: string;
  substituted: boolean;
}

const collator = new Intl.Collator('tr', { numeric: true, sensitivity: 'base' });

/** Verilen saatte dersi olan siniflar, gorevlendirmeler uygulanmis halde. */
export const classRowsAt = (
  payload: PublicBoardPayload,
  day: number,
  hour: number,
  subs: PublicBoardPayload['substitutions'],
): ClassRow[] => {
  const teacherName = new Map(payload.teachers.map(t => [t.id, t.name]));
  const subjectName = new Map(payload.subjects.map(s => [s.id, s.name]));
  const rows: ClassRow[] = [];
  for (const classroom of payload.classrooms) {
    const cell = payload.schedule?.[classroom.id]?.[day]?.[hour];
    if (!cell) continue;
    let ids = [...(cell.teacherIds || [])];
    let substituted = false;
    for (const s of subs) {
      if (s.hourIndex === hour && s.classroomId === classroom.id) {
        ids = ids.map(id => (id === s.absentTeacherId ? s.substituteTeacherId : id));
        if (!ids.includes(s.substituteTeacherId)) ids.push(s.substituteTeacherId);
        substituted = true;
      }
    }
    rows.push({
      classroomId: classroom.id,
      classroomName: classroom.name,
      teacherNames: ids.map(id => teacherName.get(id) || subs.find(s => s.substituteTeacherId === id)?.substituteTeacherName || '—'),
      subjectName: subjectName.get(cell.subjectId) || '',
      substituted,
    });
  }
  return rows.sort((a, b) => collator.compare(a.classroomName, b.classroomName));
};

export type TeacherStatusKind = 'inLesson' | 'inRoom' | 'done' | 'later' | 'absent';

export interface TeacherStatus {
  teacherId: string;
  name: string;
  kind: TeacherStatusKind;
  /** Ek bilgi: sinif adi, "nöbetçi", "8. ders", "son 4." */
  note: string;
  onDuty: boolean;
}

/** Ogretmenler odasi panosu: her ogretmen su an nerede. Bugun dersi olmayan listeye girmez. */
export const teacherStatusesAt = (
  payload: PublicBoardPayload,
  day: number,
  focus: number,
  subs: PublicBoardPayload['substitutions'],
): TeacherStatus[] => {
  const hoursByTeacher = new Map<string, Map<number, string>>(); // teacherId -> hour -> sinif adi
  const absentHours = new Map<string, Set<number>>();
  const className = new Map(payload.classrooms.map(c => [c.id, c.name]));
  const add = (tid: string, hour: number, cid: string) => {
    if (!hoursByTeacher.has(tid)) hoursByTeacher.set(tid, new Map());
    hoursByTeacher.get(tid)!.set(hour, className.get(cid) || '');
  };

  for (const [cid, days] of Object.entries(payload.schedule || {})) {
    const row = Array.isArray(days) ? days[day] : null;
    if (!Array.isArray(row)) continue;
    row.forEach((cell, h) => {
      if (!cell) return;
      for (const tid of cell.teacherIds || []) {
        const replaced = subs.some(s => s.hourIndex === h && s.classroomId === cid && s.absentTeacherId === tid);
        if (replaced) {
          if (!absentHours.has(tid)) absentHours.set(tid, new Set());
          absentHours.get(tid)!.add(h);
        } else {
          add(tid, h, cid);
        }
      }
    });
  }
  for (const s of subs) add(s.substituteTeacherId, s.hourIndex, s.classroomId);

  const onDutyToday = new Set(
    (payload.duties || [])
      .filter(d => d.dayIndex === day && isBoardDuty(d) && (d.hourIndex === -1 || d.hourIndex === focus))
      .map(d => d.teacherId),
  );

  const result: TeacherStatus[] = [];
  const allIds = new Set<string>([...hoursByTeacher.keys(), ...absentHours.keys()]);
  for (const tid of allIds) {
    const name = payload.teachers.find(t => t.id === tid)?.name
      || subs.find(s => s.substituteTeacherId === tid)?.substituteTeacherName;
    if (!name) continue;
    const hours = hoursByTeacher.get(tid);
    const onDuty = onDutyToday.has(tid);
    if (!hours || hours.size === 0) {
      result.push({ teacherId: tid, name, kind: 'absent', note: '', onDuty });
      continue;
    }
    const list = [...hours.keys()].sort((a, b) => a - b);
    const min = list[0];
    const max = list[list.length - 1];
    if (hours.has(focus)) {
      result.push({ teacherId: tid, name, kind: 'inLesson', note: hours.get(focus) || '', onDuty });
    } else if (max < focus && !onDuty) {
      result.push({ teacherId: tid, name, kind: 'done', note: `son ${max + 1}.`, onDuty });
    } else if (min > focus && !onDuty) {
      result.push({ teacherId: tid, name, kind: 'later', note: `${min + 1}. ders`, onDuty });
    } else {
      const next = list.find(h => h > focus);
      result.push({
        teacherId: tid,
        name,
        kind: 'inRoom',
        note: onDuty ? 'nöbetçi' : next !== undefined ? `${next + 1}. ders` : '',
        onDuty,
      });
    }
  }
  // Nobetci olup bugun hic dersi olmayanlar da odada sayilir.
  for (const tid of onDutyToday) {
    if (allIds.has(tid)) continue;
    const name = payload.teachers.find(t => t.id === tid)?.name;
    if (name) result.push({ teacherId: tid, name, kind: 'inRoom', note: 'nöbetçi', onDuty: true });
  }
  return result.sort((a, b) => collator.compare(a.name, b.name));
};

/**
 * "Ek Gorev" sekmesine nobet disinda gorevler de (kulup, rehberlik...) yazilabilir.
 * Panoda nobetci sayilanlar: tum gun isaretli olanlar ya da adinda "nobet" gecenler.
 */
export const isBoardDuty = (d: { name?: string; hourIndex: number }): boolean =>
  d.hourIndex === -1 || /n[öo]bet/.test((d.name || '').toLocaleLowerCase('tr'));

export interface DutyGroup {
  place: string;
  teachers: { name: string; hour: number }[];
}

/** Bugunun nobetcileri, nobet yerine gore gruplu. */
export const todaysDuties = (payload: PublicBoardPayload, day: number): DutyGroup[] => {
  const groups = new Map<string, DutyGroup>();
  for (const d of payload.duties || []) {
    if (d.dayIndex !== day || !isBoardDuty(d)) continue;
    const name = payload.teachers.find(t => t.id === d.teacherId)?.name;
    if (!name) continue;
    const place = (d.name || '').trim() || 'Nöbet';
    if (!groups.has(place)) groups.set(place, { place, teachers: [] });
    const g = groups.get(place)!;
    if (!g.teachers.some(t => t.name === name && t.hour === d.hourIndex)) g.teachers.push({ name, hour: d.hourIndex });
  }
  return [...groups.values()].sort((a, b) => collator.compare(a.place, b.place));
};

export const activeAnnouncements = (
  config: Partial<BoardConfig>,
  today: string,
  audience: 'teachers' | 'corridor',
): BoardAnnouncement[] =>
  (config.announcements || []).filter(a =>
    (a.text || '').trim()
    && (a.target === 'all' || a.target === audience)
    && (!a.until || a.until >= today),
  );
