'use strict';
// TESLIM-MATRIS-01 — sohbet teslim matrisinin TEK kaynağı: mesaj × giriş × motor × işletim sistemi
// ve hücre hükmü. SAF, bağımlılıksız; hem kapı (ana depo) hem prob (test deposuna kopyalanır) okur.
// Metinler sabit ve kişisel veri içermez: ham baytlar herkese açık artefakta düşer.

const TR = 'Şu işi bugün çözelim: müşterinin ödeme ekranındaki güncelleme çalışmıyor, ığüşöç İĞÜŞÖÇ harfleri doğru görünsün ve sonuçları bana yaz. ';

// `ilkis` metni src/app/i18n/dictionaries/tr.ts `ilkIs.is.kod.sade.metin` ile birebir (katalog testi denetler).
const ILKIS_ANAHTARI = 'ilkIs.is.kod.sade.metin';
const ILKIS_METNI = 'Projemdeki hataları bulup onarın. Önce tek soruda sor: proje klasörü ve projenin ne yaptığı tek cümleyle. Sonra kısa bir plan yaz (kim ne yapacak, ne kadar sürer) ve onayımı al; onaydan sonra işi ekibe dağıt. Onarımı ayrı bir dalda yap. Sonucu ne bozuktu, ne onarıldı, nasıl denendi diye anlatan tek bir rapor olarak getir; web sitesiyse yerelde çalıştırıp Tarayıcı sekmesinde göster.';

const MESAJLAR = Object.freeze({
  kisa: { ad: 'kısa', govde: 'Merhaba, durum nedir?' },
  turkce: { ad: 'Türkçe karakterli', govde: 'Çok güzel, şöyle yapalım: İĞÜŞÖÇ ığüşöç tamam mı?' },
  coksatir: { ad: 'çok satırlı', govde: 'Birinci satır: ödeme\nİkinci satır: güncelleme\nÜçüncü satır: tamam' },
  // SOHBET-BOSSATIR-01 (AS-5077): boş satır, girinti, iç içe liste ve ":" ile başlayan satır ayrı
  // hücreler. Eski `stripAddressLeftovers` (`\s{2,}` → ' ', `\s+:` → ':') bunları düzleştiriyordu,
  // `coksatir`da hiçbiri olmadığı için kapı yeşil görünüyordu. Sekme yok: Windows konsolu sekmeyi
  // tamamlama tuşu sayabilir, ölçülmedi.
  paragraf: { ad: 'paragraflı (boş satırlı)', govde: 'Birinci paragraf: ödeme ekranı.\n\nİkinci paragraf: güncelleme sonrası tamam.' },
  girinti: { ad: 'kod girintisi', govde: 'Şu kodu dene:\ndef f(x):\n    if x:\n        return 1\n    return 0' },
  icliste: { ad: 'iç içe liste', govde: 'Plan:\n- ön yüz\n  - form\n    - doğrulama\n- arka yüz' },
  ikinokta: { ad: '":" ile başlayan satır', govde: 'Notlar\n: birinci madde iki noktayla başlıyor\n: ikinci madde' },
  uzun256: { ad: '>256 bayt', govde: TR.repeat(3).trim() },
  uzun4k: { ad: '>4 KB', govde: TR.repeat(36).trim() },
  onay: { ad: 'onay cevabı', govde: 'Evet, onayladım', acikSoru: 'Bu değişikliği yayına alalım mı?' },
  ilkis: { ad: 'ilk iş promptu', govde: ILKIS_METNI },
});

// `rol`: mesajın düştüğü terminal. `metin(g)`: müşterinin kutuya yazdığı ham metin.
const GIRISLER = Object.freeze({
  hedefsiz: { ad: 'hedefsiz', rol: 'lider', metin: (g) => g },
  ajan: { ad: 'ajan adı', rol: 'calisan', metin: (g) => `@Ayşe ${g}` },
  duzeltme: { ad: 'Düzeltme iste', rol: 'calisan', metin: (g) => `@Ayşe TM-1 için: ${g}`, duzeltme: true },
  tel_lider: { ad: 'telefon', rol: 'lider', metin: (g) => g, kaynak: 'mobile' },
  tel_calisan: { ad: 'telefon + ajan adı', rol: 'calisan', metin: (g) => `@Ayşe ${g}`, kaynak: 'mobile' },
});

// `gercek`: tabloya aynen yazılan etiket. Gerçek modele hiçbir hücrede gidilmiyor.
const MOTORLAR = Object.freeze({
  claude: { ad: 'Claude Code', gercek: 'gerçek CLI, sahte anahtar, yerel yakalayıcı' },
  codex: { ad: 'Codex', gercek: 'gerçek CLI, sahte anahtar, yerel yakalayıcı' },
  opencode: { ad: 'OpenCode', gercek: 'gerçek CLI, sahte anahtar, yerel yakalayıcı' },
  antigravity: { ad: 'Antigravity', gercek: 'SAHTE TUI (agy giriş hesabı yok, gerçek agy koşulamadı)' },
});

// `zorunlu`: kapı bu kulvarı Latest için şart koşar. `kol`: nerede, ne ile koşar.
const KULVARLAR = Object.freeze([
  { id: 'windows-2025', ad: 'Windows Server 2025', kol: 'public', zorunlu: true },
  { id: 'windows-2022', ad: 'Windows Server 2022', kol: 'public', zorunlu: true },
  { id: 'windows-11-arm', ad: 'Windows 11 arm64', kol: 'public', zorunlu: true },
  { id: 'macos-15', ad: 'macOS 15 arm64', kol: 'public', zorunlu: true },
  { id: 'macos-26', ad: 'macOS 26 arm64', kol: 'public', zorunlu: true },
  { id: 'ubuntu-24.04', ad: 'Linux x64', kol: 'public', zorunlu: true },
  { id: 'ubuntu-24.04-arm', ad: 'Linux arm64', kol: 'public', zorunlu: true },
  { id: 'murat-win', ad: 'Windows 10 19045 (masaüstü)', kol: 'ozel', zorunlu: true },
  { id: 'bu-mac-14.6', ad: 'bu Mac, macOS 14.6', kol: 'yerel', zorunlu: false, not: 'yük yasağı: tek atım, sahte TUI; kapı saymaz' },
  { id: 'win11-x64-el', ad: 'Windows 11 x64 masaüstü', kol: 'el', zorunlu: false, not: 'ayrı el listesi' },
]);

const TEKRAR = 10;

/** Ürünün açık tavanı: telefon 4000 karakterden uzun metni "mesaj çok uzun" diye reddeder (mobileRoutes/chat.cjs). */
const UYGULANAMAZ = Object.freeze({
  'tel_lider|uzun4k': 'ürün telefondan 4000 karakter üstünü açıkça reddediyor',
  'tel_calisan|uzun4k': 'ürün telefondan 4000 karakter üstünü açıkça reddediyor',
});

/**
 * Motorun kendi derlemesi o kulvarda hiç açılmıyor: müşteri de açamaz, ürün yolu ölçülemez.
 * Yalnız o kulvarda her atım `motor_acilmadi` verdiyse "koşulamadı" yazılır; yeşil sayılmaz, kapıyı da kilitlemez.
 * Motor bir gün açılırsa hücre kendiliğinden gerçek ölçüme döner; açılmış hücre bu listeden kurtulamaz.
 */
const MOTOR_ACILMIYOR = Object.freeze({
  'windows-11-arm|opencode': 'OpenCode Windows ARM derlemesi açılmıyor: bun:ffi dlopen() bu derlemede yok (OpenCode 1.18.18, koşu 41868642028)',
});

/**
 * MATRIS-ONARIM-01 (AS-6396) — motor başına SÜRE DUVARI (dakika, tam katalog, tek kulvar).
 * murat-win'de dört motor sırayla tek işte koşar. Ölçülen duvar süreleri (0.4.12–0.4.17, 4 koşu, sapma ≤%5):
 * claude ~103, codex ~337, opencode ~155, antigravity ~39 dk (44 sn × 53 hücre). Duvar = ölçülenin ~1,5 katı.
 * Duvara çarpan motorun kalan hücreleri ölçülmez; prob "duvar" satırı yazar, öteki motorlar koşar.
 * Hüküm değişmez: ölçülmeyen hücre ölçülemedi sayılır, Latest'i yine durdurur. Duvar yalnız işin
 * zaman aşımıyla bütün tabloyu (ve son motorun nedenini) kaybetmeyi önler.
 * Katalog büyürse (mesaj/giriş eklenirse) bu sayılar orantılı büyütülmeli.
 */
const MOTOR_DUVAR_DK = Object.freeze({ claude: 155, codex: 505, opencode: 235, antigravity: 60 });

/**
 * MATRIS-OC-HAZIR-01 (AS-6398) — motorun TUI'si açıldıktan sonra "hazır" ekranını bekleme süresi (sn).
 * Süre dolunca hâlâ çizilmediyse atım `motor_acilmadi` yazılır (kapı: ölçülemedi, Latest kilitli).
 */
const HAZIR_BEKLEME_SN = Object.freeze({ varsayilan: 90 });

const hucreKimligi = (motor, giris, mesaj) => `${motor}|${giris}|${mesaj}`;

/** Bir kulvarda ölçülecek tüm hücreler. */
function hucreler(motorlar = Object.keys(MOTORLAR)) {
  const out = [];
  for (const motor of motorlar) {
    for (const giris of Object.keys(GIRISLER)) {
      for (const mesaj of Object.keys(MESAJLAR)) {
        if (UYGULANAMAZ[`${giris}|${mesaj}`]) continue;
        out.push({ id: hucreKimligi(motor, giris, mesaj), motor, giris, mesaj, rol: GIRISLER[giris].rol });
      }
    }
  }
  return out;
}

const normal = (s) => String(s == null ? '' : s).replace(/\r\n?/g, '\n').trim();

/**
 * MATRIS-ONARIM-01 #taban — atımın aldığı mesajlar, pane'in AÇILIŞ BRİFİNGİ ayrılarak.
 * Pozisyonel kimlikli motorda (codex) ürün brifingi ilk kullanıcı turu olarak gönderir; motor kutuyu bu tur
 * yakalayıcıya inmeden ~20 sn önce çizebilir. Taban (onceki) gönderimden önce alındığı için geç inen brifing
 * "ikinci mesaj" sayılıyordu (public 47437557493, 2/35). Sayım artık brifingten SONRA başlar: brifing tam
 * metniyle (ürünün spawn planındaki pozisyonel argüman) tanınır ve sayımdan çıkar. Gönderim zamanı DEĞİŞMEZ:
 * açılış penceresine düşen gönderim yine ölçülür (oda yolu ürünün ilk-tur kapısından geçmez).
 * Bayt eşleşmeyen her şey sayımda KALIR: kullanıcı mesajının iki kopyası yine cift_mesaj'dır.
 * hepsi: yakalayıcı defterinin tamamı · onceki: atım başındaki uzunluk · paneBasi: bu pane açılırken uzunluk
 * brifing: beklenen metin ya da null (motor brifingi kullanıcı turu olarak göndermiyor).
 */
function alinanAyir({ hepsi, onceki, paneBasi = 0, brifing = null }) {
  const list = Array.isArray(hepsi) ? hepsi : [];
  const ham = list.slice(onceki);
  if (!brifing) return { alinan: ham, brifing: null };
  const b = normal(brifing);
  const esit = (t) => normal(t) === b;
  const alinan = ham.filter((t) => !esit(t));
  const geldi = list.slice(paneBasi).some(esit);
  // Brifing kullanıcının mesajından SONRA indiyse motor mesajı kimliksiz işledi: ayrı ve kırmızı.
  const ilkB = ham.findIndex(esit);
  const ilkM = ham.findIndex((t) => !esit(t));
  return { alinan, brifing: { geldi, sonra: ilkB >= 0 && ilkM >= 0 && ilkB > ilkM } };
}

/**
 * Tek gönderimin hükmü. Girdi yalnız ÖLÇÜLEN baytlar; ürünün "iletildi" sözü hükme GİRMEZ.
 * gonderilen: ürünün terminale yazdırdığı metin · alinan: motorun aldığı mesajlar · govde: müşteri metni.
 */
function atimHukmu({ govde, gonderilen, alinan, brifing = null }) {
  const sebepler = [];
  // #taban: beklenen açılış brifingi hiç inmedi / mesajdan sonra indi. Teslim sebebinin YERİNE değil, YANINA yazılır.
  if (brifing && brifing.geldi === false) sebepler.push('brifing_gelmedi');
  if (brifing && brifing.sonra === true) sebepler.push('brifing_mesajdan_sonra');
  const sent = normal(gonderilen);
  const got = (Array.isArray(alinan) ? alinan : []).map(normal).filter(Boolean);
  if (!sent) sebepler.push('urun_yazmadi');
  else if (!sent.includes(normal(govde))) {
    // Sözcükler duruyor, satır sonları boşluğa inmişse kusur ayrı adlanır: metin kesilmedi, biçimi bozuldu.
    // Yalnız boşluk/girinti düşmüşse (ör. "x\n:y" → "x:y") o da içerik kaybı değil biçim bozulmasıdır.
    const yalinGovde = normal(govde).replace(/\s+/g, '');
    sebepler.push(sent.includes(normal(govde).replace(/\s*\n\s*/g, ' ')) ? 'satir_sonu_dustu'
      : sent.replace(/\s+/g, '').includes(yalinGovde) ? 'bosluk_dustu' : 'sarmalayici_govdeyi_kesti');
  }
  if (sent) {
    if (got.length === 0) sebepler.push('gonderilmedi');
    else if (got.length > 1) sebepler.push('cift_mesaj');
    // Yine kırmızı. Ad yalnız düzeltecek kişiye içerik kaybı olmadığını söyler.
    else if (got[0] !== sent) sebepler.push(got[0].replace(/\s+/g, ' ') === sent.replace(/\s+/g, ' ') ? 'yalniz_bosluk_farki' : 'bayt_farki');
  }
  let at = 0;
  const bir = got.length ? got[0] : '';
  while (at < bir.length && bir[at] === sent[at]) at++;
  return {
    gecti: sebepler.length === 0,
    sebepler,
    mesaj_sayisi: got.length,
    gonderilen_bayt: Buffer.byteLength(sent, 'utf8'),
    alinan_bayt: Buffer.byteLength(got.join('\n'), 'utf8'),
    ilk_fark: bir === sent ? null : { konum: at, gonderilen: sent.slice(Math.max(0, at - 20), at + 40), alinan: bir.slice(Math.max(0, at - 20), at + 40) },
  };
}

/**
 * Hücre hükmü: yeşil yalnız TEKRAR atımın TAMAMI geçtiyse. Bir atım bile geçmediyse kırmızı
 * (aralıklı kusur yeşil sayılmaz). Eksik atım = ölçülemedi; bu da yeşil değildir.
 */
function hucreHukmu(atimlar, tekrar = TEKRAR) {
  const list = Array.isArray(atimlar) ? atimlar : [];
  const gecen = list.filter((a) => a && a.gecti === true).length;
  const kalan = list.length - gecen;
  const durum = kalan > 0 ? 'kirmizi' : list.length >= tekrar ? 'yesil' : 'olculemedi';
  return { durum, atim: list.length, gecen };
}

module.exports = {
  MESAJLAR, GIRISLER, MOTORLAR, KULVARLAR, TEKRAR, UYGULANAMAZ, MOTOR_ACILMIYOR, MOTOR_DUVAR_DK, HAZIR_BEKLEME_SN, ILKIS_ANAHTARI, ILKIS_METNI,
  hucreKimligi, hucreler, normal, alinanAyir, atimHukmu, hucreHukmu,
};
