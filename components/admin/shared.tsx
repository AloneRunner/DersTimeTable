import React from 'react';

/** Yönetici panelinin ortak parçaları: renkler, biçimler, kart. */

// Grafik rolleri (dataviz referans paleti, açık yüzey)
export const C = {
  surface: '#fcfcfb',
  page: '#f9f9f7',
  ink: '#0b0b0b',
  ink2: '#52514e',
  muted: '#898781',
  grid: '#e1e0d9',
  axis: '#c3c2b7',
  series: '#2a78d6',
  seriesHover: '#1c5cab',
  border: 'rgba(11,11,11,0.10)',
};

export const nf = new Intl.NumberFormat('tr-TR');
export const fmt = (n: number | null | undefined) => nf.format(Number(n) || 0);

export const fmtDateTime = (iso: string | null | undefined) => {
  if (!iso) return '—';
  const d = new Date(iso);
  return Number.isNaN(d.getTime())
    ? '—'
    : d.toLocaleString('tr-TR', { day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' });
};

export const fmtDay = (isoDay: string, long = false) => {
  const [y, m, d] = isoDay.split('-').map(Number);
  const date = new Date(y, (m || 1) - 1, d || 1);
  return long
    ? date.toLocaleDateString('tr-TR', { weekday: 'short', day: 'numeric', month: 'long' })
    : `${String(d).padStart(2, '0')}.${String(m).padStart(2, '0')}`;
};

export const PLATFORM_LABELS: Record<string, string> = {
  web: 'Web tarayıcı',
  windows: 'Windows (Microsoft Store)',
  android: 'Android (Google Play)',
};

export const Card: React.FC<{ title?: string; subtitle?: string; children: React.ReactNode; className?: string }> = ({
  title,
  subtitle,
  children,
  className = '',
}) => (
  <section
    className={`rounded-xl p-4 sm:p-5 ${className}`}
    style={{ background: C.surface, boxShadow: `0 0 0 1px ${C.border}` }}
  >
    {title && (
      <header className="mb-3">
        <h2 className="text-base font-semibold" style={{ color: C.ink }}>{title}</h2>
        {subtitle && <p className="mt-0.5 text-xs" style={{ color: C.ink2 }}>{subtitle}</p>}
      </header>
    )}
    {children}
  </section>
);

/**
 * Sunucudaki teşhisin bulduğu engel türlerinin okunur karşılıkları.
 * Etiketler server/diagnose.py içindeki `blocker` değerleriyle birebir aynı.
 */
export const FAIL_REASON_LABELS: Record<string, string> = {
  availability_teacher: 'Bir öğretmenin müsaitliği',
  availability: 'Öğretmen müsaitlikleri (birkaç öğretmen)',
  blocks: "2'li / 3'lü blok dersler",
  fixed: 'Saate sabitlenmiş dersler',
  pinned_teacher: 'Derse sabitlenen öğretmen',
  daily_max: 'Öğretmen günlük ders sınırı',
  max_consec: 'Art arda ders sınırı',
  weekly_max: 'Öğretmen haftalık ders sınırı',
  not_same_day: '"Aynı gün olamaz" kuralı',
  same_day_split: 'Ders aynı gün bölünemiyor',
  gap_limit: 'Öğretmen boşluk sınırı',
  day_capacity: 'Bir gün için öğretmen yetmiyor',
  hour_capacity: 'Bir ders saatinde öğretmen yetmiyor',
  unknown: 'Teşhis sebebi bulamadı',
  timeout: 'Süre doldu, engel bulunamadı',
  quota: 'Sunucu kotası doldu (yedek çözücüyle denendi)',
  crash: 'Beklenmeyen hata (istemci)',
  // Sebep yazılmamış eski kayıtlar: 16 Eylül 2026 öncesi denemeler VE o tarihten
  // sonraki süre aşımları (o zaman süre aşımında teşhis koşmuyordu).
  kaydedilmemis: 'Sebep kaydedilmemiş (eski kayıt; çoğu süre aşımı)',
};

export type SolveAttempt = {
  solved?: boolean;
  status?: string | null;
  blocker?: string | null;
  seconds?: number;
  timeLimit?: number;
  blocksRelaxed?: boolean;
  maxConsec?: number | null;
  preferences?: Record<string, unknown>;
  classrooms?: number;
  teachers?: number;
};

export const fmtDuration = (seconds: number): string => {
  const s = Math.max(0, Math.round(seconds));
  if (s < 60) return `${s} sn`;
  const m = Math.floor(s / 60);
  return m < 60 ? `${m} dk ${s % 60} sn` : `${Math.floor(m / 60)} sa ${m % 60} dk`;
};

// Kullanıcının gelişmiş ayarlarda işaretlediği kutuların sunucuya giden adları.
export const describePreferences = (prefs: Record<string, unknown>): string => {
  const parts: string[] = [];
  if (prefs.teacherGapWeight || prefs.nogapWeight) parts.push('boşlukları azalt');
  if (prefs.maxTeacherGapHours != null) parts.push(`en fazla ${prefs.maxTeacherGapHours} boş saat`);
  if (prefs.allowSameDaySplit) parts.push('ders aynı gün bölünebilir');
  if (prefs.teacherDailyMaxHours != null) parts.push(`öğretmen günde en fazla ${prefs.teacherDailyMaxHours} ders`);
  if (prefs.edgeWeight) parts.push('ilk/son saatleri az kullan');
  return parts.join(', ');
};

export const describeAttempt = (a: SolveAttempt): string => {
  const parts = [
    a.solved ? 'oluştu' : a.status === 'UNKNOWN' ? 'süre doldu' : a.status === 'INFEASIBLE' ? 'imkânsız' : 'oluşmadı',
    `${a.seconds ?? '?'} sn sürdü (arama sınırı ${a.timeLimit ?? '?'} sn${!a.solved && a.blocker ? ', gerisi teşhis' : ''})`,
    `art arda ${a.maxConsec ?? 'sınırsız'}`,
    a.blocksRelaxed ? 'bloklar esnetilerek' : null,
    a.blocker ? `engel: ${FAIL_REASON_LABELS[a.blocker] ?? a.blocker}` : null,
    a.preferences && describePreferences(a.preferences) ? `tercihler: ${describePreferences(a.preferences)}` : null,
    a.teachers != null ? `${a.teachers} öğretmen · ${a.classrooms} sınıf` : null,
  ];
  return parts.filter(Boolean).join(' · ');
};
