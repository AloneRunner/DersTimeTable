import React, { useCallback, useEffect, useState } from 'react';
import { Modal } from './Modal';
import type { Schedule, SubstitutionAssignment, TimetableData } from '../types';
import { boardUrl, claimPairing, getBoard, publishBoard, rotateBoardToken, type BoardMode } from '../services/boardClient';
import { BoardQrScanner } from './BoardQrScanner';
import {
  createDefaultBoardConfig,
  DEFAULT_BELL_PARAMS,
  formatTime,
  generateBells,
  parseTime,
  validateBells,
  type AnnouncementTarget,
  type BellGeneratorParams,
  type BellSlot,
  type BoardAnnouncement,
  type BoardConfig,
} from '../utils/board';

interface Props {
  isOpen: boolean;
  onClose: () => void;
  sessionToken: string | null;
  schoolId: number | null;
  schoolName: string;
  schedule: Schedule | null;
  data: TimetableData;
  substitutionAssignments: SubstitutionAssignment[];
  maxDailyHours: number;
  /** Telefonla tahtadaki QR okutulunca gelen eslestirme kodu. */
  initialPairCode?: string | null;
}

const TARGET_LABELS: Record<AnnouncementTarget, string> = {
  all: 'İki panoda da',
  teachers: 'Yalnız öğretmenler odası',
  corridor: 'Yalnız koridor',
};

const inputCls = 'rounded-md border border-slate-300 px-2 py-1 text-sm focus:border-sky-500 focus:outline-none focus:ring-1 focus:ring-sky-500';

const normalizeConfig = (raw: Partial<BoardConfig> | null | undefined, hours: number): BoardConfig => {
  const base = createDefaultBoardConfig();
  if (!raw || !Array.isArray(raw.bells) || raw.bells.length === 0) {
    base.bells = generateBells({ ...DEFAULT_BELL_PARAMS, count: hours });
    return base;
  }
  return {
    version: 1,
    schoolName: raw.schoolName,
    bells: raw.bells,
    fridayBells: Array.isArray(raw.fridayBells) && raw.fridayBells.length > 0 ? raw.fridayBells : null,
    announcements: Array.isArray(raw.announcements) ? raw.announcements : [],
    showApps: raw.showApps !== false,
  };
};

const formatPublished = (iso: string | null) =>
  iso
    ? new Date(iso).toLocaleString('tr-TR', { day: 'numeric', month: 'long', hour: '2-digit', minute: '2-digit' })
    : null;

const BellEditor: React.FC<{
  bells: BellSlot[];
  onChange: (bells: BellSlot[]) => void;
  defaultCount: number;
}> = ({ bells, onChange, defaultCount }) => {
  const [params, setParams] = useState<BellGeneratorParams>({ ...DEFAULT_BELL_PARAMS, count: defaultCount });
  const setParam = (key: keyof BellGeneratorParams, value: string) =>
    setParams(prev => ({ ...prev, [key]: key === 'firstStart' ? value : Math.max(0, Number(value) || 0) }));
  const update = (i: number, key: keyof BellSlot, value: string) =>
    onChange(bells.map((slot, idx) => (idx === i ? { ...slot, [key]: value } : slot)));
  const errors = validateBells(bells);

  return (
    <div className="space-y-3">
      <div className="rounded-lg border border-slate-200 bg-slate-50 p-3">
        <div className="text-xs font-semibold text-slate-600 mb-2">Hızlı doldur</div>
        <div className="flex flex-wrap items-end gap-3 text-xs text-slate-600">
          <label className="flex flex-col gap-1">İlk ders
            <input type="time" value={params.firstStart} onChange={e => setParam('firstStart', e.target.value)} className={inputCls} />
          </label>
          <label className="flex flex-col gap-1">Ders (dk)
            <input type="number" min={20} max={90} value={params.lessonMinutes} onChange={e => setParam('lessonMinutes', e.target.value)} className={`${inputCls} w-16`} />
          </label>
          <label className="flex flex-col gap-1">Teneffüs (dk)
            <input type="number" min={0} max={60} value={params.breakMinutes} onChange={e => setParam('breakMinutes', e.target.value)} className={`${inputCls} w-16`} />
          </label>
          <label className="flex flex-col gap-1">Öğle arası
            <select value={params.lunchAfter} onChange={e => setParam('lunchAfter', e.target.value)} className={inputCls}>
              <option value={0}>Yok</option>
              {Array.from({ length: Math.max(1, params.count - 1) }, (_, i) => (
                <option key={i + 1} value={i + 1}>{i + 1}. dersten sonra</option>
              ))}
            </select>
          </label>
          {params.lunchAfter > 0 && (
            <label className="flex flex-col gap-1">Öğle (dk)
              <input type="number" min={10} max={120} value={params.lunchMinutes} onChange={e => setParam('lunchMinutes', e.target.value)} className={`${inputCls} w-16`} />
            </label>
          )}
          <label className="flex flex-col gap-1">Ders sayısı
            <input type="number" min={1} max={16} value={params.count} onChange={e => setParam('count', e.target.value)} className={`${inputCls} w-16`} />
          </label>
          <button
            type="button"
            onClick={() => onChange(generateBells({ ...params, count: Math.min(16, Math.max(1, params.count)) }))}
            className="rounded-md bg-slate-700 px-3 py-1.5 text-sm font-medium text-white hover:bg-slate-800"
          >
            Saatleri oluştur
          </button>
        </div>
      </div>

      <div className="grid grid-cols-1 sm:grid-cols-2 sm:grid-flow-col gap-x-6 gap-y-1" style={{ gridTemplateRows: `repeat(${Math.ceil(bells.length / 2)}, auto)` }}>
        {bells.map((slot, i) => (
          <div key={i} className="flex items-center gap-2 text-sm">
            <span className="w-14 font-medium text-slate-600">{i + 1}. ders</span>
            <input type="time" value={slot.start} onChange={e => update(i, 'start', e.target.value)} className={inputCls} />
            <span className="text-slate-400">–</span>
            <input type="time" value={slot.end} onChange={e => update(i, 'end', e.target.value)} className={inputCls} />
          </div>
        ))}
      </div>
      <div className="flex gap-2 text-xs">
        <button
          type="button"
          disabled={bells.length >= 16}
          onClick={() => {
            // Son dersten bir teneffüs sonra başlayan yeni ders.
            const last = bells[bells.length - 1];
            const firstStart = last ? formatTime((parseTime(last.end) ?? 510) + params.breakMinutes) : params.firstStart;
            onChange([...bells, generateBells({ ...params, firstStart, count: 1, lunchAfter: 0 })[0]]);
          }}
          className="rounded border border-slate-300 px-2 py-1 text-slate-600 hover:bg-slate-50 disabled:opacity-40"
        >
          + Ders ekle
        </button>
        <button
          type="button"
          disabled={bells.length <= 1}
          onClick={() => onChange(bells.slice(0, -1))}
          className="rounded border border-slate-300 px-2 py-1 text-slate-600 hover:bg-slate-50 disabled:opacity-40"
        >
          − Son dersi sil
        </button>
      </div>
      {errors.length > 0 && (
        <ul className="text-xs text-red-600 list-disc pl-5">
          {errors.map(err => <li key={err}>{err}</li>)}
        </ul>
      )}
    </div>
  );
};

export const BoardSetupModal: React.FC<Props> = ({
  isOpen, onClose, sessionToken, schoolId, schoolName, schedule, data, substitutionAssignments, maxDailyHours, initialPairCode,
}) => {
  const [loadState, setLoadState] = useState<'idle' | 'loading' | 'ready' | 'error'>('idle');
  const [loadError, setLoadError] = useState<string | null>(null);
  const [token, setToken] = useState<string | null>(null);
  const [publishedAt, setPublishedAt] = useState<string | null>(null);
  const [config, setConfig] = useState<BoardConfig>(createDefaultBoardConfig());
  const [bellTab, setBellTab] = useState<'week' | 'friday'>('week');
  const [saving, setSaving] = useState(false);
  const [notice, setNotice] = useState<{ kind: 'ok' | 'error'; text: string } | null>(null);
  const [copied, setCopied] = useState<string | null>(null);
  const [pairCode, setPairCode] = useState('');
  const [pairMode, setPairMode] = useState<BoardMode>('teachers');
  const [pairing, setPairing] = useState(false);
  const [pairNotice, setPairNotice] = useState<{ kind: 'ok' | 'error'; text: string } | null>(null);
  const [scanning, setScanning] = useState(false);

  useEffect(() => {
    if (isOpen && initialPairCode) {
      setPairCode(initialPairCode.toUpperCase());
      setPairNotice({ kind: 'ok', text: 'Tahtanın kodu geldi. Ne göstereceğini seçip “Tahtayı bağla”ya basın.' });
    }
  }, [isOpen, initialPairCode]);

  const onScanned = useCallback((code: string) => {
    setScanning(false);
    setPairCode(code);
    setPairNotice({ kind: 'ok', text: 'QR okundu. Ne göstereceğini seçip “Tahtayı bağla”ya basın.' });
  }, []);

  useEffect(() => {
    if (!isOpen || !sessionToken || !schoolId) return;
    let cancelled = false;
    setLoadState('loading');
    setNotice(null);
    getBoard(sessionToken, schoolId)
      .then(info => {
        if (cancelled) return;
        setToken(info.token);
        setPublishedAt(info.publishedAt);
        setConfig(normalizeConfig(info.config, maxDailyHours));
        setBellTab('week');
        setLoadState('ready');
      })
      .catch(err => {
        if (cancelled) return;
        setLoadError(err instanceof Error ? err.message : 'Pano bilgisi alınamadı.');
        setLoadState('error');
      });
    return () => { cancelled = true; };
  }, [isOpen, sessionToken, schoolId, maxDailyHours]);

  if (!isOpen) return null;

  if (!sessionToken || !schoolId) {
    return (
      <Modal isOpen onClose={onClose} title="Okul Panosu">
        <p className="text-sm text-slate-600">Okul panosu için giriş yapıp bir okul seçmelisiniz.</p>
      </Modal>
    );
  }

  const bellErrors = [...validateBells(config.bells), ...(config.fridayBells ? validateBells(config.fridayBells) : [])];
  const roomUrl = token ? boardUrl(token) : '';
  const corridorUrl = token ? `${boardUrl(token)}?ekran=koridor` : '';

  const copy = async (text: string, key: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(key);
      window.setTimeout(() => setCopied(null), 2000);
    } catch {
      window.prompt('Bağlantıyı kopyalayın:', text);
    }
  };

  const handlePublish = async () => {
    if (bellErrors.length > 0) {
      setNotice({ kind: 'error', text: 'Zil saatlerindeki hataları düzeltin.' });
      return;
    }
    setSaving(true);
    setNotice(null);
    try {
      const cleaned: BoardConfig = {
        ...config,
        schoolName,
        announcements: config.announcements
          .map(a => ({ ...a, text: a.text.trim().slice(0, 300) }))
          .filter(a => a.text),
      };
      const info = await publishBoard(
        sessionToken,
        schoolId,
        cleaned,
        schedule ? { schedule, data, substitutionAssignments } : null,
      );
      setToken(info.token);
      setPublishedAt(info.publishedAt);
      setConfig(normalizeConfig(info.config, maxDailyHours));
      setNotice({
        kind: 'ok',
        text: schedule
          ? 'Pano güncellendi. Açık tahtalar en geç 5 dakika içinde yeni bilgiyi gösterir.'
          : 'Zil saatleri ve duyurular kaydedildi. Program olmadığı için ders bilgisi gönderilmedi.',
      });
    } catch (err) {
      setNotice({ kind: 'error', text: err instanceof Error ? err.message : 'Pano güncellenemedi.' });
    } finally {
      setSaving(false);
    }
  };

  const handlePair = async () => {
    const code = pairCode.toUpperCase().replace(/[^A-Z0-9]/g, '');
    if (code.length !== 6) {
      setPairNotice({ kind: 'error', text: 'Tahtadaki 6 haneli kodu yazın.' });
      return;
    }
    setPairing(true);
    setPairNotice(null);
    try {
      await claimPairing(sessionToken, schoolId, code, pairMode);
      setPairCode('');
      setPairNotice({
        kind: 'ok',
        text: publishedAt
          ? 'Tahta bağlandı, birkaç saniye içinde pano açılır.'
          : 'Tahta bağlandı. Panoda ders bilgisi görünmesi için aşağıdan programı panoya gönderin.',
      });
    } catch (err) {
      setPairNotice({ kind: 'error', text: err instanceof Error ? err.message : 'Tahta bağlanamadı.' });
    } finally {
      setPairing(false);
    }
  };

  const handleRotate = async () => {
    if (!window.confirm('Yeni bağlantı oluşturulursa eski bağlantıyla açık olan tahtalar çalışmayı bırakır. Devam edilsin mi?')) return;
    try {
      const next = await rotateBoardToken(sessionToken, schoolId);
      setToken(next);
      setNotice({ kind: 'ok', text: 'Yeni bağlantı oluşturuldu. Tahtalarda yeni bağlantıyı açın.' });
    } catch (err) {
      setNotice({ kind: 'error', text: err instanceof Error ? err.message : 'Yeni bağlantı oluşturulamadı.' });
    }
  };

  const updateAnnouncement = (id: string, patch: Partial<BoardAnnouncement>) =>
    setConfig(prev => ({ ...prev, announcements: prev.announcements.map(a => (a.id === id ? { ...a, ...patch } : a)) }));

  const editingFriday = bellTab === 'friday' && config.fridayBells;

  return (
    <Modal isOpen onClose={onClose} title="Okul Panosu">
      {loadState === 'loading' && <p className="text-sm text-slate-500">Yükleniyor…</p>}
      {loadState === 'error' && <p className="text-sm text-red-600">{loadError}</p>}
      {loadState === 'ready' && (
        <div className="space-y-6 text-slate-700">
          <p className="text-sm text-slate-600">
            Öğretmenler odasındaki akıllı tahtada ya da koridor ekranında açık duran canlı pano: şu an hangi ders,
            zile kaç dakika kaldı, hangi sınıfta kim var, nöbetçiler ve duyurular. Tahtada giriş yapmak gerekmez.
          </p>

          <section>
            <h4 className="font-semibold text-slate-800 mb-1">1. Tahtayı bağla</h4>
            <p className="text-xs text-slate-500 mb-2">
              Tahtanın tarayıcısında <b>idare.ozarik.org/pano</b> adresini açın. Ekranda çıkan QR'ı telefonla okutun ya da 6 haneli kodu buraya yazın.
              Tahta bunu hatırlar; bir dahaki sefere aynı adresi açmak yeterli.
            </p>
            <div className="flex flex-wrap items-center gap-2">
              <input
                value={pairCode}
                onChange={e => setPairCode(e.target.value.toUpperCase())}
                placeholder="6 haneli kod"
                maxLength={7}
                className={`${inputCls} w-36 font-mono tracking-widest uppercase placeholder:normal-case placeholder:tracking-normal placeholder:font-sans`}
              />
              <select value={pairMode} onChange={e => setPairMode(e.target.value as BoardMode)} className={inputCls}>
                <option value="teachers">Öğretmenler odası</option>
                <option value="corridor">Koridor</option>
              </select>
              <button
                type="button"
                onClick={handlePair}
                disabled={pairing}
                className="rounded-md bg-indigo-600 px-3 py-1.5 text-sm font-semibold text-white hover:bg-indigo-700 disabled:opacity-60"
              >
                {pairing ? 'Bağlanıyor…' : 'Tahtayı bağla'}
              </button>
              <button
                type="button"
                onClick={() => setScanning(v => !v)}
                className="rounded-md border border-indigo-300 px-3 py-1.5 text-sm font-medium text-indigo-700 hover:bg-indigo-50"
              >
                {scanning ? 'Kamerayı kapat' : 'QR okut'}
              </button>
            </div>
            {scanning && (
              <div className="mt-2">
                <BoardQrScanner onCode={onScanned} onClose={() => setScanning(false)} />
              </div>
            )}
            {pairNotice && (
              <p className={`mt-2 text-sm ${pairNotice.kind === 'ok' ? 'text-emerald-700' : 'text-red-600'}`}>{pairNotice.text}</p>
            )}
            <details className="mt-3">
              <summary className="cursor-pointer text-xs text-slate-500 hover:text-slate-700">Bağlantıyı elle açmak isterseniz</summary>
              <div className="mt-2">
            <div className="space-y-2">
              {[
                { key: 'room', label: 'Öğretmenler odası', hint: 'Kim derste, kim odada; sınıf sınıf öğretmenler', url: roomUrl },
                { key: 'corridor', label: 'Koridor', hint: 'Öğrencilere dönük: saat, zil, nöbetçiler, duyurular', url: corridorUrl },
              ].map(link => (
                <div key={link.key} className="rounded-lg border border-slate-200 p-2">
                  <div className="flex items-center justify-between gap-2">
                    <div className="min-w-0">
                      <div className="text-sm font-medium">{link.label}</div>
                      <div className="text-xs text-slate-500">{link.hint}</div>
                    </div>
                    <div className="flex shrink-0 gap-1">
                      <button type="button" onClick={() => copy(link.url, link.key)} className="rounded border border-slate-300 px-2 py-1 text-xs hover:bg-slate-50">
                        {copied === link.key ? 'Kopyalandı' : 'Kopyala'}
                      </button>
                      <a href={link.url} target="_blank" rel="noreferrer" className="rounded border border-sky-300 px-2 py-1 text-xs text-sky-700 hover:bg-sky-50">
                        Aç
                      </a>
                    </div>
                  </div>
                  <div className="mt-1 break-all font-mono text-xs text-slate-600">{link.url}</div>
                </div>
              ))}
              <button type="button" onClick={handleRotate} className="text-xs text-slate-500 underline hover:text-slate-700">
                Bağlantıyı yenile (eski bağlantı çalışmaz olur)
              </button>
            </div>
              </div>
            </details>
          </section>

          <section>
            <div className="flex flex-wrap items-center justify-between gap-2 mb-2">
              <h4 className="font-semibold text-slate-800">2. Zil saatleri</h4>
              <label className="flex items-center gap-2 text-xs text-slate-600">
                <input
                  type="checkbox"
                  checked={Boolean(config.fridayBells)}
                  onChange={e => {
                    const on = e.target.checked;
                    setConfig(prev => ({ ...prev, fridayBells: on ? prev.bells.map(b => ({ ...b })) : null }));
                    setBellTab(on ? 'friday' : 'week');
                  }}
                />
                Cuma günü saatler farklı
              </label>
            </div>
            {config.fridayBells && (
              <div className="mb-3 inline-flex rounded-md border border-slate-300 text-xs overflow-hidden">
                {(['week', 'friday'] as const).map(tab => (
                  <button
                    key={tab}
                    type="button"
                    onClick={() => setBellTab(tab)}
                    className={`px-3 py-1 ${bellTab === tab ? 'bg-sky-600 text-white' : 'bg-white text-slate-600 hover:bg-slate-50'}`}
                  >
                    {tab === 'week' ? 'Pazartesi–Perşembe' : 'Cuma'}
                  </button>
                ))}
              </div>
            )}
            <BellEditor
              key={editingFriday ? 'friday' : 'week'}
              bells={editingFriday ? config.fridayBells! : config.bells}
              defaultCount={maxDailyHours}
              onChange={bells => setConfig(prev => (editingFriday ? { ...prev, fridayBells: bells } : { ...prev, bells }))}
            />
          </section>

          <section>
            <h4 className="font-semibold text-slate-800 mb-2">3. Duyurular</h4>
            {config.announcements.length === 0 && (
              <p className="text-xs text-slate-500 mb-2">Henüz duyuru yok. Örnek: “15 Aralık Salı 2. saat tüm sınıflarda Yerli Malı Haftası etkinliği yapılacak.”</p>
            )}
            <div className="space-y-2">
              {config.announcements.map(a => (
                <div key={a.id} className="rounded-lg border border-slate-200 p-2 space-y-2">
                  <textarea
                    value={a.text}
                    maxLength={300}
                    rows={2}
                    onChange={e => updateAnnouncement(a.id, { text: e.target.value })}
                    placeholder="Duyuru metni"
                    className={`${inputCls} w-full`}
                  />
                  <div className="flex flex-wrap items-center gap-2 text-xs text-slate-600">
                    <select value={a.target} onChange={e => updateAnnouncement(a.id, { target: e.target.value as AnnouncementTarget })} className={inputCls}>
                      {(Object.keys(TARGET_LABELS) as AnnouncementTarget[]).map(t => <option key={t} value={t}>{TARGET_LABELS[t]}</option>)}
                    </select>
                    <label className="flex items-center gap-1">
                      Son gün
                      <input type="date" value={a.until || ''} onChange={e => updateAnnouncement(a.id, { until: e.target.value || undefined })} className={inputCls} />
                    </label>
                    <button
                      type="button"
                      onClick={() => setConfig(prev => ({ ...prev, announcements: prev.announcements.filter(x => x.id !== a.id) }))}
                      className="ml-auto text-red-600 hover:underline"
                    >
                      Sil
                    </button>
                  </div>
                </div>
              ))}
            </div>
            <button
              type="button"
              disabled={config.announcements.length >= 20}
              onClick={() => setConfig(prev => ({
                ...prev,
                announcements: [...prev.announcements, { id: `a${Date.now().toString(36)}`, text: '', target: 'all' }],
              }))}
              className="mt-2 rounded border border-slate-300 px-2 py-1 text-xs text-slate-600 hover:bg-slate-50 disabled:opacity-40"
            >
              + Duyuru ekle
            </button>
          </section>

          <label className="flex items-start gap-2 text-xs text-slate-600">
            <input
              type="checkbox"
              className="mt-0.5"
              checked={config.showApps !== false}
              onChange={e => setConfig(prev => ({ ...prev, showApps: e.target.checked }))}
            />
            <span>Panonun alt satırında geliştiricinin diğer ücretsiz eğitim uygulamaları da (Zeka Ustası, Fen İstasyonu, İlk Sözüm) sırayla görünsün.</span>
          </label>

          <section className="border-t pt-4">
            {!schedule && (
              <p className="mb-2 text-xs text-amber-700">
                Ekranda program yok. Panoda ders bilgisi görünmesi için önce programı oluşturun ya da kayıtlı bir programı açın.
              </p>
            )}
            <div className="flex flex-wrap items-center gap-3">
              <button
                type="button"
                onClick={handlePublish}
                disabled={saving}
                className="rounded-lg bg-sky-600 px-4 py-2 text-sm font-semibold text-white hover:bg-sky-700 disabled:opacity-60"
              >
                {saving ? 'Gönderiliyor…' : schedule ? 'Kaydet ve programı panoya gönder' : 'Kaydet'}
              </button>
              <span className="text-xs text-slate-500">
                {publishedAt ? `Panodaki program: ${formatPublished(publishedAt)}` : 'Panoya henüz program gönderilmedi.'}
              </span>
            </div>
            <p className="mt-2 text-xs text-slate-500">
              Programda, nöbetlerde ya da ders yeri görevlendirmelerinde değişiklik yaptığınızda bu düğmeye yeniden basın.
            </p>
            {notice && (
              <p className={`mt-2 text-sm ${notice.kind === 'ok' ? 'text-emerald-700' : 'text-red-600'}`}>{notice.text}</p>
            )}
          </section>
        </div>
      )}
    </Modal>
  );
};

export default BoardSetupModal;
