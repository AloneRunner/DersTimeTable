import React, { useCallback, useEffect, useRef, useState } from 'react';
import QRCode from 'qrcode';
import {
  boardPath,
  getPairingStatus,
  loadPairedBoard,
  pairingUrl,
  savePairedBoard,
  startPairing,
} from '../services/boardClient';

// Tahtada acilan /pano: daha once baglanmissa dogrudan panoya gider; degilse
// buyuk bir kod ve QR gosterir. Idareci telefondan okutup onaylayinca tahta
// kendiliginden panoya gecer ve bunu hatirlar.

const POLL_MS = 3000;

export const BoardPairView: React.FC<{ forceNew?: boolean }> = ({ forceNew }) => {
  const [code, setCode] = useState<string | null>(null);
  const [qr, setQr] = useState<string>('');
  const [error, setError] = useState<string | null>(null);
  const secretRef = useRef<string>('');
  const timerRef = useRef<number | null>(null);
  // Her yeni kod bir 'nesil'; eski neslin gec gelen cevaplari ve zamanlayicilari yok sayilir.
  const genRef = useRef(0);

  useEffect(() => {
    if (forceNew) return;
    const paired = loadPairedBoard();
    if (paired) window.location.replace(boardPath(paired.token, paired.mode));
  }, [forceNew]);

  const begin = useCallback(async () => {
    if (timerRef.current) window.clearTimeout(timerRef.current);
    const gen = ++genRef.current;
    setError(null);
    try {
      const started = await startPairing();
      if (gen !== genRef.current) return;
      secretRef.current = started.secret;
      setCode(started.code);
      setQr(await QRCode.toDataURL(pairingUrl(started.code), { margin: 1, width: 420, errorCorrectionLevel: 'M' }));
      const poll = async () => {
        if (gen !== genRef.current) return;
        try {
          const status = await getPairingStatus(started.code, started.secret);
          if (gen !== genRef.current) return;
          if (status.status === 'paired') {
            savePairedBoard(status.token, status.mode);
            window.location.replace(boardPath(status.token, status.mode));
            return;
          }
          if (status.status === 'expired') {
            begin();
            return;
          }
        } catch {
          /* gecici ag hatasi: tekrar dene */
        }
        timerRef.current = window.setTimeout(poll, POLL_MS);
      };
      timerRef.current = window.setTimeout(poll, POLL_MS);
    } catch {
      if (gen !== genRef.current) return;
      setError('Sunucuya ulaşılamadı. İnternet bağlantısını kontrol edin; birazdan yeniden denenecek.');
      timerRef.current = window.setTimeout(begin, 15000);
    }
  }, []);

  useEffect(() => {
    if (!forceNew && loadPairedBoard()) return;
    begin();
    return () => {
      genRef.current += 1;
      if (timerRef.current) window.clearTimeout(timerRef.current);
    };
  }, [begin, forceNew]);

  const spaced = code ? `${code.slice(0, 3)} ${code.slice(3)}` : '';

  return (
    <div className="board-bg h-screen w-screen overflow-hidden text-white flex items-center justify-center p-[3vw]" style={{ fontFamily: 'Inter, system-ui, sans-serif' }}>
      <div className="grid grid-cols-[1.2fr_1fr] gap-[4vw] items-center max-w-[90vw]">
        <div>
          <div className="text-[1.3vw] font-bold tracking-[0.2em] text-sky-200">OKUL PANOSU</div>
          <h1 className="mt-[0.8vw] text-[3.2vw] font-extrabold leading-tight">Bu tahtayı okulunuza bağlayın</h1>
          <ol className="mt-[2vw] space-y-[1vw] text-[1.6vw] text-slate-100 list-decimal pl-[2vw]">
            <li>Telefonunuzda <b>DersTimeTable</b> uygulamasını açın (ya da QR'ı kamerayla okutun).</li>
            <li><b>Okul Panosu → Tahtayı bağla</b> deyin ve QR'ı okutun ya da kodu yazın.</li>
            <li>Öğretmenler odası mı koridor mu, seçin. Tahta kendiliğinden açılır.</li>
          </ol>
          <div className="mt-[2.5vw] text-[1.2vw] text-slate-300">Eşleştirme kodu</div>
          <div className="font-extrabold tracking-[0.15em] tabular-nums text-[7vw] leading-none">{spaced || '··· ···'}</div>
          <div className="mt-[1vw] text-[1.1vw] text-slate-300">Kod 10 dakikada bir yenilenir. Tahta bağlandıktan sonra bu adresi açmanız yeterli.</div>
          {error && <div className="mt-[1vw] text-[1.2vw] text-amber-200">{error}</div>}
        </div>
        <div className="flex justify-center">
          {qr ? (
            <img src={qr} alt="Eşleştirme QR kodu" className="w-[28vw] h-[28vw] rounded-[1.5vw] bg-white p-[1vw] shadow-2xl" />
          ) : (
            <div className="w-[28vw] h-[28vw] rounded-[1.5vw] bg-white/10 animate-pulse" />
          )}
        </div>
      </div>
    </div>
  );
};

export default BoardPairView;
