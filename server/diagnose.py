"""Cozum bulunamayinca SEBEBINI bulan katman.

Neden var: kullanici "Bu kurallarla program olusturmak mumkun degil" mesajini
aliyor ama ekranda duzeltecek kirmizi uyari YOK. Program Oncesi Kontrol yalnizca
tek tek toplamlara bakiyor (sinifin saati, ogretmenin toplam yuku); kurallarin
BIRBIRIYLE cakismasini goremiyor. Olculdu (16 Eylul 2026): 30 gunde 164 denemenin
104'u basarisiz ve kullanicilar ayni veriyle tekrar tekrar deniyor.

Yontem: modeli degistirmeden GIRDIYI gevsetip yeniden cozuyoruz. Hangi gevsetme
programi mumkun kiliyorsa engel odur.

SIRALAMA ONEMLI, iki kez yanlis yapildi:
1) Ilk surumde once musaitlik deneniyordu; musaitligi tamamen acmak neredeyse
   her seyi cozdugu icin blok ya da sabit ders yuzunden cikmayan programlar da
   "ogretmen musaitligi" diye raporlaniyordu.
2) Ikinci surumde sabitlenen ogretmenler basa alindi. Gercek bir okulda
   (20 Eylul 2026) engel "art arda en fazla 3 ders" varsayilaniydi, 4 yapmak
   yetiyordu; ama butun sabitlemeleri kaldirmak da programi cozdugu icin
   kullaniciya "sabitlediginiz ogretmen dersleri karsilamiyor" dendi. Yanlis ve
   uygulanmasi cok daha zor bir tavsiye.
Kural: kullanicinin EN KOLAY duzeltebilecegi gevsetme once denenir. Tek bir
sayiyi/secenegi degistirmek (art arda sinir, ayni gun bolunme, gunluk sinir,
bosluk siniri) basta; verinin buyuk kismini degistirmeyi gerektirenler (butun
sabitlemeler, butun musaitlikler) sonda.

Tanimli olmayan kural HIC denenmez: hem sure kazandirir hem olmayan bir kurali
suclamayi onler.

Maliyet: her deneme kisa sureli (varsayilan 8 sn) ve toplam sure butcesi var.
Butce asilirsa elde ne varsa onunla donuyoruz.
"""

from copy import deepcopy
from typing import Any, Dict, List, Optional, Tuple
import time

from solver_cpsat import solve_cp_sat


def _is_solved(result: Dict[str, Any]) -> bool:
    return bool(result.get('schedule'))


# ── Girdi gevsetmeleri ───────────────────────────────────────────────────────

def _acik_musaitlik(data: Dict[str, Any], teacher_ids: Optional[List[str]] = None) -> Dict[str, Any]:
    kopya = deepcopy(data)
    hedef = set(teacher_ids) if teacher_ids else None
    for t in kopya.get('teachers', []) or []:
        if hedef is not None and t.get('id') not in hedef:
            continue
        gunler = t.get('availability') or []
        t['availability'] = [[True for _ in (gun or [])] for gun in gunler]
    return kopya


def _bloksuz(data: Dict[str, Any]) -> Dict[str, Any]:
    kopya = deepcopy(data)
    for s in kopya.get('subjects', []) or []:
        s['blockHours'] = 0
        s['tripleBlockHours'] = 0
    return kopya


def _ardisik_sinirsiz(data: Dict[str, Any]) -> Dict[str, Any]:
    kopya = deepcopy(data)
    for s in kopya.get('subjects', []) or []:
        s['maxConsec'] = None
    return kopya


def _haftalik_sinirsiz(data: Dict[str, Any]) -> Dict[str, Any]:
    kopya = deepcopy(data)
    for t in kopya.get('teachers', []) or []:
        t['maxWeeklyHours'] = None
    return kopya


def _ayni_gun_serbest(data: Dict[str, Any]) -> Dict[str, Any]:
    kopya = deepcopy(data)
    for s in kopya.get('subjects', []) or []:
        s['notSameDayWith'] = []
    return kopya


def _sabit_dersler_kaldir(data: Dict[str, Any]) -> Dict[str, Any]:
    kopya = deepcopy(data)
    kopya['fixedAssignments'] = []
    return kopya


def _sabit_ogretmen_kaldir(data: Dict[str, Any]) -> Dict[str, Any]:
    kopya = deepcopy(data)
    for s in kopya.get('subjects', []) or []:
        s['pinnedTeacherByClassroom'] = {}
    return kopya


# ── Kural var mi? (yoksa denenmez) ───────────────────────────────────────────

def _sabit_ders_sayisi(data: Dict[str, Any]) -> int:
    return len(data.get('fixedAssignments', []) or [])


def _sabit_ogretmen_sayisi(data: Dict[str, Any]) -> int:
    return sum(len(s.get('pinnedTeacherByClassroom') or {}) for s in (data.get('subjects', []) or []))


def _blok_var(data: Dict[str, Any]) -> bool:
    for s in data.get('subjects', []) or []:
        if int(s.get('blockHours') or 0) > 0 or int(s.get('tripleBlockHours') or 0) > 0:
            return True
    return False


def _ayni_gun_kurali_var(data: Dict[str, Any]) -> bool:
    return any((s.get('notSameDayWith') or []) for s in (data.get('subjects', []) or []))


def _ardisik_sinir_var(data: Dict[str, Any], default_max_consec: Optional[int]) -> bool:
    if default_max_consec is not None:
        return True
    return any(s.get('maxConsec') is not None for s in (data.get('subjects', []) or []))


def _haftalik_sinir_var(data: Dict[str, Any]) -> bool:
    return any(t.get('maxWeeklyHours') is not None for t in (data.get('teachers', []) or []))


# ── Ogretmen sikisikligi ─────────────────────────────────────────────────────

def _teacher_pressure(data: Dict[str, Any]) -> List[Tuple[str, float]]:
    """Ogretmenleri 'sikisiklik' sirasina dizer: ders yuku / musait saat.

    Butun kadroyu tek tek denemeye vakit yok; en sikisik ogretmenden baslamak
    dogru ogretmeni ilk birkac denemede bulma sansini yukseltiyor.
    """
    teachers = data.get('teachers', []) or []
    subjects = data.get('subjects', []) or []
    classrooms = {c['id']: c for c in (data.get('classrooms', []) or [])}

    demand: Dict[str, float] = {t['id']: 0.0 for t in teachers}
    for s in subjects:
        hours = int(s.get('weeklyHours', 0) or 0)
        if hours <= 0:
            continue
        pinned_map = s.get('pinnedTeacherByClassroom') or {}
        for cid in (s.get('assignedClassIds', []) or []):
            if cid not in classrooms:
                continue
            pinned = pinned_map.get(cid)
            if pinned and isinstance(pinned, list):
                for tid in pinned:
                    if tid in demand:
                        demand[tid] += hours
                continue
            level = classrooms[cid].get('level')
            adaylar = []
            for t in teachers:
                if level == 'Ortaokul' and not t.get('canTeachMiddleSchool', False):
                    continue
                if level == 'Lise' and not t.get('canTeachHighSchool', False):
                    continue
                branches = t.get('branches') or []
                if branches and s.get('name') not in branches:
                    continue
                adaylar.append(t['id'])
            if adaylar:
                pay = hours / float(len(adaylar))
                for tid in adaylar:
                    demand[tid] += pay

    sirali: List[Tuple[str, float]] = []
    for t in teachers:
        musait = sum(1 for gun in (t.get('availability') or []) for saat in (gun or []) if saat)
        if musait <= 0:
            sirali.append((t['id'], float('inf')))
            continue
        sirali.append((t['id'], demand.get(t['id'], 0.0) / float(musait)))
    sirali.sort(key=lambda p: p[1], reverse=True)
    return sirali


def _ogretmen_adi(data: Dict[str, Any], teacher_id: str) -> str:
    for t in data.get('teachers', []) or []:
        if t.get('id') == teacher_id:
            return str(t.get('name') or 'Bir öğretmen')
    return 'Bir öğretmen'


# ── Gun kapasitesi (cozucu calistirmadan, aritmetikle) ──────────────────────

_GUNLER = ['Pazartesi', 'Salı', 'Çarşamba', 'Perşembe', 'Cuma']


def _etiket(value: Any) -> str:
    text = str(value or '').replace('İ', 'i').replace('I', 'ı').casefold()
    return ' '.join(text.split())


def gun_kapasitesi_acigi(data: Dict[str, Any], school_hours: Dict[str, List[int]]) -> Optional[Dict[str, Any]]:
    """Haftalik toplamlar tutsa da tek bir gun imkansiz olabilir.

    Gercek vaka (Eylul 2026): 4 sinif 35/35 doluydu, yani Pazartesi 28 ders saati
    dolmak zorundaydi; 7 ogretmenin 3'u Pazartesi hic gelmiyordu, kalanlar en fazla
    20 saat verebiliyordu. Gevsetme denemeleri bunu "sabitlenen ogretmen" diye
    yanlis raporladi. Yalnizca KESIN imkansizligi bildirir: talep alt sinir, arz ust
    sinirdir. Birlestirilmis ders gruplari varken hesap gecersizdir, yapilmaz.
    utils/dataDiagnostics.ts icindeki buildDayCapacityShortages ile ayni hesaptir.
    """
    if data.get('lessonGroups'):
        return None
    teachers = data.get('teachers') or []
    classrooms = {c['id']: c for c in (data.get('classrooms') or [])}
    mumkun = {t['id']: 0 for t in teachers}
    haftalik = {cid: 0 for cid in classrooms}
    for s in data.get('subjects') or []:
        saat = int(s.get('weeklyHours') or 0)
        ad = _etiket(s.get('name'))
        pinned_map = s.get('pinnedTeacherByClassroom') or {}
        for cid in s.get('assignedClassIds') or []:
            c = classrooms.get(cid)
            if not c:
                continue
            haftalik[cid] += saat
            gecerli = [tid for tid in (pinned_map.get(cid) or []) if tid in mumkun]
            if gecerli:
                adaylar = gecerli
            else:
                adaylar = []
                for t in teachers:
                    if c.get('level') == 'Ortaokul' and not t.get('canTeachMiddleSchool', False):
                        continue
                    if c.get('level') == 'Lise' and not t.get('canTeachHighSchool', False):
                        continue
                    branslar = t.get('branches') or []
                    if branslar and ad not in {_etiket(b) for b in branslar}:
                        continue
                    adaylar.append(t['id'])
            for tid in adaylar:
                mumkun[tid] += saat

    for gun in range(5):
        talep = 0
        for cid, c in classrooms.items():
            saatler = school_hours.get(c.get('level')) or [0] * 5
            bugun = int(saatler[gun]) if gun < len(saatler) else 0
            kapasite = sum(int(x) for x in saatler)
            talep += max(0, min(bugun, haftalik[cid] - (kapasite - bugun)))
        arz = 0
        gelmeyen: List[str] = []
        for t in teachers:
            sinirlar = []
            if t.get('canTeachMiddleSchool'):
                sinirlar.append(int((school_hours.get('Ortaokul') or [0] * 5)[gun]))
            if t.get('canTeachHighSchool'):
                sinirlar.append(int((school_hours.get('Lise') or [0] * 5)[gun]))
            gun_siniri = max(sinirlar) if sinirlar else 0
            satir = (t.get('availability') or [[]] * 5)[gun] if gun < len(t.get('availability') or []) else []
            musait = sum(1 for saat_i in range(min(gun_siniri, len(satir))) if satir[saat_i])
            ust = mumkun[t['id']]
            if t.get('maxWeeklyHours') is not None:
                ust = min(ust, int(t['maxWeeklyHours']))
            arz += min(musait, ust)
            if musait == 0 and mumkun[t['id']] > 0:
                gelmeyen.append(str(t.get('name') or ''))
        if talep > arz:
            gelen = sum(1 for t in teachers if mumkun[t['id']] > 0) - len(gelmeyen)
            return {'gun': _GUNLER[gun], 'talep': talep, 'arz': arz, 'gelmeyen': gelmeyen, 'gelen': gelen}
    return None


def saat_kapasitesi_acigi(data: Dict[str, Any], school_hours: Dict[str, List[int]]) -> Optional[Dict[str, Any]]:
    """Gunun toplami tutsa da tek bir SAAT imkansiz olabilir.

    Haftasi tam dolu bir sinifta bos saat kalamaz; o saatte her dolu sinifa, derse
    girebilen AYRI bir ogretmen gerekir (ikili eslestirme). Kesin imkansizligi bildirir.
    utils/dataDiagnostics.ts icindeki buildHourCapacityShortages ile ayni hesaptir.
    """
    if data.get('lessonGroups'):
        return None
    teachers = data.get('teachers') or []
    classrooms = {c['id']: c for c in (data.get('classrooms') or [])}
    kimlikler = {t['id'] for t in teachers}
    haftalik = {cid: 0 for cid in classrooms}
    adaylar: Dict[str, set] = {cid: set() for cid in classrooms}
    for s in data.get('subjects') or []:
        saat = int(s.get('weeklyHours') or 0)
        if saat <= 0:
            continue
        ad = _etiket(s.get('name'))
        pinned_map = s.get('pinnedTeacherByClassroom') or {}
        for cid in s.get('assignedClassIds') or []:
            c = classrooms.get(cid)
            if not c:
                continue
            haftalik[cid] += saat
            gecerli = [tid for tid in (pinned_map.get(cid) or []) if tid in kimlikler]
            if gecerli:
                adaylar[cid].update(gecerli)
                continue
            for t in teachers:
                if c.get('level') == 'Ortaokul' and not t.get('canTeachMiddleSchool', False):
                    continue
                if c.get('level') == 'Lise' and not t.get('canTeachHighSchool', False):
                    continue
                branslar = t.get('branches') or []
                if branslar and ad not in {_etiket(b) for b in branslar}:
                    continue
                adaylar[cid].add(t['id'])

    dolu = [cid for cid, c in classrooms.items()
            if haftalik[cid] > 0 and haftalik[cid] >= sum(int(x) for x in (school_hours.get(c.get('level')) or []))]
    for gun in range(5):
        saatler: List[int] = []
        gereken, mumkun = 0, 0
        for saat_i in range(24):
            siniflar = [cid for cid in dolu if saat_i < int((school_hours.get(classrooms[cid].get('level')) or [0] * 5)[gun])]
            if not siniflar:
                break
            musait = {
                t['id'] for t in teachers
                if gun < len(t.get('availability') or []) and saat_i < len(t['availability'][gun]) and t['availability'][gun][saat_i]
            }
            eslesme: Dict[str, str] = {}

            def yerlestir(cid: str, gorulen: set) -> bool:
                for tid in adaylar[cid] & musait:
                    if tid in gorulen:
                        continue
                    gorulen.add(tid)
                    if tid not in eslesme or yerlestir(eslesme[tid], gorulen):
                        eslesme[tid] = cid
                        return True
                return False

            sayi = sum(1 for cid in siniflar if yerlestir(cid, set()))
            if sayi < len(siniflar):
                if not saatler:
                    gereken, mumkun = len(siniflar), sayi
                saatler.append(saat_i + 1)
        if saatler:
            return {'gun': _GUNLER[gun], 'saatler': saatler, 'gereken': gereken, 'mumkun': mumkun}
    return None


def musaitlik_onerisi(
    data: Dict[str, Any], school_hours: Dict[str, List[int]], default_max_consec: Optional[int],
    prefs: Dict[str, Any], seconds: int, teacher_ids: Optional[List[str]] = None,
) -> Optional[str]:
    """"Su ogretmene su gun su saati acin" diyebilmek icin en az degisiklikli programi arar."""
    gercek = {t['id']: (t.get('availability') or [[]] * 5) for t in (data.get('teachers') or [])}
    sonuc = solve_cp_sat(
        _acik_musaitlik(data, teacher_ids), school_hours, seconds, default_max_consec=default_max_consec,
        preferences=prefs, stop_at_first=True, availability_cost=gercek,
    )
    if not sonuc.get('schedule'):
        return None
    acilacak: Dict[Tuple[str, int], set] = {}
    for gunler in sonuc['schedule'].values():
        for d, gun in enumerate(gunler):
            for h, ders in enumerate(gun):
                for tid in ((ders or {}).get('teacherIds') or []):
                    satir = gercek.get(tid, [[]] * 5)[d]
                    if not (h < len(satir) and satir[h]):
                        acilacak.setdefault((tid, d), set()).add(h + 1)
    # Uzun liste oneri olmaktan cikar; o durumda genel cumle daha dogru.
    if not acilacak or len(acilacak) > 6:
        return None
    parcalar = [
        f"{_ogretmen_adi(data, tid)} → {_GUNLER[d]} {', '.join(f'{h}.' for h in sorted(saatler))} saat"
        for (tid, d), saatler in sorted(acilacak.items(), key=lambda p: (p[0][1], p[0][0]))
    ]
    return '; '.join(parcalar)


# ── Ana islev ────────────────────────────────────────────────────────────────

def diagnose_infeasible(
    data: Dict[str, Any],
    school_hours: Dict[str, List[int]],
    default_max_consec: Optional[int],
    preferences: Optional[Dict[str, Any]],
    probe_seconds: int = 8,
    budget_seconds: int = 45,
) -> Dict[str, Any]:
    """Kurallari dardan genise gevseterek engeli bulur.

    Donen sozluk:
      found   : engel bulundu mu
      blocker : makine tarafi etiket (fixed, blocks, availability_teacher, ...)
      message : kullaniciya gosterilecek Turkce cumle
      teacher : varsa engelin bagli oldugu ogretmen adi
      tried   : denenen gevsetmelerin etiketleri (olcum icin)
    """
    basladi = time.time()
    prefs = dict(preferences or {})
    denenen: List[str] = []

    def kalan() -> float:
        return budget_seconds - (time.time() - basladi)

    def dene(etiket: str, yeni_data: Dict[str, Any], yeni_prefs: Optional[Dict[str, Any]] = None,
             yeni_max_consec: Any = '_ayni_') -> bool:
        if kalan() <= 1:
            return False
        denenen.append(etiket)
        sure = int(max(3, min(probe_seconds, kalan())))
        sonuc = solve_cp_sat(
            yeni_data,
            school_hours,
            sure,
            default_max_consec=(default_max_consec if yeni_max_consec == '_ayni_' else yeni_max_consec),
            preferences=(prefs if yeni_prefs is None else yeni_prefs),
            stop_at_first=True,
        )
        return _is_solved(sonuc)

    def bulundu(blocker: str, message: str, teacher: Optional[str] = None) -> Dict[str, Any]:
        return {'found': True, 'blocker': blocker, 'teacher': teacher, 'message': message, 'tried': denenen}

    # 0) Gun kapasitesi. Aritmetik; cozucu calismaz, sure harcamaz. Kesin imkansizlik
    # oldugu icin gevsetme denemelerinden ONCE gelir (onlar yanlis kurali gosterirdi).
    acik = gun_kapasitesi_acigi(data, school_hours)
    if acik:
        denenen.append('day_capacity')
        gelmeyen = (f" {acik['gun']} günü hiç müsait olmayanlar: {', '.join(acik['gelmeyen'])}." if acik['gelmeyen'] else '')
        return bulundu('day_capacity', (
            f"{acik['gun']} günü okulda dersi olan {acik['gelen']} öğretmen var ve hocaları klonlayamıyoruz :) Sınıfların o gün en az {acik['talep']} ders saati dolu "
            f"olmak zorunda, ama o gün müsait öğretmenler en fazla {acik['arz']} saat ders verebiliyor "
            f"({acik['talep'] - acik['arz']} saat açık).{gelmeyen} Bu öğretmenlerden birine {acik['gun']} günü müsaitlik "
            f"açın ya da bazı dersleri {acik['gun']} günü gelebilen öğretmenlere verin."
        ))

    saat_acigi = saat_kapasitesi_acigi(data, school_hours)
    if saat_acigi:
        denenen.append('hour_capacity')
        saatler = ', '.join(f'{h}.' for h in saat_acigi['saatler'])
        return bulundu('hour_capacity', (
            f"{saat_acigi['gun']} günü {saatler} saatte öğretmen yetmiyor ve hocaları klonlayamıyoruz :) Aynı anda "
            f"{saat_acigi['gereken']} sınıfın dolu olması gerekiyor, ama o saatte müsait öğretmenlerle en fazla "
            f"{saat_acigi['mumkun']} sınıfa ders verilebiliyor. {saat_acigi['gun']} günü bu saatlerde bir öğretmene daha "
            "müsaitlik açın ya da o saatte müsait öğretmenlere bu sınıflardan ders verin."
        ))

    # 1) Art arda ders siniri. Once yalnizca BIR artirilir: kullaniciya "siniri kaldir"
    # degil "3'u 4 yap" diyebilmek icin.
    if _ardisik_sinir_var(data, default_max_consec):
        if default_max_consec is not None and dene('max_consec+1', deepcopy(data), None, int(default_max_consec) + 1):
            return bulundu('max_consec', (
                f"\"Art arda en fazla {default_max_consec} ders\" sınırı {int(default_max_consec) + 1} yapılınca program oluşuyor. "
                "Sınıflar ve bazı öğretmenler tam dolu olduğu için aynı dersin saatleri yan yana gelmek zorunda kalıyor. "
                f"Gelişmiş ayarlardaki art arda ders sınırını {int(default_max_consec) + 1} yapıp tekrar deneyin."
            ))

    # Blok dersler. Tek bir secenekle (bloklari esnet) duzeldigi icin basta; gercek bir
    # okulda bloklu 90 sn'de cikmayan program bloksuz 6 sn'de cikti.
    if _blok_var(data) and dene('blocks', _bloksuz(data)):
        return bulundu('blocks', (
            "2'li ve 3'lü blok kuralları kaldırılınca program oluşuyor. Blok istenen dersler "
            "öğretmenin müsait olduğu ardışık saatlere sığmıyor. \"Yer bulamazsa blokları esnet\" "
            "seçeneğini açabilir ya da bir dersin blok saatini azaltabilirsiniz."
        ))

    # 2) Dersin ayni gun bolunememesi.
    if not prefs.get('allowSameDaySplit'):
        gevsek = dict(prefs)
        gevsek['allowSameDaySplit'] = True
        if dene('same_day_split', deepcopy(data), gevsek):
            return bulundu('same_day_split', (
                "Bir dersin aynı gün içinde bölünebilmesine izin verilince program oluşuyor. "
                "CP-SAT ayarlarından \"aynı gün bölünebilsin\" seçeneğini açabilirsiniz."
            ))

    # 3) Ogretmenin gunluk ders siniri.
    if prefs.get('teacherDailyMaxHours') is not None:
        gevsek = dict(prefs)
        gevsek.pop('teacherDailyMaxHours', None)
        if dene('daily_max', deepcopy(data), gevsek):
            return bulundu('daily_max', (
                f"Öğretmen günlük en fazla {prefs.get('teacherDailyMaxHours')} ders sınırı kaldırılınca "
                "program oluşuyor. Bu sınırı bir artırmak yeterli olabilir."
            ))

    # 4) Ogretmen bosluk siniri.
    if prefs.get('maxTeacherGapHours') is not None:
        gevsek = dict(prefs)
        gevsek.pop('maxTeacherGapHours', None)
        if dene('gap_limit', deepcopy(data), gevsek):
            return bulundu('gap_limit', (
                "Öğretmen boşluk sınırı kaldırılınca program oluşuyor. Bu sınırı gevşetin ya da kapatın."
            ))

    # Art arda siniri tamamen kaldirmak (bir artirmak yetmediyse).
    if _ardisik_sinir_var(data, default_max_consec) and dene('max_consec', _ardisik_sinirsiz(data), None, None):
        return bulundu('max_consec', (
            "Art arda ders sınırı kaldırılınca program oluşuyor. Bir dersin günde en fazla kaç saat "
            "üst üste olabileceği ayarı fazla dar; artırıp tekrar deneyin."
        ))

    # 5) "Ayni gun olamaz" eslestirmeleri.
    if _ayni_gun_kurali_var(data) and dene('not_same_day', _ayni_gun_serbest(data)):
        return bulundu('not_same_day', (
            "\"Aynı gün olamaz\" kuralları kaldırılınca program oluşuyor. Bu şekilde eşleştirdiğiniz "
            "derslerden birkaçını serbest bırakın."
        ))

    # 6) Saate sabitlenmis dersler.
    sabit = _sabit_ders_sayisi(data)
    if sabit > 0 and dene('fixed', _sabit_dersler_kaldir(data)):
        return bulundu('fixed', (
            f"Belirli saate sabitlenmiş {sabit} ders kaldırılınca program oluşuyor. Sabitlediğiniz "
            "saatler diğer kurallarla çakışıyor; birkaç sabitlemeyi kaldırıp tekrar deneyin."
        ))

    # 7) Ogretmenin haftalik ust siniri.
    if _haftalik_sinir_var(data) and dene('weekly_max', _haftalik_sinirsiz(data)):
        return bulundu('weekly_max', (
            "Öğretmenlerin haftalık üst sınırları kaldırılınca program oluşuyor. Bir öğretmenin "
            "haftalık ders sınırı, ona verilen derslerden az. Sınırı yükseltin ya da dersin bir "
            "kısmını başka öğretmene verin."
        ))

    # 8) Derse sabitlenen ogretmen.
    pinned = _sabit_ogretmen_sayisi(data)
    if pinned > 0 and dene('pinned', _sabit_ogretmen_kaldir(data)):
        return bulundu('pinned_teacher', (
            "Derslere sabitlenen öğretmenler serbest bırakılınca program oluşuyor. Sabitlediğiniz "
            "öğretmenin saatleri o dersleri karşılamıyor; dersi başka bir öğretmene de açın."
        ))

    # 9) Ogretmen musaitligi. En genis gevsetme, bu yuzden EN SONDA.
    if dene('availability', _acik_musaitlik(data)):
        # Somut oneri: "musaitlik acin" demek yetmiyor, kullanici hangi ogretmene hangi
        # gunu acacagini deneme yanilmayla ariyordu (Aralik 2026: bir okul 36 deneme).
        def oneri(ids: Optional[List[str]] = None) -> str:
            if kalan() <= 4:
                return ''
            denenen.append('availability_suggestion')
            metin = musaitlik_onerisi(
                data, school_hours, default_max_consec, prefs, int(max(3, min(probe_seconds, kalan() - 1))), ids)
            return f" Örneğin şu saatler açılınca program oluşuyor: {metin}." if metin else ''

        for teacher_id, _skor in _teacher_pressure(data)[:8]:
            if kalan() <= 3:
                break
            if dene(f'availability:{teacher_id}', _acik_musaitlik(data, [teacher_id])):
                ad = _ogretmen_adi(data, teacher_id)
                return bulundu('availability_teacher', (
                    f"{ad} adlı öğretmenin müsait saatleri açılırsa program oluşuyor. Bu öğretmenin "
                    "girdiği sınıfların boş saatleriyle müsaitliği çakışmıyor; bir gün daha müsait "
                    "işaretlemek ya da derslerinden birini başka öğretmene vermek yeterli." + oneri([teacher_id])
                ), ad)
        return bulundu('availability', (
            "Öğretmen müsaitlikleri açılırsa program oluşuyor. Tek bir öğretmen değil, birkaç "
            "öğretmenin müsait saatleri birlikte darlık yaratıyor. En dolu öğretmenlere bir gün daha "
            "müsaitlik eklemeyi deneyin." + oneri()
        ))

    return {
        'found': False,
        'blocker': 'unknown',
        'teacher': None,
        'message': (
            "Kuralları tek tek gevşeterek denedim ama engelin hangisi olduğunu bulamadım; kurallar "
            "birlikte çakışıyor olabilir. Aynı veriyle tekrar denemek sonucu değiştirmez. En dolu "
            "öğretmenlerin müsaitliğini ve blok/sabitleme kurallarını gevşetip öyle deneyin; sorun "
            "sürerse ekran görüntüsüyle bize yazın."
        ),
        'tried': denenen,
    }
