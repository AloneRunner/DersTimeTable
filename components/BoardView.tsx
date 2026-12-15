import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { clearPairedBoard, fetchPublicBoard, savePairedBoard } from '../services/boardClient';
import {
  activeAnnouncements,
  activeHourRange,
  bellsForDay,
  classRowsAt,
  computePhase,
  focusHourOf,
  formatTime,
  istanbulClock,
  parseTime,
  teacherStatusesAt,
  todaysDuties,
  todaysSubstitutions,
  type BoardPhase,
  type PublicBoardPayload,
  type TeacherStatus,
} from '../utils/board';

// Tahtadaki canli pano: /pano/<kod> (ogretmenler odasi) ve /pano/<kod>?ekran=koridor.
// Giris istemez; yalnizca gizli kodla sunucudan pano verisini okur. Saat, geri sayim
// ve "kim nerede" hesabi burada, tahtanin kendi tarayicisinda yapilir.

const POLL_MS = 5 * 60 * 1000;
const RETRY_MS = 60 * 1000;
const cacheKey = (token: string) => `ozarik.board.${token}`;

type LoadState = 'loading' | 'ready' | 'not-found' | 'error';

const loadCached = (token: string): { payload: PublicBoardPayload; etag: string | null } | null => {
  try {
    const raw = window.localStorage.getItem(cacheKey(token));
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
};

const saveCached = (token: string, payload: PublicBoardPayload, etag: string | null) => {
  try {
    window.localStorage.setItem(cacheKey(token), JSON.stringify({ payload, etag }));
  } catch {
    /* dolu depolama: pano yine calisir, yalniz cevrimdisi yedek tutulmaz */
  }
};

const useBoardData = (token: string) => {
  const cached = useMemo(() => loadCached(token), [token]);
  const [payload, setPayload] = useState<PublicBoardPayload | null>(cached?.payload ?? null);
  const [state, setState] = useState<LoadState>(cached ? 'ready' : 'loading');
  const [offline, setOffline] = useState(false);
  const [clockOffset, setClockOffset] = useState(0);
  const etagRef = useRef<string | null>(cached?.etag ?? null);
  const timerRef = useRef<number | null>(null);

  const load = useCallback(async () => {
    if (timerRef.current) window.clearTimeout(timerRef.current);
    let next = POLL_MS;
    try {
      const startedAt = Date.now();
      const result = await fetchPublicBoard(token, etagRef.current);
      if (result.status === 'not-found') {
        setState('not-found');
        setPayload(null);
        try { window.localStorage.removeItem(cacheKey(token)); } catch { /* yok */ }
        next = POLL_MS;
      } else {
        if (result.serverTime) {
          const latency = (Date.now() - startedAt) / 2;
          setClockOffset(result.serverTime + latency - Date.now());
        }
        if (result.status === 'ok') {
          etagRef.current = result.etag;
          setPayload(result.payload);
          saveCached(token, result.payload, result.etag);
        }
        setState('ready');
        setOffline(false);
      }
    } catch {
      setOffline(true);
      setState(prev => (prev === 'loading' ? 'error' : prev));
      next = RETRY_MS;
    }
    timerRef.current = window.setTimeout(load, next);
  }, [token]);

  useEffect(() => {
    load();
    const onVisible = () => { if (document.visibilityState === 'visible') load(); };
    document.addEventListener('visibilitychange', onVisible);
    window.addEventListener('online', load);
    return () => {
      if (timerRef.current) window.clearTimeout(timerRef.current);
      document.removeEventListener('visibilitychange', onVisible);
      window.removeEventListener('online', load);
    };
  }, [load]);

  return { payload, state, offline, clockOffset };
};

const useNow = (offset: number) => {
  const [now, setNow] = useState(() => Date.now() + offset);
  useEffect(() => {
    setNow(Date.now() + offset);
    const id = window.setInterval(() => setNow(Date.now() + offset), 1000);
    return () => window.clearInterval(id);
  }, [offset]);
  return now;
};

/** Ekran kararmasin; tahta haftalarca acik kalir, gece yeni surumu almak icin yenilenir. */
const useKioskBehaviour = (secondsOfDay: number) => {
  const loadedAt = useRef(Date.now());
  useEffect(() => {
    let lock: any = null;
    const request = async () => {
      try {
        lock = await (navigator as any).wakeLock?.request('screen');
      } catch {
        /* desteklenmiyor */
      }
    };
    request();
    const onVisible = () => { if (document.visibilityState === 'visible') request(); };
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      document.removeEventListener('visibilitychange', onVisible);
      try { lock?.release?.(); } catch { /* yok */ }
    };
  }, []);
  useEffect(() => {
    const at3am = secondsOfDay >= 3 * 3600 && secondsOfDay < 3 * 3600 + 60;
    if (at3am && Date.now() - loadedAt.current > 3600 * 1000) window.location.reload();
  }, [secondsOfDay]);
};

const minutesLeft = (targetMinutes: number, secondsOfDay: number) =>
  Math.max(0, Math.ceil((targetMinutes * 60 - secondsOfDay) / 60));

interface PhaseView {
  label: string;
  tone: 'lesson' | 'break' | 'lunch' | 'calm';
  big: string;
  sub: string;
  range: string;
  bell: string;
  progress: number | null;
  /** Son 2 dakika: kutu nabiz gibi atar. */
  urgent: boolean;
}

const describePhase = (phase: BoardPhase, secondsOfDay: number, lastHour: number | null): PhaseView => {
  const nowMin = secondsOfDay / 60;
  switch (phase.kind) {
    case 'lesson': {
      const left = minutesLeft(phase.endsAt, secondsOfDay);
      const isLast = lastHour !== null && phase.hour === lastHour;
      return {
        label: `${phase.hour + 1}. DERS`,
        tone: 'lesson',
        big: `${left} dk`,
        sub: isLast ? 'son ders, bitimine kaldı' : 'derse kaldı',
        range: `${formatTime(phase.startedAt)} – ${formatTime(phase.endsAt)}`,
        bell: isLast ? `Çıkış zili: ${formatTime(phase.endsAt)}` : `Teneffüs zili: ${formatTime(phase.endsAt)}`,
        progress: (nowMin - phase.startedAt) / Math.max(1, phase.endsAt - phase.startedAt),
        urgent: left <= 2,
      };
    }
    case 'break': {
      const left = minutesLeft(phase.startsAt, secondsOfDay);
      return {
        label: phase.lunch ? 'ÖĞLE ARASI' : 'TENEFFÜS',
        tone: phase.lunch ? 'lunch' : 'break',
        big: `${left} dk`,
        sub: `${phase.next + 1}. derse kaldı`,
        range: `${formatTime(phase.since)} – ${formatTime(phase.startsAt)}`,
        bell: `Ders zili: ${formatTime(phase.startsAt)}`,
        progress: (nowMin - phase.since) / Math.max(1, phase.startsAt - phase.since),
        urgent: left <= 2,
      };
    }
    case 'beforeSchool': {
      const left = minutesLeft(phase.startsAt, secondsOfDay);
      return {
        label: 'GÜNAYDIN',
        tone: 'calm',
        big: left <= 90 ? `${left} dk` : formatTime(phase.startsAt),
        sub: left <= 90 ? `${phase.next + 1}. derse kaldı` : `${phase.next + 1}. ders başlıyor`,
        range: '',
        bell: `Ders zili: ${formatTime(phase.startsAt)}`,
        progress: null,
        urgent: left <= 2,
      };
    }
    case 'afterSchool':
      return { label: 'DERSLER BİTTİ', tone: 'calm', big: '', sub: 'İyi akşamlar', range: '', bell: '', progress: null, urgent: false };
    case 'weekend':
      return { label: 'İYİ HAFTA SONLARI', tone: 'calm', big: '', sub: '', range: '', bell: '', progress: null, urgent: false };
    default:
      return { label: 'BUGÜN DERS YOK', tone: 'calm', big: '', sub: '', range: '', bell: '', progress: null, urgent: false };
  }
};

const TONE_PILL: Record<PhaseView['tone'], string> = {
  lesson: 'bg-sky-400/20 text-sky-200 ring-sky-300/40',
  break: 'bg-emerald-400/20 text-emerald-200 ring-emerald-300/40',
  lunch: 'bg-amber-300/20 text-amber-200 ring-amber-200/40',
  calm: 'bg-white/10 text-slate-100 ring-white/20',
};

const TONE_BAR: Record<PhaseView['tone'], string> = {
  lesson: 'bg-sky-300',
  break: 'bg-emerald-300',
  lunch: 'bg-amber-300',
  calm: 'bg-white/40',
};

const Panel: React.FC<{ title?: React.ReactNode; className?: string; children: React.ReactNode }> = ({ title, className = '', children }) => (
  <section className={`rounded-[1.2vw] bg-white/[0.08] ring-1 ring-white/15 shadow-lg shadow-black/10 backdrop-blur-sm p-[1.2vw] flex flex-col min-h-0 ${className}`}>
    {title && <h2 className="text-[1.05vw] font-bold tracking-[0.12em] text-sky-200/90 uppercase mb-[0.8vw]">{title}</h2>}
    {children}
  </section>
);

const Message: React.FC<{ title: string; text?: string }> = ({ title, text }) => (
  <div className="board-bg h-screen w-screen flex flex-col items-center justify-center text-white text-center p-8">
    <div className="text-[3vw] font-bold">{title}</div>
    {text && <div className="mt-4 text-[1.5vw] text-slate-300 max-w-[60vw]">{text}</div>}
  </div>
);

const SCROLL_PX_PER_SECOND = 28;
/**
 * Icerigi kutuya sigdirir. Okuldan okula sinif/ogretmen sayisi, tahtadan tahtaya
 * ekran boyu degistigi icin once yaziyi kucultur; okunabilir alt sinira (minPx)
 * gelip yine sigmiyorsa icerik yavasca yukari kayar ve basa doner.
 * Icerik boyutlari em cinsindendir; burada yalnizca kutunun font-size'i ayarlanir.
 */
const FitBox: React.FC<{ maxPx: number; minPx: number; fitKey: string; className?: string; children: React.ReactNode }> = ({
  maxPx, minPx, fitKey, className = '', children,
}) => {
  const ref = useRef<HTMLDivElement>(null);
  const firstRef = useRef<HTMLDivElement>(null);
  const [scrollSeconds, setScrollSeconds] = useState<number | null>(null);
  useLayoutEffect(() => {
    const el = ref.current;
    const first = firstRef.current;
    if (!el || !first) return;
    const fit = () => {
      let size = Math.round(maxPx);
      const floor = Math.round(Math.min(minPx, maxPx));
      el.style.fontSize = `${size}px`;
      while (size > floor && first.offsetHeight > el.clientHeight + 1) {
        size -= 1;
        el.style.fontSize = `${size}px`;
      }
      const overflow = first.offsetHeight > el.clientHeight + 1;
      setScrollSeconds(overflow ? Math.max(8, first.offsetHeight / SCROLL_PX_PER_SECOND) : null);
    };
    fit();
    const observer = new ResizeObserver(fit);
    observer.observe(el);
    return () => observer.disconnect();
  }, [fitKey, maxPx, minPx]);
  return (
    <div ref={ref} className={`flex-1 min-h-0 overflow-hidden ${className}`}>
      <div style={scrollSeconds ? { animation: `board-scroll ${scrollSeconds.toFixed(1)}s linear infinite` } : undefined}>
        <div ref={firstRef} style={scrollSeconds ? { paddingBottom: '1.5em' } : undefined}>{children}</div>
        {scrollSeconds && <div aria-hidden style={{ paddingBottom: '1.5em' }}>{children}</div>}
      </div>
    </div>
  );
};

const StatusChips: React.FC<{ items: TeacherStatus[]; tone: string; noteClass?: string }> = ({ items, tone, noteClass = 'opacity-70' }) => (
  <div className="flex flex-wrap gap-[0.4em]">
    {items.map(t => (
      <span key={t.teacherId} className={`whitespace-nowrap rounded-full px-[0.7em] py-[0.15em] font-semibold ring-1 ${tone}`}>
        {t.name}
        {t.note && <span className={`ml-[0.35em] font-normal text-[0.85em] ${noteClass}`}>{t.note}</span>}
      </span>
    ))}
  </div>
);

const StatusGroup: React.FC<{ title: string; count: number; titleClass: string; badgeClass: string; children: React.ReactNode }> = ({ title, count, titleClass, badgeClass, children }) => (
  <div className="mb-[0.7em]">
    <div className={`text-[0.85em] font-bold mb-[0.3em] ${titleClass}`}>
      {title} <span className={`ml-1 rounded-full px-[0.5em] ${badgeClass}`}>{count}</span>
    </div>
    {children}
  </div>
);

const AnnouncementStrip: React.FC<{ items: { id: string; text: string }[]; large?: boolean }> = ({ items, large }) => {
  const [index, setIndex] = useState(0);
  useEffect(() => {
    if (items.length < 2) return;
    const id = window.setInterval(() => setIndex(i => (i + 1) % items.length), 12000);
    return () => window.clearInterval(id);
  }, [items.length]);
  if (items.length === 0) return null;
  const current = items[index % items.length];
  return (
    <div className="flex items-center gap-[1vw] rounded-[1vw] bg-amber-300/15 ring-1 ring-amber-200/30 px-[1.4vw] py-[0.9vw]">
      <span className="shrink-0 rounded-full bg-amber-300 text-slate-900 font-extrabold px-[0.9vw] py-[0.2vw] text-[1vw] tracking-wide">DUYURU</span>
      <span className={`font-semibold text-amber-50 ${large ? 'text-[2.2vw]' : 'text-[1.45vw]'} leading-snug`}>{current.text}</span>
      {items.length > 1 && <span className="ml-auto shrink-0 text-[0.9vw] text-amber-100/70">{(index % items.length) + 1}/{items.length}</span>}
    </div>
  );
};

// Panonun alt satiri: solda DersTimeTable imzasi, sagda gelistiricinin diger ucretsiz
// egitim uygulamalari sirayla doner. Okul pencereden digerlerini kapatabilir (showApps).
const OTHER_APPS = [
  { name: 'Zeka Ustası', text: '33 akıl oyunu, sınıfça oynanan okul modu', url: 'zeka.ozarik.org' },
  { name: 'Fen İstasyonu', text: '5–8. sınıf etkileşimli fen ve sanal deneyler', url: 'fen.ozarik.org' },
  { name: 'İlk Sözüm', text: 'otizm ve okul öncesi için kavram ve iletişim kartları', url: 'ilksozumotizm.netlify.app' },
];

const BoardFooter: React.FC<{ showApps: boolean }> = ({ showApps }) => {
  const [index, setIndex] = useState(0);
  useEffect(() => {
    if (!showApps) return;
    const id = window.setInterval(() => setIndex(i => (i + 1) % OTHER_APPS.length), 15000);
    return () => window.clearInterval(id);
  }, [showApps]);
  const app = OTHER_APPS[index];
  return (
    <footer className="-mt-[0.4vw] flex items-center justify-between gap-[2vw] text-[0.85vw] text-sky-100/60 shrink-0">
      <span className="truncate">Ders programı ve pano: <b className="text-sky-50/80">DersTimeTable</b> · idare.ozarik.org</span>
      {showApps && (
        <span key={app.name} className="board-rise truncate text-right">
          Ücretsiz: <b className="text-sky-50/80">{app.name}</b> — {app.text} · {app.url}
        </span>
      )}
    </footer>
  );
};

const FullscreenButton: React.FC = () => {
  const [visible, setVisible] = useState(true);
  useEffect(() => {
    let timer = window.setTimeout(() => setVisible(false), 6000);
    const show = () => {
      setVisible(true);
      window.clearTimeout(timer);
      timer = window.setTimeout(() => setVisible(false), 4000);
    };
    window.addEventListener('mousemove', show);
    window.addEventListener('touchstart', show);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener('mousemove', show);
      window.removeEventListener('touchstart', show);
    };
  }, []);
  if (!visible || document.fullscreenElement) return null;
  return (
    <button
      onClick={() => document.documentElement.requestFullscreen?.().catch(() => {})}
      className="fixed bottom-4 right-4 rounded-full bg-white/15 hover:bg-white/25 text-white text-sm px-4 py-2 ring-1 ring-white/30"
    >
      Tam ekran
    </button>
  );
};

// Onizleme: /pano/<kod>?saat=10:15&gun=2 -> pano o gun o saatteymis gibi akar.
// Idareci panoyu aksam kurarken ders saatindeki gorunumu boyle gorur.
const readPreview = (): { startedAt: number; seconds: number; weekday: number | null } | null => {
  const params = new URLSearchParams(window.location.search);
  const minutes = parseTime(params.get('saat') || '');
  if (minutes === null) return null;
  const gun = Number(params.get('gun'));
  return { startedAt: Date.now(), seconds: minutes * 60, weekday: gun >= 1 && gun <= 7 ? gun - 1 : null };
};

export const BoardView: React.FC<{ token: string; mode: 'teachers' | 'corridor' }> = ({ token, mode }) => {
  const { payload, state, offline, clockOffset } = useBoardData(token);
  const now = useNow(clockOffset);
  const [preview] = useState(readPreview);
  const [vh, setVh] = useState(() => window.innerHeight / 100);
  useEffect(() => {
    const onResize = () => setVh(window.innerHeight / 100);
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);
  const realClock = istanbulClock(now);
  const clock = preview
    ? {
        ...realClock,
        weekday: preview.weekday ?? realClock.weekday,
        seconds: (preview.seconds + Math.floor((Date.now() - preview.startedAt) / 1000)) % 86400,
      }
    : realClock;
  useKioskBehaviour(realClock.seconds);

  useEffect(() => {
    document.body.style.overflow = 'hidden';
    document.body.style.cursor = 'default';
  }, []);

  // Bu tarayici bu panoyu hatirlasin: tahta /pano adresini acinca dogrudan buraya gelir.
  useEffect(() => {
    if (state === 'ready' && payload && !preview) savePairedBoard(token, mode);
    if (state === 'not-found') clearPairedBoard();
  }, [state, payload, token, mode, preview]);

  if (state === 'loading') return <Message title="Pano yükleniyor…" />;
  if (state === 'not-found') {
    return <Message title="Bu pano bağlantısı geçersiz" text="Bağlantı yenilenmiş olabilir. Tahtayı yeniden bağlamak için idare.ozarik.org/pano adresini açın." />;
  }
  if (state === 'error' || !payload) {
    return <Message title="Panoya ulaşılamadı" text="İnternet bağlantısını kontrol edin. Pano bir dakika içinde yeniden denenecek." />;
  }

  const config = payload.config || {};
  const day = clock.weekday;
  const bells = bellsForDay(config, day);
  const range = day <= 4 ? activeHourRange(payload.schedule, day) : null;
  const phase: BoardPhase = bells.length === 0 ? { kind: 'noLessons' } : computePhase(bells, range, day, clock.seconds);
  const view = describePhase(phase, clock.seconds, range ? Math.min(range.last, bells.length - 1) : null);
  const focus = focusHourOf(phase);
  const subs = todaysSubstitutions(payload.substitutions, day, now);
  const duties = day <= 4 ? todaysDuties(payload, day) : [];
  const announcements = activeAnnouncements(config, clock.date, mode);
  const hh = String(Math.floor(clock.seconds / 3600)).padStart(2, '0');
  const mm = String(Math.floor((clock.seconds % 3600) / 60)).padStart(2, '0');
  const dateText = new Date(now).toLocaleDateString('tr-TR', {
    timeZone: 'Europe/Istanbul', day: 'numeric', month: 'long', year: 'numeric', weekday: 'long',
  });
  const schoolName = (config.schoolName || '').trim();
  const noBells = bells.length === 0 || bells.some(b => parseTime(b.start) === null || parseTime(b.end) === null);
  const noProgram = !payload.publishedAt;

  const header = (
    <header className="flex items-start justify-between gap-[2vw]">
      <div className="min-w-0">
        <h1 className="font-extrabold tracking-tight text-white truncate" style={{ fontSize: mode === 'corridor' ? '3.2vw' : '2.4vw' }}>
          {schoolName || 'Okul Panosu'}
        </h1>
        {offline && <div className="mt-[0.3vw] text-[0.9vw] text-amber-200">● Bağlantı yok, son alınan bilgiler gösteriliyor</div>}
        {preview && <div className="mt-[0.3vw] text-[0.9vw] text-fuchsia-200">● Önizleme: gerçek saat değil</div>}
      </div>
      <div className="text-right shrink-0">
        <div className="font-extrabold tabular-nums leading-none text-white" style={{ fontSize: mode === 'corridor' ? '7vw' : '4.6vw' }}>
          {hh}<span className="board-colon">:</span>{mm}
        </div>
        <div className="text-[1.1vw] text-slate-200 mt-[0.4vw] flex items-center justify-end gap-[0.5vw]">
          <span className={`board-live-dot inline-block w-[0.6vw] h-[0.6vw] rounded-full ${offline ? 'bg-amber-300' : 'bg-emerald-400'}`} />
          {dateText}
        </div>
      </div>
    </header>
  );

  const phaseCard = (
    <Panel className="justify-center">
      <div className="flex items-center gap-[2vw] flex-wrap">
        <span className={`rounded-[0.8vw] px-[1.4vw] py-[0.5vw] font-extrabold ring-1 ${TONE_PILL[view.tone]} ${view.urgent ? 'board-urgent' : ''}`} style={{ fontSize: mode === 'corridor' ? '4vw' : '2.6vw' }}>
          {view.label}
        </span>
        {view.big && (
          <div>
            <div className="font-extrabold tabular-nums leading-none" style={{ fontSize: mode === 'corridor' ? '5.5vw' : '3.4vw' }}>{view.big}</div>
            <div className="text-[1.2vw] text-slate-300 mt-[0.3vw]">{view.sub}</div>
          </div>
        )}
        {!view.big && view.sub && <div className="text-[2vw] text-slate-200">{view.sub}</div>}
        {(view.range || view.bell) && (
          <div className="ml-auto text-right text-[1.2vw] text-slate-300 leading-relaxed">
            {view.range && <div className="tabular-nums">{view.range}</div>}
            {view.bell && <div className="font-semibold text-slate-100">{view.bell}</div>}
          </div>
        )}
      </div>
      {view.progress !== null && (
        <div className="mt-[0.8vw] h-[0.45vw] rounded-full bg-white/10 overflow-hidden">
          <div className={`h-full board-shimmer ${TONE_BAR[view.tone]}`} style={{ width: `${Math.min(100, Math.max(0, view.progress * 100))}%` }} />
        </div>
      )}
      {mode === 'corridor' && range && day <= 4 && (
        <div className="mt-[2vw] flex flex-wrap gap-[0.6vw]">
          {bells.slice(Math.min(range.first, bells.length - 1), Math.min(range.last, bells.length - 1) + 1).map((b, i) => {
            const h = Math.min(range.first, bells.length - 1) + i;
            const active = focus === h;
            const past = (parseTime(b.end) ?? 0) * 60 <= clock.seconds;
            return (
              <div
                key={h}
                className={`rounded-[0.7vw] px-[0.9vw] py-[0.4vw] text-center ring-1 ${active ? 'bg-white/25 ring-white/60' : past ? 'bg-white/5 ring-white/10 opacity-50' : 'bg-white/10 ring-white/20'}`}
              >
                <div className="text-[1vw] font-bold text-sky-100">{h + 1}. ders</div>
                <div className="text-[1.2vw] tabular-nums">{b.start}–{b.end}</div>
              </div>
            );
          })}
        </div>
      )}
    </Panel>
  );

  const dutyCard = (
    <Panel title="Bugünün nöbetçi öğretmenleri" className="min-h-0">
      {duties.length === 0 ? (
        <div className="text-[1.1vw] text-slate-400">Bugün için nöbet girilmemiş.</div>
      ) : (
        <FitBox maxPx={(mode === 'corridor' ? 4.2 : 2.4) * vh} minPx={(mode === 'corridor' ? 2.6 : 1.6) * vh} fitKey={`${day}-${duties.length}-${mode}`}>
          {duties.map(group => (
            <div key={group.place} className="flex items-baseline gap-[0.6em] mb-[0.45em]">
              <div className="shrink-0 w-[6em] truncate text-slate-300 text-[0.9em]">{group.place}</div>
              <div className="flex flex-wrap gap-[0.4em]">
                {group.teachers.map(t => (
                  <span key={`${t.name}-${t.hour}`} className="whitespace-nowrap rounded-full bg-sky-400/15 ring-1 ring-sky-300/30 px-[0.7em] py-[0.1em] font-semibold">
                    {t.name}
                    {t.hour >= 0 && <span className="ml-[0.35em] font-normal opacity-70 text-[0.85em]">{t.hour + 1}. saat</span>}
                  </span>
                ))}
              </div>
            </div>
          ))}
        </FitBox>
      )}
    </Panel>
  );

  const shell = (children: React.ReactNode) => (
    <div className="board-bg h-screen w-screen overflow-hidden text-white p-[1.6vw] flex flex-col gap-[1.2vw] select-none" style={{ fontFamily: 'Inter, system-ui, sans-serif' }}>
      {header}
      {children}
      <BoardFooter showApps={config.showApps !== false} />
      <FullscreenButton />
    </div>
  );

  if (noProgram || noBells) {
    return shell(
      <div className="flex-1 flex items-center justify-center">
        <Panel className="max-w-[60vw] text-center">
          <div className="text-[2vw] font-bold">Pano kurulumu tamamlanmadı</div>
          <div className="text-[1.3vw] text-slate-300 mt-[0.6vw]">
            {noProgram ? 'Ders programı henüz panoya gönderilmedi.' : 'Zil saatleri girilmemiş.'} Okul idaresi uygulamada “Okul Panosu” penceresinden tamamlayabilir.
          </div>
        </Panel>
      </div>,
    );
  }

  if (mode === 'corridor') {
    return shell(
      <>
        <div className="grid grid-cols-[1.6fr_1fr] gap-[1.2vw] flex-1 min-h-0">
          {phaseCard}
          {dutyCard}
        </div>
        <AnnouncementStrip items={announcements} large />
      </>,
    );
  }

  const rows = focus !== null ? classRowsAt(payload, day, focus, subs) : [];
  const statuses = focus !== null ? teacherStatusesAt(payload, day, focus, subs) : [];
  const byKind = (kind: TeacherStatus['kind']) => statuses.filter(s => s.kind === kind);
  const inLesson = byKind('inLesson');
  const inRoom = byKind('inRoom');
  const done = byKind('done');
  const later = byKind('later');
  const absent = byKind('absent');
  const columns = rows.length > 36 ? 3 : rows.length > 14 ? 2 : 1;
  const perColumn = Math.ceil(rows.length / columns) || 1;
  const statusKey = `${focus}-${statuses.length}-${inRoom.length}-${done.length}-${later.length}`;
  const focusTitle = focus === null
    ? ''
    : phase.kind === 'lesson' ? `${focus + 1}. derste hangi sınıfta kim var` : `${focus + 1}. derste (sıradaki) hangi sınıfta kim var`;

  return shell(
    <>
      <div className="grid grid-cols-[1.25fr_1fr] gap-[1.2vw] h-[24vh] shrink-0">
        {phaseCard}
        {dutyCard}
      </div>
      {focus === null ? (
        <div className="flex-1 flex items-center justify-center text-[2vw] text-slate-300">
          {phase.kind === 'afterSchool' ? 'Bugünkü dersler tamamlandı.' : 'Bugün ders yok.'}
        </div>
      ) : (
        <div className="grid grid-cols-[1.25fr_1fr] gap-[1.2vw] flex-1 min-h-0">
          <Panel title={focusTitle}>
            {rows.length === 0 ? (
              <div className="text-[1.2vw] text-slate-400">Bu saatte ders yok.</div>
            ) : (
              <FitBox maxPx={3.4 * vh} minPx={2.1 * vh} fitKey={`${focus}-${rows.length}-${columns}`}>
                <div className="grid gap-x-[1.4em] content-start grid-flow-col" style={{ gridTemplateColumns: `repeat(${columns}, minmax(0, 1fr))`, gridTemplateRows: `repeat(${perColumn}, auto)` }}>
                  {rows.map((r, i) => (
                    <div key={`${focus}-${r.classroomId}`} className="board-rise grid grid-cols-[4.2em_1fr_auto] items-baseline gap-[0.6em] border-b border-white/10 py-[0.2em]" style={{ animationDelay: `${Math.min(i, 30) * 40}ms` }}>
                      <span className="font-extrabold text-sky-100 truncate">{r.classroomName}</span>
                      <span className={`truncate font-semibold ${r.substituted ? 'text-amber-200' : ''}`}>
                        {r.teacherNames.join(', ')}
                        {r.substituted && <span className="ml-[0.4em] text-[0.8em] font-normal opacity-80">(görevli)</span>}
                      </span>
                      <span className="text-slate-300 truncate max-w-[7em]">{r.subjectName}</span>
                    </div>
                  ))}
                </div>
              </FitBox>
            )}
          </Panel>
          <Panel title={`${focus + 1}. derse göre öğretmenler`}>
            <FitBox key={`s-${focus}`} maxPx={2.4 * vh} minPx={1.6 * vh} fitKey={statusKey} className="board-rise">
              <StatusGroup title="DERSTE" count={inLesson.length} titleClass="text-slate-200" badgeClass="bg-white/15">
                <StatusChips items={inLesson} tone="bg-sky-400/15 ring-sky-300/30" />
              </StatusGroup>
              {inRoom.length > 0 && (
                <StatusGroup title="ÖĞRETMENLER ODASINDA" count={inRoom.length} titleClass="text-emerald-200" badgeClass="bg-emerald-300/20">
                  <StatusChips items={inRoom} tone="bg-emerald-400/15 ring-emerald-300/30" noteClass="text-emerald-200" />
                </StatusGroup>
              )}
              {later.length > 0 && (
                <StatusGroup title="OKULA GELECEKLER" count={later.length} titleClass="text-amber-200" badgeClass="bg-amber-300/20">
                  <StatusChips items={later} tone="bg-amber-300/10 ring-amber-200/25" />
                </StatusGroup>
              )}
              {done.length > 0 && (
                <StatusGroup title="DERSİ BİTENLER" count={done.length} titleClass="text-slate-400" badgeClass="bg-white/10">
                  <StatusChips items={done} tone="bg-white/5 ring-white/15 text-slate-300" />
                </StatusGroup>
              )}
              {absent.length > 0 && (
                <StatusGroup title="BUGÜN İZİNLİ / GÖREVLİ" count={absent.length} titleClass="text-rose-200" badgeClass="bg-rose-300/20">
                  <StatusChips items={absent} tone="bg-rose-400/10 ring-rose-300/25" />
                </StatusGroup>
              )}
            </FitBox>
          </Panel>
        </div>
      )}
      <AnnouncementStrip items={announcements} />
    </>,
  );
};

export default BoardView;
