-- Okul panosu: ogretmenler odasi / koridor ekraninda giris yapmadan acilan canli pano.
-- token: pano baglantisindaki gizli kod (idare.ozarik.org/pano/<token>); yenilenince eski baglanti olur.
-- config: zil saatleri, duyurular ve okul adi (istemci bicimi, sunucu yalniz boyutunu sinirlar).
-- Programin kendisi published_schedules tablosunda durur; pano ikisini birlestirip sunar.
BEGIN;

CREATE TABLE IF NOT EXISTS school_boards (
  school_id INTEGER PRIMARY KEY REFERENCES schools(id) ON DELETE CASCADE,
  token TEXT NOT NULL UNIQUE,
  config JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

COMMIT;
