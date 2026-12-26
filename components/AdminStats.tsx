import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { getApiBaseUrl } from '../services/authClient';
import { C, Card, FAIL_REASON_LABELS, PLATFORM_LABELS, fmt, fmtDateTime, fmtDay, fmtDuration } from './admin/shared';
import { PeopleCard, type PeopleInfo } from './admin/People';

/**
 * Yalnız uygulama sahibine açık kullanım istatistikleri (/admin).
 * Erişim, Railway'de tanımlı ADMIN_STATS_KEY ile yapılır; anahtar yalnız bu
 * tarayıcıda saklanır.
 */

type Stats = {
  generatedAt: string;
  timezone: string;
  devices: {
    total: number;
    active_1d: number;
    active_7d: number;
    active_30d: number;
    linked_to_account: number;
    new_7d: number;
    new_30d: number;
  };
  platforms: Array<{ platform: string; devices: number }>;
  solves: {
    today: number;
    last_7d: number;
    last_30d: number;
    total: number;
    solved_today: number;
    solved_7d: number;
    solved_30d: number;
    local_fallback_30d: number;
    failed_30d: number;
    devices_30d: number;
  };
  /** Son 30 günde program oluşturulamayan denemelerin sebep dağılımı. */
  failReasons?: Array<{ reason: string; count: number }>;
  daily: Array<{ day: string; devices: number; solves: number; solved: number }>;
  accounts: {
    users: number;
    users_7d: number;
    users_30d: number;
    teacher_users: number;
    schools: number;
    published_schedules: number;
    teacher_links: number;
  };
};

const KEY_STORAGE = 'ozarik.adminKey';

const niceMax = (value: number): number => {
  if (value <= 0) return 1;
  const pow = 10 ** Math.floor(Math.log10(value));
  const n = value / pow;
  const step = n <= 1 ? 1 : n <= 2 ? 2 : n <= 5 ? 5 : 10;
  return step * pow;
};

// --- Parçalar ----------------------------------------------------------------

const StatTile: React.FC<{ label: string; value: number; hint?: string }> = ({ label, value, hint }) => (
  <div
    className="rounded-xl px-4 py-3"
    style={{ background: C.surface, boxShadow: `0 0 0 1px ${C.border}` }}
  >
    <div className="text-xs" style={{ color: C.ink2 }}>{label}</div>
    <div className="mt-1 text-2xl font-semibold" style={{ color: C.ink }}>{fmt(value)}</div>
    {hint && <div className="mt-0.5 text-xs" style={{ color: C.muted }}>{hint}</div>}
  </div>
);

type ColumnDatum = { key: string; shortLabel: string; longLabel: string; value: number };

const ColumnChart: React.FC<{ data: ColumnDatum[]; unit: string; ariaLabel: string }> = ({ data, unit, ariaLabel }) => {
  const [active, setActive] = useState<number | null>(null);
  const max = niceMax(Math.max(0, ...data.map((d) => d.value)));
  const ticks = max % 2 === 0 ? [0, max / 2, max] : [0, max];
  const plotHeight = 150;
  const n = data.length;
  const lastIndex = n - 1;

  return (
    <div role="group" aria-label={ariaLabel}>
      <div className="flex">
        {/* Y ekseni */}
        <div className="relative mr-2 w-7 shrink-0" style={{ height: plotHeight }}>
          {ticks.map((t) => (
            <span
              key={t}
              className="absolute right-0 -translate-y-1/2 text-[11px]"
              style={{ bottom: `${(t / max) * 100}%`, color: C.muted, fontVariantNumeric: 'tabular-nums', transform: 'translateY(50%)' }}
            >
              {fmt(t)}
            </span>
          ))}
        </div>

        <div className="relative min-w-0 flex-1">
          {/* Izgara */}
          <div className="pointer-events-none absolute inset-x-0 top-0" style={{ height: plotHeight }}>
            {ticks.map((t) => (
              <div
                key={t}
                className="absolute inset-x-0"
                style={{ bottom: `${(t / max) * 100}%`, height: 1, background: t === 0 ? C.axis : C.grid }}
              />
            ))}
          </div>

          {/* Sütunlar */}
          <div className="relative flex items-end" style={{ height: plotHeight, gap: 2 }}>
            {data.map((d, i) => {
              const pct = (d.value / max) * 100;
              const isActive = active === i;
              return (
                <div
                  key={d.key}
                  tabIndex={0}
                  aria-label={`${d.longLabel}: ${fmt(d.value)} ${unit}`}
                  className="relative flex h-full min-w-0 flex-1 cursor-default items-end justify-center outline-none focus-visible:ring-2 focus-visible:ring-sky-500"
                  onPointerEnter={() => setActive(i)}
                  onPointerLeave={() => setActive((cur) => (cur === i ? null : cur))}
                  onFocus={() => setActive(i)}
                  onBlur={() => setActive((cur) => (cur === i ? null : cur))}
                >
                  {d.value > 0 && (
                    <div
                      style={{
                        width: '100%',
                        maxWidth: 24,
                        height: `max(${pct}%, 2px)`,
                        background: isActive ? C.seriesHover : C.series,
                        borderRadius: '4px 4px 0 0',
                        transition: 'background 120ms',
                      }}
                    />
                  )}
                  {/* Uç etiketi: yalnız son gün */}
                  {i === lastIndex && d.value > 0 && !isActive && (
                    <span
                      className="pointer-events-none absolute whitespace-nowrap text-[11px] font-medium"
                      style={{ bottom: `calc(${pct}% + 4px)`, color: C.ink2 }}
                    >
                      {fmt(d.value)}
                    </span>
                  )}
                </div>
              );
            })}
          </div>

          {/* Araç ipucu */}
          {active !== null && data[active] && (
            <div
              className="pointer-events-none absolute z-10 whitespace-nowrap rounded-md px-2.5 py-1.5 text-xs shadow-lg"
              style={{
                left: `${((active + 0.5) / n) * 100}%`,
                bottom: plotHeight - (data[active].value / max) * plotHeight + 26,
                transform: `translateX(${active < n * 0.15 ? '-15%' : active > n * 0.85 ? '-85%' : '-50%'})`,
                background: C.ink,
                color: '#ffffff',
              }}
            >
              <div className="flex items-center gap-1.5">
                <span style={{ display: 'inline-block', width: 10, height: 2, background: C.series, borderRadius: 1 }} />
                <span className="font-semibold">{fmt(data[active].value)}</span>
                <span style={{ color: '#c3c2b7' }}>{unit}</span>
              </div>
              <div style={{ color: '#c3c2b7' }}>{data[active].longLabel}</div>
            </div>
          )}

          {/* X ekseni */}
          <div className="relative mt-1.5 h-4">
            {data.map((d, i) =>
              i % 5 === 0 || i === lastIndex ? (
                <span
                  key={d.key}
                  className="absolute -translate-x-1/2 whitespace-nowrap text-[11px]"
                  style={{ left: `${((i + 0.5) / n) * 100}%`, color: C.muted, fontVariantNumeric: 'tabular-nums' }}
                >
                  {i === lastIndex ? 'Bugün' : d.shortLabel}
                </span>
              ) : null,
            )}
          </div>
        </div>
      </div>
    </div>
  );
};

const REVIEW_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789';

const generatePassword = (length = 18): string => {
  const bytes = new Uint8Array(length);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => REVIEW_ALPHABET[b % REVIEW_ALPHABET.length]).join('');
};

/** Mağaza incelemecileri için Google'sız, e-posta + şifreli hesap. */
const ReviewAccountCard: React.FC<{ adminKey: string; onChanged: () => void }> = ({ adminKey, onChanged }) => {
  const [email, setEmail] = useState('inceleme@ozarik.org');
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<{ email: string; password: string; schoolName: string; schoolId: number } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);

  const save = async () => {
    setBusy(true);
    setError(null);
    setResult(null);
    setCopied(false);
    try {
      const res = await fetch(`${getApiBaseUrl()}/api/admin/review-account`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Admin-Key': adminKey },
        body: JSON.stringify({ email: email.trim(), password }),
      });
      if (!res.ok) {
        const body = await res.json().catch(() => ({}));
        const detail = typeof body?.detail === 'string' ? body.detail : '';
        setError(
          detail === 'email-in-use'
            ? 'Bu e-posta gerçek bir hesaba ait. İnceleme için ayrı, hayali bir e-posta kullanın.'
            : res.status === 422
              ? 'E-posta geçersiz ya da şifre 12 karakterden kısa.'
              : `Kaydedilemedi (${res.status}).`,
        );
        return;
      }
      const body = await res.json();
      setResult({ email: body.email, password, schoolName: body.schoolName, schoolId: body.schoolId });
      setPassword('');
      onChanged();
    } catch {
      setError('Sunucuya ulaşılamadı.');
    } finally {
      setBusy(false);
    }
  };

  const copy = async (text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
    } catch {
      setCopied(false);
    }
  };

  return (
    <Card title="İnceleme hesabı" subtitle="Google Play ve Microsoft incelemecileri için Google'sız giriş">
      <div className="space-y-3 text-sm">
        <p style={{ color: C.ink2 }}>
          E-posta hayali olabilir. Hesap yalnız kendi demo okuluna bağlanır. Kaydetmek önceki şifreyi ve açık inceleme
          oturumlarını geçersiz kılar.
        </p>
        <div className="grid gap-2 sm:grid-cols-[1fr_1fr_auto]">
          <input
            type="email"
            value={email}
            onChange={(e) => setEmail(e.target.value)}
            placeholder="inceleme@ozarik.org"
            className="rounded-md border border-slate-300 px-3 py-1.5 focus:outline-none focus:ring-2 focus:ring-sky-500"
          />
          <div className="flex gap-2">
            <input
              type="text"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              placeholder="Şifre (en az 12 karakter)"
              autoComplete="off"
              className="min-w-0 flex-1 rounded-md border border-slate-300 px-3 py-1.5 font-mono focus:outline-none focus:ring-2 focus:ring-sky-500"
            />
            <button
              type="button"
              onClick={() => setPassword(generatePassword())}
              className="whitespace-nowrap rounded-md border border-slate-300 bg-white px-3 py-1.5 hover:bg-slate-50"
            >
              Üret
            </button>
          </div>
          <button
            type="button"
            onClick={save}
            disabled={busy || password.length < 12 || !email.trim()}
            className="rounded-md bg-sky-600 px-4 py-1.5 font-medium text-white hover:bg-sky-700 disabled:opacity-50"
          >
            {busy ? 'Kaydediliyor…' : 'Kaydet'}
          </button>
        </div>
        {error && <p role="alert" className="rounded-md bg-red-50 px-3 py-2 text-red-700">{error}</p>}
        {result && (
          <div role="status" className="space-y-1 rounded-md border border-emerald-200 bg-emerald-50 px-3 py-2 text-emerald-900">
            <p className="font-medium">Hesap hazır — bu bilgileri mağaza formlarına yapıştırın:</p>
            <p>E-posta: <span className="font-mono">{result.email}</span></p>
            <p className="flex flex-wrap items-center gap-2">
              Şifre: <span className="font-mono">{result.password}</span>
              <button type="button" onClick={() => copy(result.password)} className="rounded border border-emerald-300 bg-white px-2 py-0.5 text-xs">
                {copied ? 'Kopyalandı' : 'Kopyala'}
              </button>
            </p>
            <p>Okul: {result.schoolName} (#{result.schoolId})</p>
            <p className="text-xs">Şifre bu sayfadan çıkınca tekrar gösterilmez; unutursanız yeni şifre kaydedin.</p>
          </div>
        )}
      </div>
    </Card>
  );
};

type RailwayInfo = {
  tokenTanimli?: boolean;
  calismaAlani?: string | null;
  durum?: { billUsedUsd: number; billBudgetUsd: number; billPeriodEnd?: string | null } | null;
  ham?: unknown;
  butceUsd?: number;
  hata?: string;
  sonHata?: string | null;
  sonYanit?: unknown;
};

/** Fatura, ortak çözücü süresi ve hesabı olmayan cihazlar. */
const ServerCard: React.FC<{ info: PeopleInfo & { railway?: RailwayInfo } }> = ({ info }) => {
  const { poolUsedSeconds, poolSeconds } = info.pool;
  const bill = info.railway?.durum;
  const bars: Array<{ label: string; value: string; ratio: number }> = [];
  if (bill) {
    bars.push({
      label: 'Railway faturası (bu dönem)',
      value: `$${bill.billUsedUsd.toFixed(2)} / $${bill.billBudgetUsd.toFixed(2)}`,
      ratio: bill.billBudgetUsd > 0 ? bill.billUsedUsd / bill.billBudgetUsd : 0,
    });
  }
  if (poolSeconds > 0) {
    bars.push({ label: 'Ortak çözücü süresi (bu dönem)', value: `${fmtDuration(poolUsedSeconds)} / ${fmtDuration(poolSeconds)}`, ratio: poolUsedSeconds / poolSeconds });
  }
  return (
    <Card title="Sunucu masrafı" subtitle={`Kişi başı başlangıç ${fmtDuration(info.starterSeconds)}${info.monthlySeconds > 0 ? `, ayda ${fmtDuration(info.monthlySeconds)} eklenir` : ''}`}>
      <div className="grid gap-5 sm:grid-cols-2">
        {bars.map((bar) => (
          <div key={bar.label}>
            <div className="flex items-baseline justify-between gap-3 text-sm">
              <span style={{ color: C.ink2 }}>{bar.label}</span>
              <span className="font-semibold tabular-nums">{bar.value}</span>
            </div>
            <div className="mt-1 h-2 rounded" style={{ background: C.grid }}>
              <div className="h-2 rounded" style={{ width: `${Math.min(100, Math.max(1, bar.ratio * 100))}%`, background: bar.ratio >= 0.9 ? '#dc2626' : bar.ratio >= 0.7 ? '#d97706' : C.series }} />
            </div>
          </div>
        ))}
      </div>
      <p className="mt-3 text-xs" style={{ color: C.muted }}>
        Faturanın çoğu sunucunun açık durmasından gelir, çözücü küçük kısmıdır. Ortak süre dolarsa herkes tarayıcıdaki yedek çözücüye geçer; ayın 15'inde sıfırlanır.
      </p>
      {info.railway && (
        <div className="mt-3 rounded border p-2 text-xs" style={{ borderColor: C.border, color: C.ink2 }}>
          <strong>Railway bağlantısı: </strong>
          {!info.railway.tokenTanimli ? (
            <span style={{ color: C.muted }}>anahtar tanımlı değil, fatura okunamıyor.</span>
          ) : info.railway.durum ? (
            <span>
              bağlı · bu dönem <strong>${info.railway.durum.billUsedUsd.toFixed(2)}</strong> / $
              {info.railway.durum.billBudgetUsd.toFixed(2)} ({Math.round((info.railway.durum.billUsedUsd / info.railway.durum.billBudgetUsd) * 100)}%)
              {info.railway.durum.billPeriodEnd ? ` · dönem sonu ${info.railway.durum.billPeriodEnd.slice(0, 10)}` : ''}
            </span>
          ) : (
            <span style={{ color: '#b45309' }}>
              anahtar var ama Railway'den rakam alınamadı
              {info.railway.calismaAlani ? ` (çalışma alanı bulundu: ${info.railway.calismaAlani})` : ' (çalışma alanı da bulunamadı — anahtar yetkisi ya da sorgu adları)'}
              {info.railway.hata ? ` · ${info.railway.hata}` : ''}
              {info.railway.sonHata ? <span className="block mt-1">Railway cevabı: {info.railway.sonHata}</span> : null}
            </span>
          )}
          {info.railway.tokenTanimli && !info.railway.durum && (info.railway.ham ?? info.railway.sonYanit) != null && (
            <pre className="mt-1 overflow-auto rounded bg-slate-100 p-1 text-[10px]" style={{ maxHeight: 120 }}>
              {JSON.stringify(info.railway.ham ?? info.railway.sonYanit, null, 1)}
            </pre>
          )}
        </div>
      )}
      {info.anonymousDevices.length > 0 && (
        <details className="mt-3 text-sm">
          <summary className="cursor-pointer" style={{ color: C.ink2 }}>Hesaba bağlı olmayan {info.anonymousDevices.length} cihaz</summary>
          <ul className="mt-2 space-y-1 text-xs tabular-nums" style={{ color: C.ink2 }}>
            {info.anonymousDevices.map((d) => (
              <li key={d.key}>{d.key.replace('device:', '').slice(0, 8)} · {fmt(d.total)} deneme · {fmtDuration(d.seconds_used)} harcadı · son {fmtDateTime(d.last_solve_at)}</li>
            ))}
          </ul>
        </details>
      )}
    </Card>
  );
};

type Tab = 'ozet' | 'kisiler' | 'sunucu' | 'ayarlar';
const TABS: Array<{ key: Tab; label: string }> = [
  { key: 'ozet', label: 'Özet' },
  { key: 'kisiler', label: 'Kişiler' },
  { key: 'sunucu', label: 'Sunucu' },
  { key: 'ayarlar', label: 'Ayarlar' },
];
const tabFromHash = (): Tab => TABS.find((t) => `#${t.key}` === window.location.hash)?.key ?? 'ozet';

// --- Sayfa -------------------------------------------------------------------

const AdminStats: React.FC = () => {
  const [key, setKey] = useState<string>(() => {
    try {
      return window.localStorage.getItem(KEY_STORAGE) || '';
    } catch {
      return '';
    }
  });
  const [keyInput, setKeyInput] = useState('');
  const [stats, setStats] = useState<Stats | null>(null);
  const [people, setPeople] = useState<(PeopleInfo & { railway?: RailwayInfo }) | null>(null);
  const [tab, setTab] = useState<Tab>(tabFromHash);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async (adminKey: string) => {
    if (!adminKey) return;
    setLoading(true);
    setError(null);
    try {
      const res = await fetch(`${getApiBaseUrl()}/api/admin/stats`, { headers: { 'X-Admin-Key': adminKey } });
      if (res.status === 401) {
        setError('Anahtar yanlış. Railway\'deki ADMIN_STATS_KEY ile aynı olmalı.');
        setStats(null);
        return;
      }
      if (res.status === 503) {
        const body = await res.json().catch(() => ({}));
        setError(
          body?.detail === 'admin-stats-key-not-configured'
            ? 'Sunucuda ADMIN_STATS_KEY tanımlı değil. Railway → Variables bölümüne ekleyip yeniden dağıtın.'
            : 'İstatistikler için sunucu veritabanı gerekli.',
        );
        return;
      }
      if (!res.ok) {
        setError(`Sunucu hatası (${res.status}).`);
        return;
      }
      setStats((await res.json()) as Stats);
      const peopleRes = await fetch(`${getApiBaseUrl()}/api/admin/people`, { headers: { 'X-Admin-Key': adminKey } });
      if (!peopleRes.ok) {
        setError(`Kişi listesi alınamadı (${peopleRes.status}).`);
        return;
      }
      setPeople(await peopleRes.json());
    } catch {
      setError('Sunucuya ulaşılamadı.');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (key) void load(key);
  }, [key, load]);

  const saveKey = (event: React.FormEvent) => {
    event.preventDefault();
    const trimmed = keyInput.trim();
    if (!trimmed) return;
    try {
      window.localStorage.setItem(KEY_STORAGE, trimmed);
    } catch {
      // yalnız bu oturum için geçerli olur
    }
    setKeyInput('');
    setKey(trimmed);
  };

  const forgetKey = () => {
    try {
      window.localStorage.removeItem(KEY_STORAGE);
    } catch {
      // yok say
    }
    setKey('');
    setStats(null);
    setPeople(null);
    setError(null);
  };

  const deviceSeries = useMemo<ColumnDatum[]>(
    () => (stats?.daily ?? []).map((d) => ({ key: d.day, shortLabel: fmtDay(d.day), longLabel: fmtDay(d.day, true), value: d.devices })),
    [stats],
  );
  const solveSeries = useMemo<ColumnDatum[]>(
    () => (stats?.daily ?? []).map((d) => ({ key: d.day, shortLabel: fmtDay(d.day), longLabel: fmtDay(d.day, true), value: d.solved })),
    [stats],
  );
  const platformMax = Math.max(1, ...(stats?.platforms ?? []).map((p) => p.devices));

  if (!key) {
    return (
      <main className="min-h-screen px-4 py-10" style={{ background: C.page }}>
        <div className="mx-auto max-w-sm">
          <Card title="Kullanım istatistikleri" subtitle="Yalnız uygulama sahibine açıktır.">
            <form onSubmit={saveKey} className="space-y-3">
              <label className="block text-sm" style={{ color: C.ink2 }}>
                Yönetici anahtarı
                <input
                  type="password"
                  autoComplete="off"
                  value={keyInput}
                  onChange={(e) => setKeyInput(e.target.value)}
                  className="mt-1 block w-full rounded-md border border-slate-300 px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-sky-500"
                  placeholder="Railway → ADMIN_STATS_KEY"
                />
              </label>
              <button type="submit" className="w-full rounded-md bg-sky-600 px-4 py-2 text-sm font-medium text-white hover:bg-sky-700">
                Göster
              </button>
              <p className="text-xs" style={{ color: C.muted }}>Anahtar yalnız bu tarayıcıda saklanır.</p>
            </form>
          </Card>
        </div>
      </main>
    );
  }

  const s = stats;
  const openTab = (next: Tab) => {
    setTab(next);
    window.history.replaceState(null, '', `#${next}`);
  };
  const waiting = people?.people.filter((p) => p.requested_at).length ?? 0;

  return (
    <main className="min-h-screen px-4 py-6 sm:px-6 lg:px-8" style={{ background: C.page, color: C.ink }}>
      <div className="mx-auto max-w-7xl space-y-5">
        <header className="flex flex-wrap items-end justify-between gap-3">
          <div>
            <h1 className="text-2xl font-semibold">DersTimeTable yönetim</h1>
            <p className="mt-1 text-sm" style={{ color: C.ink2 }}>
              {s ? `Son güncelleme: ${fmtDateTime(s.generatedAt)} · Saat dilimi: ${s.timezone}` : 'Yükleniyor…'}
            </p>
          </div>
          <div className="flex gap-2">
            <button
              type="button"
              onClick={() => void load(key)}
              disabled={loading}
              className="rounded-md border border-slate-300 bg-white px-3 py-1.5 text-sm hover:bg-slate-50 disabled:opacity-60"
            >
              {loading ? 'Yenileniyor…' : 'Yenile'}
            </button>
            <button type="button" onClick={forgetKey} className="rounded-md px-3 py-1.5 text-sm text-slate-500 hover:text-slate-800">
              Anahtarı unut
            </button>
          </div>
        </header>

        <nav className="flex flex-wrap gap-1 border-b" style={{ borderColor: C.grid }} aria-label="Yönetim bölümleri">
          {TABS.map((t) => (
            <button
              key={t.key}
              type="button"
              aria-current={tab === t.key ? 'page' : undefined}
              onClick={() => openTab(t.key)}
              className={`-mb-px border-b-2 px-4 py-2 text-sm font-medium ${tab === t.key ? 'border-sky-600 text-sky-700' : 'border-transparent text-slate-600 hover:text-slate-900'}`}
            >
              {t.label}
              {t.key === 'kisiler' && waiting > 0 && <span className="ml-1.5 rounded-full bg-amber-200 px-1.5 text-xs text-amber-900">{waiting}</span>}
            </button>
          ))}
        </nav>

        {error && (
          <div role="alert" className="rounded-md border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-700">
            {error}
          </div>
        )}

        {people && tab !== 'ozet' && (
          <div style={{ opacity: loading ? 0.55 : 1, transition: 'opacity 150ms' }}>
            {tab === 'kisiler' && <PeopleCard info={people} adminKey={key} onChanged={() => load(key)} />}
            {tab === 'sunucu' && <ServerCard info={people} />}
          </div>
        )}
        {tab === 'ayarlar' && <ReviewAccountCard adminKey={key} onChanged={() => void load(key)} />}

        {waiting > 0 && tab === 'ozet' && (
          <button type="button" onClick={() => openTab('kisiler')} className="block w-full rounded-md border border-amber-300 bg-amber-50 px-3 py-2 text-left text-sm font-medium text-amber-900 hover:bg-amber-100">
            {waiting} kişi ek süre bekliyor. Kişiler bölümünde en üstte.
          </button>
        )}

        {s && tab === 'ozet' && (
          <div className="space-y-5" style={{ opacity: loading ? 0.55 : 1, transition: 'opacity 150ms' }}>
            {s.devices.total === 0 && (
              <p className="rounded-md border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-800">
                Sayım yeni başladı. Uygulama açıldıkça ve program oluşturuldukça veriler burada birikecek.
              </p>
            )}

            {/* Cihazlar */}
            <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
              <StatTile label="Bugün aktif cihaz" value={s.devices.active_1d} hint="son 24 saat" />
              <StatTile label="Son 7 gün aktif" value={s.devices.active_7d} hint={`${fmt(s.devices.new_7d)} yeni cihaz`} />
              <StatTile label="Son 30 gün aktif" value={s.devices.active_30d} hint={`${fmt(s.devices.new_30d)} yeni cihaz`} />
              <StatTile label="Toplam cihaz" value={s.devices.total} hint={`${fmt(s.devices.linked_to_account)} tanesi bir hesaba bağlı`} />
            </div>

            {/* Program oluşturma */}
            <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
              <StatTile label="Bugün oluşan program" value={s.solves.solved_today} hint={`${fmt(s.solves.today)} denemeden`} />
              <StatTile label="Son 7 günde oluşan" value={s.solves.solved_7d} hint={`${fmt(s.solves.last_7d)} denemeden`} />
              <StatTile
                label="Son 30 günde oluşan"
                value={s.solves.solved_30d}
                hint={`${fmt(s.solves.last_30d)} denemeden, ${fmt(s.solves.devices_30d)} cihaz`}
              />
              <StatTile
                label="Oluşmayan (30 gün)"
                value={s.solves.failed_30d}
                hint={`${fmt(s.solves.local_fallback_30d)} kez yedek çözücü devreye girdi`}
              />
            </div>

            {(s.failReasons?.length ?? 0) > 0 && (
              <Card
                title="Program neden oluşmadı"
                subtitle="Son 30 gün · başarısız denemelerde çözücüyü engelleyen kural"
              >
                <ul className="space-y-2">
                  {(s.failReasons ?? []).map((r) => (
                    <li key={r.reason} className="flex items-center justify-between gap-3 text-sm">
                      <span style={{ color: C.ink }}>{FAIL_REASON_LABELS[r.reason] ?? r.reason}</span>
                      <span className="font-semibold tabular-nums" style={{ color: C.ink }}>{fmt(r.count)}</span>
                    </li>
                  ))}
                </ul>
              </Card>
            )}

            <div className="grid gap-5 lg:grid-cols-2">
              <Card title="Günlük aktif cihaz" subtitle="Son 30 gün, uygulamayı açan farklı cihaz sayısı">
                <ColumnChart data={deviceSeries} unit="cihaz" ariaLabel="Son 30 günde günlük aktif cihaz sayısı" />
              </Card>
              <Card title="Günlük oluşan program" subtitle="Son 30 gün, başarıyla oluşan program sayısı">
                <ColumnChart data={solveSeries} unit="program" ariaLabel="Son 30 günde günlük oluşan program sayısı" />
              </Card>
            </div>

            <details className="rounded-xl bg-white px-4 py-3 text-sm" style={{ boxShadow: `0 0 0 1px ${C.border}` }}>
              <summary className="cursor-pointer" style={{ color: C.ink2 }}>Günlük verileri tablo olarak göster</summary>
              <div className="mt-3 max-h-80 overflow-auto">
                <table className="w-full text-left">
                  <thead>
                    <tr style={{ color: C.ink2 }}>
                      <th className="py-1 pr-4 font-medium">Gün</th>
                      <th className="py-1 pr-4 text-right font-medium">Aktif cihaz</th>
                      <th className="py-1 pr-4 text-right font-medium">Deneme</th>
                      <th className="py-1 text-right font-medium">Oluşan</th>
                    </tr>
                  </thead>
                  <tbody style={{ fontVariantNumeric: 'tabular-nums' }}>
                    {[...s.daily].reverse().map((d) => (
                      <tr key={d.day} className="border-t" style={{ borderColor: C.grid }}>
                        <td className="py-1 pr-4">{fmtDay(d.day, true)}</td>
                        <td className="py-1 pr-4 text-right">{fmt(d.devices)}</td>
                        <td className="py-1 pr-4 text-right">{fmt(d.solves)}</td>
                        <td className="py-1 text-right">{fmt(d.solved)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </details>

            <div className="grid gap-5 lg:grid-cols-3">
              <Card title="Platform" subtitle="Son 30 günde aktif cihaz">
                {s.platforms.length === 0 ? (
                  <p className="text-sm" style={{ color: C.muted }}>Henüz veri yok.</p>
                ) : (
                  <ul className="space-y-3">
                    {s.platforms.map((p) => (
                      <li key={p.platform}>
                        <div className="flex items-baseline justify-between text-sm">
                          <span style={{ color: C.ink2 }}>{PLATFORM_LABELS[p.platform] ?? p.platform}</span>
                          <span className="font-semibold">{fmt(p.devices)}</span>
                        </div>
                        <div className="mt-1 h-2 w-full rounded" style={{ background: C.grid }}>
                          <div
                            className="h-2"
                            style={{ width: `${(p.devices / platformMax) * 100}%`, background: C.series, borderRadius: '0 4px 4px 0' }}
                          />
                        </div>
                      </li>
                    ))}
                  </ul>
                )}
              </Card>

              <Card title="Hesaplar ve okullar" subtitle="Bulut tarafı" className="lg:col-span-2">
                <dl className="grid grid-cols-2 gap-x-6 gap-y-3 text-sm sm:grid-cols-4">
                  {[
                    ['Kayıtlı kullanıcı', s.accounts.users, `${fmt(s.accounts.users_7d)} bu hafta`],
                    ['Öğretmen hesabı', s.accounts.teacher_users, `${fmt(s.accounts.teacher_links)} bağlantı`],
                    ['Okul', s.accounts.schools, people ? `${fmt(people.people.reduce((n, p) => n + p.schools.filter((x) => !x.empty && !x.starter_only).length, 0))} tanesi kendi verisini girmiş` : ''],
                    ['Yayınlanan program', s.accounts.published_schedules, 'öğretmenlerle paylaşılan'],
                  ].map(([label, value, hint]) => (
                    <div key={String(label)}>
                      <dt style={{ color: C.ink2 }}>{label}</dt>
                      <dd className="mt-0.5 text-xl font-semibold">{fmt(Number(value))}</dd>
                      <dd className="text-xs" style={{ color: C.muted }}>{hint}</dd>
                    </div>
                  ))}
                </dl>
              </Card>
            </div>

            <p className="text-xs" style={{ color: C.muted }}>
              Sayılanlar: rastgele cihaz kimliği, uygulamanın açılması ve program oluşturma (sınıf/öğretmen sayısı ve çözücü türüyle).
              IP adresi, okul/öğretmen verisi, isim veya e-posta sayım olaylarıyla gönderilmez.
            </p>
          </div>
        )}
      </div>
    </main>
  );
};

export default AdminStats;
