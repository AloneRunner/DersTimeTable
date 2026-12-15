
import React from 'react';
import ReactDOM from 'react-dom/client';
import App from './App';
import { ErrorBoundary } from './components/ErrorBoundary';

const AdminStats = React.lazy(() => import('./components/AdminStats'));

// /admin: yalnız sahibine açık kullanım istatistikleri. Tanıtım metni ve
// arama motoru indekslemesi bu sayfada istenmez.
const isAdminRoute = window.location.pathname.replace(/\/+$/, '') === '/admin';
if (isAdminRoute) {
  document.getElementById('hakkinda')?.remove();
  document.title = 'DersTimeTable — Kullanım İstatistikleri';
  const robots = document.createElement('meta');
  robots.name = 'robots';
  robots.content = 'noindex, nofollow';
  document.head.appendChild(robots);
}

// /pano/<kod>: ogretmenler odasi / koridor tahtasinda giris istemeyen canli pano.
// ?ekran=koridor ile ogrencilere donuk sade gorunum acilir.
const BoardView = React.lazy(() => import('./components/BoardView'));
const BoardPairView = React.lazy(() => import('./components/BoardPairView'));
// /pano (kodsuz): tahtayi QR/kodla baglama ekrani; daha once baglandiysa dogrudan panoya gider.
const isBoardPairRoute = /^\/pano\/?$/i.test(window.location.pathname);
const boardForceNew = new URLSearchParams(window.location.search).get('yeni') === '1';
const boardMatch = /^\/pano\/([a-z0-9]{6,32})\/?$/i.exec(window.location.pathname);
const boardToken = boardMatch ? boardMatch[1].toLowerCase() : null;
const boardMode: 'teachers' | 'corridor' =
  new URLSearchParams(window.location.search).get('ekran') === 'koridor' ? 'corridor' : 'teachers';
if (boardToken || isBoardPairRoute) {
  document.getElementById('hakkinda')?.remove();
  document.title = 'Okul Panosu';
  const robots = document.createElement('meta');
  robots.name = 'robots';
  robots.content = 'noindex, nofollow';
  document.head.appendChild(robots);
}

const rootElement = document.getElementById('root');
if (!rootElement) {
  throw new Error("Could not find root element to mount to");
}

const root = ReactDOM.createRoot(rootElement);
root.render(
  <React.StrictMode>
    <ErrorBoundary>
      {isBoardPairRoute ? (
        <React.Suspense fallback={<div className="board-bg" style={{ height: '100vh' }} />}>
          <BoardPairView forceNew={boardForceNew} />
        </React.Suspense>
      ) : boardToken ? (
        <React.Suspense fallback={<div className="board-bg" style={{ height: '100vh' }} />}>
          <BoardView token={boardToken} mode={boardMode} />
        </React.Suspense>
      ) : isAdminRoute ? (
        <React.Suspense fallback={<p style={{ padding: 24 }}>Yükleniyor…</p>}>
          <AdminStats />
        </React.Suspense>
      ) : (
        <App />
      )}
    </ErrorBoundary>
  </React.StrictMode>
);

// Microsoft Store ve tarayıcı kurulumu için gereken hafif PWA katmanı.
// Servis çalışanı uygulama dosyalarını önbelleğe almaz; yalnızca ağ tamamen
// kesildiğinde açıklayıcı çevrimdışı sayfasını gösterir.
if ('serviceWorker' in navigator) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('/sw.js').catch((error) => {
      console.warn('PWA servis çalışanı kaydedilemedi:', error);
    });
  });
}
