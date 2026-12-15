import React, { useEffect, useRef, useState } from 'react';
import QrScanner from 'qr-scanner';
// eslint-disable-next-line @typescript-eslint/ban-ts-comment
// @ts-ignore Vite worker adresi
import qrScannerWorkerUrl from 'qr-scanner/qr-scanner-worker.min.js?url';

(QrScanner as any).WORKER_PATH = qrScannerWorkerUrl as string;

/** Tahtadaki QR'dan eslestirme kodunu cikarir: ".../?pano=K7M2Q9" ya da yalniz "K7M2Q9". */
export const pairCodeFromQr = (text: string): string | null => {
  const raw = (text || '').trim();
  try {
    const url = new URL(raw);
    const code = url.searchParams.get('pano');
    if (code) return code.toUpperCase().replace(/[^A-Z0-9]/g, '');
  } catch {
    /* adres degil */
  }
  const plain = raw.toUpperCase().replace(/[^A-Z0-9]/g, '');
  return plain.length === 6 ? plain : null;
};

/** Telefon kamerasiyla tahtadaki eslestirme QR'ini okur. Android uygulamasinda da calisir. */
export const BoardQrScanner: React.FC<{ onCode: (code: string) => void; onClose: () => void }> = ({ onCode, onClose }) => {
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const [error, setError] = useState<string | null>(null);
  const doneRef = useRef(false);

  useEffect(() => {
    const video = videoRef.current;
    if (!video) return;
    const scanner = new QrScanner(
      video,
      (result: any) => {
        if (doneRef.current) return;
        const code = pairCodeFromQr(typeof result === 'string' ? result : result?.data);
        if (code) {
          doneRef.current = true;
          scanner.stop();
          onCode(code);
        }
      },
      { preferredCamera: 'environment', highlightScanRegion: true, returnDetailedScanResult: true } as any,
    );
    scanner.start().catch(() => {
      setError('Kamera açılamadı. Kamera iznini verin ya da tahtadaki kodu elle yazın.');
    });
    return () => {
      scanner.stop();
      scanner.destroy();
    };
  }, [onCode]);

  return (
    <div className="rounded-lg border border-slate-300 bg-black/90 p-2">
      <video ref={videoRef} className="w-full max-h-72 rounded object-cover" muted playsInline />
      {error && <p className="mt-2 text-sm text-red-300">{error}</p>}
      <div className="mt-2 flex items-center justify-between text-xs text-slate-200">
        <span>Tahtadaki QR kodu kameraya gösterin.</span>
        <button type="button" onClick={onClose} className="rounded border border-slate-400 px-2 py-1 hover:bg-white/10">
          Kapat
        </button>
      </div>
    </div>
  );
};

export default BoardQrScanner;
