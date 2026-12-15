-- Okul panosu eslestirme: tahta /pano adresinde kisa bir kod ve QR gosterir,
-- idareci telefondan kodu onaylayinca tahta panonun gizli kodunu alir.
-- secret: kodu yalniz ekranda goren biri panonun gizli kodunu cekemesin diye
-- yalniz o tahtanin bildigi deger. Satirlar 10 dakikada gecersiz olur.
BEGIN;

CREATE TABLE IF NOT EXISTS board_pairings (
  code TEXT PRIMARY KEY,
  secret TEXT NOT NULL,
  school_id INTEGER REFERENCES schools(id) ON DELETE CASCADE,
  mode TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at TIMESTAMPTZ NOT NULL
);

CREATE INDEX IF NOT EXISTS board_pairings_expires_idx ON board_pairings (expires_at);

COMMIT;
