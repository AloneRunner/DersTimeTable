import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { getApiBaseUrl } from '../../services/authClient';
import { C, Card, PLATFORM_LABELS, describeAttempt, fmt, fmtDateTime, fmtDuration, type SolveAttempt } from './shared';

/**
 * Kişiler: her kişi TEK satır. Okulu, verisi, denemeleri ve geçerli kalan süresi yan yana;
 * süre verme, veri indirme ve silme o satırın içinde. Eskiden aynı kişi üç ayrı tabloda,
 * her birinde başka sırada görünüyordu.
 */

export type AdminSchool = {
  id: number;
  name: string;
  created_at: string;
  members: Array<{ email: string; role: string | null }>;
  teachers: number;
  classrooms: number;
  subjects: number;
  data_updated_at: string | null;
  published: boolean;
  starter_only: boolean;
  empty: boolean;
};

type QuotaRow = {
  key: string;
  kind: string;
  total: number;
  bonus: number;
  seconds_used: number;
  base_left: number;
  requested_at: string | null;
  last_solve_at: string | null;
  last_attempt?: SolveAttempt | null;
  fingerprint_size: number;
};

export type AdminPerson = {
  id: number;
  email: string;
  name: string | null;
  role: string | null;
  created_at: string;
  last_seen: string | null;
  solves: number;
  solved: number;
  failed: number;
  last_solve: string | null;
  platforms: string[];
  schools: AdminSchool[];
  exempt: boolean;
  base_left: number;
  bonus: number;
  seconds_used: number;
  requested_at: string | null;
  last_attempt: SolveAttempt | null;
  quota_rows: QuotaRow[];
};

export type PeopleInfo = {
  starterSeconds: number;
  monthlySeconds: number;
  pool: { poolUsedSeconds: number; poolSeconds: number };
  people: AdminPerson[];
  orphanSchools: AdminSchool[];
  anonymousDevices: QuotaRow[];
};

type Stage = 'stuck' | 'done' | 'typing' | 'starter' | 'noschool';

const STAGES: Record<Stage, { label: string; className: string; hint: string }> = {
  stuck: { label: 'Takıldı', className: 'bg-red-50 text-red-800', hint: 'Son denemesinde program oluşmadı' },
  done: { label: 'Programı oluştu', className: 'bg-emerald-50 text-emerald-800', hint: 'Son denemesi başarılı' },
  typing: { label: 'Veri giriyor', className: 'bg-sky-50 text-sky-800', hint: 'Kendi verisi var, henüz program denemedi' },
  starter: { label: 'Veri girmemiş', className: 'bg-slate-100 text-slate-700', hint: 'Okul açmış, hazır gelen örnekten (1 öğretmen, 1 sınıf, 1 ders) öteye geçmemiş' },
  noschool: { label: 'Okulsuz', className: 'bg-slate-100 text-slate-700', hint: 'Giriş yapmış ama okul adını yazmadan çıkmış' },
};

const stageOf = (p: AdminPerson): Stage => {
  const attempt = p.last_attempt;
  if (attempt && (attempt.teachers ?? 0) > 0) return attempt.solved ? 'done' : 'stuck';
  if (p.solved > 0) return 'done';
  if (p.schools.length === 0) return 'noschool';
  return p.schools.every((s) => s.empty || s.starter_only) ? 'starter' : 'typing';
};

type SortKey = 'email' | 'stage' | 'size' | 'solves' | 'left' | 'last_seen' | 'created_at';
type FilterKey = 'all' | 'requests' | 'spent' | Stage;

const STAGE_ORDER: Stage[] = ['stuck', 'typing', 'done', 'starter', 'noschool'];
const totalLeft = (p: AdminPerson) => (p.exempt ? Number.MAX_SAFE_INTEGER : p.base_left + p.bonus);
const dataSize = (p: AdminPerson) => p.schools.reduce((sum, s) => sum + (s.starter_only ? 0 : s.teachers + s.classrooms + s.subjects), 0);
const time = (iso: string | null) => (iso ? new Date(iso).getTime() || 0 : 0);

const sortValue = (p: AdminPerson, key: SortKey): number | string => {
  switch (key) {
    case 'email': return p.email.toLocaleLowerCase('tr-TR');
    case 'stage': return STAGE_ORDER.indexOf(stageOf(p));
    case 'size': return dataSize(p);
    case 'solves': return p.solves;
    case 'left': return totalLeft(p);
    case 'last_seen': return time(p.last_seen);
    default: return time(p.created_at);
  }
};

const btn = 'rounded-md border border-slate-300 bg-white px-2.5 py-1 text-xs font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-50';

const schoolSize = (s: AdminSchool) =>
  s.empty ? 'boş' : s.starter_only ? 'yalnız hazır örnek' : `${s.teachers} öğretmen · ${s.classrooms} sınıf · ${s.subjects} ders`;

/** Yalnız bu kişinin üye olduğu okullar; ortak okul hesapla birlikte silinmez. */
const ownSchools = (p: AdminPerson) => p.schools.filter((s) => s.members.length <= 1);

type DeleteRequest = { people: AdminPerson[]; orphans: AdminSchool[] };

const DeleteDialog: React.FC<{
  request: DeleteRequest;
  adminKey: string;
  onClose: () => void;
  onDone: (message: { kind: 'ok' | 'error'; text: string }) => void;
}> = ({ request, adminKey, onClose, onDone }) => {
  const { people, orphans } = request;
  const [mode, setMode] = useState<'account' | 'schools'>('account');
  const [typed, setTyped] = useState('');
  const [busy, setBusy] = useState(false);
  const confirmed = typed.trim().toLocaleUpperCase('tr-TR').replace(/İ/g, 'I') === 'SIL';
  const withoutAccount = people.length === 0;
  const schoolCount = orphans.length + people.reduce((n, p) => n + ownSchools(p).length, 0);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape' && !busy) onClose(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [busy, onClose]);

  const run = async () => {
    if (!confirmed || busy) return;
    setBusy(true);
    const failed: string[] = [];
    let accounts = 0;
    let schools = 0;
    const call = async (label: string, url: string, init: RequestInit): Promise<any | null> => {
      try {
        const res = await fetch(`${getApiBaseUrl()}${url}`, {
          ...init,
          headers: { 'X-Admin-Key': adminKey, 'Content-Type': 'application/json' },
        });
        if (res.ok) return await res.json();
        failed.push(`${label} (${res.status})`);
      } catch {
        failed.push(`${label} (bağlantı hatası)`);
      }
      return null;
    };
    const dropSchool = async (s: AdminSchool) => {
      if (await call(`#${s.id} ${s.name}`, `/api/admin/schools/${s.id}`, { method: 'DELETE' })) schools += 1;
    };
    for (const person of people) {
      if (mode === 'account') {
        const res = await call(person.email, `/api/admin/users/${person.id}/delete`, {
          method: 'POST',
          body: JSON.stringify({ email: person.email }),
        });
        if (res) {
          accounts += 1;
          schools += (res.deletedSchoolIds ?? []).length;
        }
      } else {
        for (const school of ownSchools(person)) await dropSchool(school);
      }
    }
    for (const school of orphans) await dropSchool(school);
    const done = [accounts ? `${accounts} hesap` : '', schools ? `${schools} okul` : ''].filter(Boolean).join(' ve ');
    onDone(failed.length
      ? { kind: 'error', text: `${done ? `${done} silindi. ` : ''}Silinemeyenler: ${failed.join(', ')}` }
      : { kind: 'ok', text: `${done || 'Hiçbir kayıt'} silindi.` });
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4" role="dialog" aria-modal="true" aria-label="Silme onayı">
      <div className="max-h-[90vh] w-full max-w-lg overflow-y-auto rounded-xl bg-white p-5 shadow-2xl">
        <h2 className="text-lg font-semibold text-red-800">
          {people.length === 1 ? `${people[0].email} siliniyor` : people.length > 1 ? `${people.length} kişi siliniyor` : `${orphans.length} okul siliniyor`}
        </h2>
        {!withoutAccount && (
          <div className="mt-3 space-y-1.5 text-sm">
            <label className="flex items-start gap-2">
              <input type="radio" name="delete-mode" className="mt-1" checked={mode === 'account'} onChange={() => setMode('account')} />
              <span><strong>Hesabı ve okulunu sil.</strong> Kişi bir daha girerse sıfırdan kaydolur.</span>
            </label>
            <label className="flex items-start gap-2">
              <input type="radio" name="delete-mode" className="mt-1" checked={mode === 'schools'} onChange={() => setMode('schools')} />
              <span><strong>Yalnız okulunu ve verisini sil.</strong> Hesap kalır, girince yeni okul adı sorulur.</span>
            </label>
          </div>
        )}
        <p className="mt-4 text-sm font-medium">Silinecekler</p>
        <ul className="mt-1 max-h-60 space-y-2 overflow-y-auto rounded-md border border-slate-200 bg-slate-50 p-3 text-sm">
          {people.map((p) => {
            const shared = p.schools.filter((s) => s.members.length > 1);
            return (
              <li key={p.id}>
                {mode === 'account' ? <strong>Hesap: {p.email}</strong> : <span>{p.email} (hesabı kalır)</span>}
                {ownSchools(p).map((s) => <div key={s.id} className="pl-3 text-slate-700">Okul: #{s.id} {s.name} — {schoolSize(s)}</div>)}
                {p.schools.length === 0 && <div className="pl-3 text-slate-500">Okulu yok</div>}
                {shared.map((s) => <div key={s.id} className="pl-3 text-slate-500">#{s.id} {s.name} kalır, başka üyesi var</div>)}
              </li>
            );
          })}
          {orphans.map((s) => <li key={`o${s.id}`}>Okul: #{s.id} {s.name} — {schoolSize(s)}</li>)}
        </ul>
        <p className="mt-3 text-sm text-red-800">Geri alınamaz. Onaylamak için SİL yazın.</p>
        <input
          value={typed}
          onChange={(e) => setTyped(e.target.value)}
          onKeyDown={(e) => { if (e.key === 'Enter') void run(); }}
          autoFocus
          aria-label="Onay için SİL yazın"
          className="mt-1 w-full rounded-md border border-slate-300 px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-red-500"
        />
        <div className="mt-4 flex justify-end gap-2">
          <button type="button" onClick={onClose} disabled={busy} className="rounded-md border border-slate-300 px-4 py-2 text-sm hover:bg-slate-50">Vazgeç</button>
          <button
            type="button"
            onClick={() => void run()}
            disabled={!confirmed || busy || (mode === 'schools' && schoolCount === 0)}
            className="rounded-md bg-red-600 px-4 py-2 text-sm font-medium text-white hover:bg-red-700 disabled:opacity-40"
          >
            {busy ? 'Siliniyor…' : 'Kalıcı olarak sil'}
          </button>
        </div>
      </div>
    </div>
  );
};

const LeftCell: React.FC<{ person: AdminPerson; starter: number }> = ({ person, starter }) => {
  if (person.exempt) return <span style={{ color: C.muted }}>sınırsız</span>;
  const left = person.base_left + person.bonus;
  const ratio = starter > 0 ? Math.min(1, person.base_left / starter) : 0;
  return (
    <div className="w-28">
      <div className={`whitespace-nowrap font-medium ${left <= 0 ? 'text-red-700' : ''}`}>{left <= 0 ? 'bitti' : fmtDuration(left)}</div>
      <div className="mt-1 h-1.5 rounded" style={{ background: C.grid }}>
        <div className="h-1.5 rounded" style={{ width: `${ratio * 100}%`, background: ratio < 0.25 ? '#d97706' : C.series }} />
      </div>
      {person.bonus > 0 && <div className="mt-0.5 whitespace-nowrap text-xs" style={{ color: C.muted }}>{fmtDuration(person.bonus)} ek süre dahil</div>}
    </div>
  );
};

const PersonDetails: React.FC<{
  person: AdminPerson;
  busy: boolean;
  onGrant: (key: string, bonus: number) => void;
  onDownload: (id: number) => void;
  onDelete: () => void;
}> = ({ person, busy, onGrant, onDownload, onDelete }) => {
  const account = person.quota_rows.find((r) => r.kind === 'user');
  return (
    <div className="grid gap-5 rounded-lg border bg-white p-4 text-sm md:grid-cols-2" style={{ borderColor: C.border }}>
      <div className="space-y-2">
        <h3 className="font-semibold">Okul ve veri</h3>
        {person.schools.length === 0 && <p style={{ color: C.muted }}>Okul açmamış.</p>}
        {person.schools.map((s) => (
          <div key={s.id} className="flex flex-wrap items-center gap-x-3 gap-y-1">
            <span><strong>{s.name}</strong> <span style={{ color: C.muted }}>#{s.id}</span></span>
            <span style={{ color: C.ink2 }}>{schoolSize(s)}</span>
            {!s.empty && <button type="button" className={btn} onClick={() => onDownload(s.id)}>Veriyi indir</button>}
            <span className="w-full text-xs" style={{ color: C.muted }}>
              Son veri: {fmtDateTime(s.data_updated_at)}
              {s.published ? ' · panoda/yayında' : ''}
              {s.members.length > 1 ? ` · üyeler: ${s.members.map((m) => m.email).join(', ')}` : ''}
            </span>
          </div>
        ))}
        <p className="text-xs" style={{ color: C.muted }}>
          Kayıt: {fmtDateTime(person.created_at)}
          {person.platforms.length > 0 ? ` · ${person.platforms.map((p) => PLATFORM_LABELS[p] ?? p).join(', ')}` : ''}
        </p>
        <p className="flex flex-wrap gap-2 pt-1">
          <a className={btn} href={`mailto:${person.email}`}>E-posta yaz</a>
          {!person.exempt && (
            <button type="button" onClick={onDelete} className="rounded-md border border-red-300 bg-white px-2.5 py-1 text-xs font-medium text-red-700 hover:bg-red-50">
              Sil…
            </button>
          )}
        </p>
      </div>

      <div className="space-y-2">
        <h3 className="font-semibold">Çözücü süresi</h3>
        {person.last_attempt && <p style={{ color: C.ink2 }}>Son deneme: {describeAttempt(person.last_attempt)}</p>}
        {person.exempt ? (
          <p style={{ color: C.muted }}>Bu hesap süre sınırından muaf.</p>
        ) : (
          <>
            <div className="flex flex-wrap items-center gap-2">
              {[10, 30].map((n) => (
                <button key={n} type="button" disabled={busy} className={btn} onClick={() => onGrant(`user:${person.id}`, person.bonus + n * 60)}>+{n} dk ver</button>
              ))}
              {person.bonus > 0 && <button type="button" disabled={busy} className={btn} onClick={() => onGrant(`user:${person.id}`, 0)}>Ek süreyi geri al</button>}
              {person.requested_at && <button type="button" disabled={busy} className={btn} onClick={() => onGrant(`user:${person.id}`, person.bonus)}>İsteği kapat</button>}
            </div>
            {person.quota_rows.length > 0 && (
              <table className="w-full text-left text-xs">
                <thead>
                  <tr style={{ color: C.muted }}>
                    <th className="py-1 pr-3 font-medium">Nereden sayılıyor</th>
                    <th className="py-1 pr-3 text-right font-medium">Harcanan</th>
                    <th className="py-1 text-right font-medium">Kalan</th>
                  </tr>
                </thead>
                <tbody className="tabular-nums">
                  {person.quota_rows.map((r) => (
                    <tr key={r.key} className="border-t" style={{ borderColor: C.grid }}>
                      <td className="py-1 pr-3">{r.kind === 'user' ? 'Hesap' : r.kind === 'device' ? 'Bilgisayar / telefon' : `Okul verisi (${r.fingerprint_size} öğretmen)`}</td>
                      <td className="py-1 pr-3 text-right">{fmtDuration(r.seconds_used)}</td>
                      <td className="py-1 text-right">{r.base_left > 0 ? fmtDuration(r.base_left) : 'bitti'}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
            <p className="text-xs" style={{ color: C.muted }}>
              {account || person.quota_rows.length > 0
                ? 'Listedeki kalan süre, son kullandığı hesap, cihaz ve veriden en az kalanıdır. Yeni e-posta açmak süreyi sıfırlamaz.'
                : 'Henüz sunucuda deneme yapmamış.'}
            </p>
          </>
        )}
      </div>
    </div>
  );
};

export const PeopleCard: React.FC<{
  info: PeopleInfo;
  adminKey: string;
  onChanged: () => Promise<void> | void;
}> = ({ info, adminKey, onChanged }) => {
  const [query, setQuery] = useState('');
  const [filter, setFilter] = useState<FilterKey>('all');
  const [sort, setSort] = useState<{ key: SortKey; desc: boolean }>({ key: 'last_seen', desc: true });
  const [open, setOpen] = useState<number | null>(null);
  const [selected, setSelected] = useState<Set<number>>(() => new Set());
  const [deleting, setDeleting] = useState<DeleteRequest | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ kind: 'ok' | 'error'; text: string } | null>(null);
  const { people } = info;

  const matches = useCallback((p: AdminPerson, key: FilterKey) =>
    key === 'all' ? true
      : key === 'requests' ? Boolean(p.requested_at)
      : key === 'spent' ? !p.exempt && totalLeft(p) <= 0
      : stageOf(p) === key, []);

  const filters: Array<{ key: FilterKey; label: string }> = [
    { key: 'all', label: 'Hepsi' },
    { key: 'requests', label: 'Ek süre isteyen' },
    { key: 'stuck', label: 'Takılan' },
    { key: 'spent', label: 'Süresi biten' },
    { key: 'done', label: 'Programı oluşan' },
    { key: 'typing', label: 'Veri giren' },
    { key: 'starter', label: 'Veri girmemiş' },
    { key: 'noschool', label: 'Okulsuz' },
  ];

  const visible = useMemo(() => {
    const needle = query.trim().toLocaleLowerCase('tr-TR');
    const rows = people.filter((p) => matches(p, filter) && (!needle
      || [p.email, p.name ?? '', ...p.schools.flatMap((s) => [s.name, `#${s.id}`])].join(' ').toLocaleLowerCase('tr-TR').includes(needle)));
    const dir = sort.desc ? -1 : 1;
    return rows.sort((a, b) => {
      // Ek süre isteyen hep en üstte: bekleyen tek iş odur.
      if (Boolean(a.requested_at) !== Boolean(b.requested_at)) return a.requested_at ? -1 : 1;
      const x = sortValue(a, sort.key);
      const y = sortValue(b, sort.key);
      const cmp = typeof x === 'string' ? x.localeCompare(String(y), 'tr') : x - Number(y);
      return cmp * dir || b.id - a.id;
    });
  }, [people, query, filter, sort, matches]);

  // Yalnız EKRANDA görünen seçim silinir; süzgeç değişince gizli kalan biri silinmesin.
  const selectedVisible = visible.filter((p) => selected.has(p.id) && !p.exempt);
  const selectable = visible.filter((p) => !p.exempt);
  const allSelected = selectable.length > 0 && selectedVisible.length === selectable.length;

  const grant = async (key: string, bonus: number) => {
    setBusy(true);
    try {
      const res = await fetch(`${getApiBaseUrl()}/api/admin/solve-quota/grant`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Admin-Key': adminKey },
        body: JSON.stringify({ key, bonus }),
      });
      if (!res.ok) throw new Error(String(res.status));
      setMessage({ kind: 'ok', text: bonus > 0 ? `Ek süre artık ${fmtDuration(bonus)}.` : 'Kaydedildi.' });
      await onChanged();
    } catch (err) {
      setMessage({ kind: 'error', text: `Süre değiştirilemedi (${err instanceof Error ? err.message : 'bağlantı hatası'}).` });
    } finally {
      setBusy(false);
    }
  };

  const download = async (schoolId: number) => {
    try {
      const res = await fetch(`${getApiBaseUrl()}/api/admin/schools/${schoolId}/export`, { headers: { 'X-Admin-Key': adminKey } });
      if (!res.ok) throw new Error(String(res.status));
      const url = URL.createObjectURL(new Blob([JSON.stringify(await res.json(), null, 2)], { type: 'application/json' }));
      const a = document.createElement('a');
      a.href = url;
      a.download = `okul-${schoolId}.json`;
      a.click();
      URL.revokeObjectURL(url);
    } catch (err) {
      setMessage({ kind: 'error', text: `Okul verisi indirilemedi (${err instanceof Error ? err.message : 'bağlantı hatası'}).` });
    }
  };

  const head = (key: SortKey, label: string) => (
    <th className="py-2 pr-4 font-medium" aria-sort={sort.key === key ? (sort.desc ? 'descending' : 'ascending') : 'none'}>
      <button
        type="button"
        className="whitespace-nowrap hover:underline"
        style={{ color: sort.key === key ? C.ink : C.ink2 }}
        onClick={() => setSort((cur) => ({ key, desc: cur.key === key ? !cur.desc : key !== 'email' && key !== 'stage' && key !== 'left' }))}
      >
        {label}{sort.key === key ? (sort.desc ? ' ↓' : ' ↑') : ''}
      </button>
    </th>
  );

  return (
    <Card title="Kişiler" subtitle={`${fmt(people.length)} hesap · her kişi tek satır · sıralamak için başlığa, ayrıntı için satıra tıklayın`}>
      <div className="mb-3 flex flex-wrap gap-1.5">
        {filters.map((f) => {
          const count = people.filter((p) => matches(p, f.key)).length;
          const active = filter === f.key;
          return (
            <button
              key={f.key}
              type="button"
              aria-pressed={active}
              title={f.key in STAGES ? STAGES[f.key as Stage].hint : undefined}
              onClick={() => { setFilter(f.key); setSelected(new Set()); }}
              className={`rounded-full border px-3 py-1 text-xs font-medium ${active ? 'border-slate-900 bg-slate-900 text-white' : f.key === 'requests' && count > 0 ? 'border-amber-300 bg-amber-100 text-amber-900' : 'border-slate-300 bg-white text-slate-700 hover:bg-slate-50'}`}
            >
              {f.label} {fmt(count)}
            </button>
          );
        })}
      </div>
      <div className="mb-3 flex flex-wrap items-center gap-3">
        <input
          type="search"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder="E-posta, ad, okul adı veya #numara ara"
          className="min-w-[14rem] flex-1 rounded-md border border-slate-300 px-3 py-1.5 text-sm focus:outline-none focus:ring-2 focus:ring-sky-500"
        />
        {selectedVisible.length > 0 && (
          <button
            type="button"
            onClick={() => setDeleting({ people: selectedVisible, orphans: [] })}
            className="rounded-md bg-red-600 px-3 py-1.5 text-sm font-medium text-white hover:bg-red-700"
          >
            Seçilen {selectedVisible.length} kişiyi sil…
          </button>
        )}
      </div>
      {message && (
        <p role="status" className={`mb-3 rounded-md px-3 py-2 text-sm ${message.kind === 'ok' ? 'bg-emerald-50 text-emerald-800' : 'bg-red-50 text-red-700'}`}>{message.text}</p>
      )}

      <div className="overflow-x-auto">
        <table className="w-full min-w-[900px] text-left text-sm">
          <thead>
            <tr>
              <th className="py-2 pr-2">
                <input
                  type="checkbox"
                  aria-label="Listelenen herkesi seç"
                  checked={allSelected}
                  onChange={() => setSelected(allSelected ? new Set() : new Set(selectable.map((p) => p.id)))}
                />
              </th>
              {head('email', 'Kişi ve okul')}
              {head('stage', 'Durum')}
              {head('size', 'Verisi')}
              {head('solves', 'Deneme')}
              {head('left', 'Kalan süre')}
              {head('last_seen', 'Son görülme')}
              {head('created_at', 'Kayıt')}
            </tr>
          </thead>
          <tbody>
            {visible.length === 0 && <tr><td colSpan={8} className="py-4" style={{ color: C.muted }}>Bu süzgece uyan kimse yok.</td></tr>}
            {visible.map((p) => {
              const stage = STAGES[stageOf(p)];
              const isOpen = open === p.id;
              return (
                <React.Fragment key={p.id}>
                  <tr
                    className="cursor-pointer border-t align-top hover:bg-slate-50"
                    style={{ borderColor: C.grid, background: p.requested_at ? '#fffbeb' : undefined }}
                    onClick={() => setOpen(isOpen ? null : p.id)}
                  >
                    <td className="py-2 pr-2" onClick={(e) => e.stopPropagation()}>
                      <input
                        type="checkbox"
                        aria-label={`${p.email} seç`}
                        disabled={p.exempt}
                        checked={selected.has(p.id) && !p.exempt}
                        onChange={() => setSelected((prev) => {
                          const next = new Set(prev);
                          if (next.has(p.id)) next.delete(p.id); else next.add(p.id);
                          return next;
                        })}
                      />
                    </td>
                    <td className="py-2 pr-4">
                      <button type="button" aria-expanded={isOpen} className="text-left font-medium" onClick={(e) => { e.stopPropagation(); setOpen(isOpen ? null : p.id); }}>
                        <span aria-hidden="true" style={{ color: C.muted }}>{isOpen ? '▾ ' : '▸ '}</span>{p.schools.map((s) => s.name).join(', ') || p.name || p.email}
                      </button>
                      <div className="pl-4 text-xs" style={{ color: C.ink2 }}>
                        {p.email}{p.name && p.schools.length > 0 ? ` · ${p.name}` : ''}{p.role === 'teacher' ? ' · öğretmen hesabı' : ''}
                      </div>
                    </td>
                    <td className="py-2 pr-4">
                      <span title={stage.hint} className={`whitespace-nowrap rounded px-1.5 py-0.5 text-xs font-medium ${stage.className}`}>{stage.label}</span>
                      {p.requested_at && (
                        <span className="mt-1 block w-max rounded bg-amber-200 px-1.5 py-0.5 text-xs font-medium text-amber-900" title={fmtDateTime(p.requested_at)}>ek süre istiyor</span>
                      )}
                    </td>
                    <td className="py-2 pr-4 whitespace-nowrap" style={{ color: C.ink2 }}>
                      {p.schools.length === 0 ? '—' : p.schools.map((s) => <div key={s.id}>{schoolSize(s)}</div>)}
                    </td>
                    <td className="py-2 pr-4 whitespace-nowrap tabular-nums">
                      {p.solves === 0 ? <span style={{ color: C.muted }}>—</span> : (
                        <>{fmt(p.solves)}<div className="text-xs" style={{ color: C.muted }}>{fmt(p.solved)} oluştu, {fmt(p.failed)} oluşmadı</div></>
                      )}
                    </td>
                    <td className="py-2 pr-4 tabular-nums"><LeftCell person={p} starter={info.starterSeconds} /></td>
                    <td className="py-2 pr-4 whitespace-nowrap tabular-nums" style={{ color: C.ink2 }}>{fmtDateTime(p.last_seen)}</td>
                    <td className="py-2 whitespace-nowrap tabular-nums" style={{ color: C.ink2 }}>{fmtDateTime(p.created_at)}</td>
                  </tr>
                  {isOpen && (
                    <tr>
                      <td />
                      <td colSpan={7} className="pb-4">
                        <PersonDetails
                          person={p}
                          busy={busy}
                          onGrant={(key, bonus) => void grant(key, bonus)}
                          onDownload={(id) => void download(id)}
                          onDelete={() => setDeleting({ people: [p], orphans: [] })}
                        />
                      </td>
                    </tr>
                  )}
                </React.Fragment>
              );
            })}
          </tbody>
        </table>
      </div>

      {info.orphanSchools.length > 0 && (
        <div className="mt-4 rounded-md border p-3 text-sm" style={{ borderColor: C.border }}>
          <p className="font-medium">Üyesi kalmamış {info.orphanSchools.length} okul</p>
          <ul className="mt-1 text-xs" style={{ color: C.ink2 }}>
            {info.orphanSchools.map((s) => <li key={s.id}>#{s.id} {s.name} — {schoolSize(s)}</li>)}
          </ul>
          <button type="button" className={`${btn} mt-2`} onClick={() => setDeleting({ people: [], orphans: info.orphanSchools })}>Hepsini sil…</button>
        </div>
      )}

      {deleting && (
        <DeleteDialog
          request={deleting}
          adminKey={adminKey}
          onClose={() => setDeleting(null)}
          onDone={(result) => {
            setDeleting(null);
            setSelected(new Set());
            setOpen(null);
            setMessage(result);
            void onChanged();
          }}
        />
      )}
    </Card>
  );
};
