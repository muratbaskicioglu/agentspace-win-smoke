#!/usr/bin/env node
'use strict';
// TESLIM-MATRIS-01 — sohbet mesajı müşteri yolundan motora bayt bayt nasıl varıyor?
//
// KOD ÜRÜNÜN KENDİSİ: paketin içinden officeRoom.say → agentxDeliver.deliverConfirmed → deliverPrompt
// → winConsoleInput.wrapWrite → node-pty. Yalnız main.js'in ince yapıştırıcısı burada yeniden kurulur
// (pane defteri, ekran okuma, makine metni damgası). Pencere kodu (TeamChatFeed) burada YOK; kapsamı rapor yazar.
//
// HÜKÜM OLÇÜDEN: gönderilen = io.deliver'a giren metin; alınan = motorun KENDİ defteri
// (gerçek CLI'nin yerel yakalayıcıya attığı istek gövdesi, Claude'da oturum defteri, sahte TUI'de ham stdin).
// Ürün makbuzu yalnız yanında yazılır, hükme girmez.
//
// Ortam: TM_APP (agentRunner.js'in olduğu kök) · TM_OUT (ham/ dizini) · TM_MOTORLAR · TM_GIRISLER · TM_MESAJLAR
// TM_TEKRAR · TM_POZITIF=0|1 · TM_CODEX_DIR/TM_CLAUDE_DIR/TM_OPENCODE_DIR · TM_SURUM · TM_KULVAR
// TM_DUVAR_DK (motor başına süre duvarını yalnız kısaltır; katalog.MOTOR_DUVAR_DK)
// Çıktı: <TM_OUT>/ham-<kulvar>-<surum>-<motor>.jsonl (atım başına tek satır, ham bayt dahil).

const cp = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');
const K = require('./katalog.cjs');

const EL = process.env.TM_APP;
if (!EL && require.main === module) { console.error('TM_APP gerekli'); process.exit(2); }
const OUT = process.env.TM_OUT || process.cwd();
const SURUM = process.env.TM_SURUM || 'yerel';
const KULVAR = process.env.TM_KULVAR || `${process.platform}-${os.arch()}`;
const TEKRAR = Number(process.env.TM_TEKRAR || K.TEKRAR);
const liste = (ad, tumu) => (process.env[ad] ? process.env[ad].split(',').filter(Boolean) : tumu);
const MOTORLAR = liste('TM_MOTORLAR', Object.keys(K.MOTORLAR));
const GIRISLER = liste('TM_GIRISLER', Object.keys(K.GIRISLER));
const MESAJLAR = liste('TM_MESAJLAR', Object.keys(K.MESAJLAR));
const POZITIF = process.env.TM_POZITIF === '1';
// #taban: canlı çift mesaj kolu (isteğe bağlı). Mesaj iki kez gönderilir; kırmızı (cift_mesaj) vermezse oracle kördür.
const SABOTAJLAR = ['bayt', 'enter', ...(process.env.TM_CIFT === '1' ? ['cift'] : [])];
const BIN = { codex: process.env.TM_CODEX_DIR, claude: process.env.TM_CLAUDE_DIR, opencode: process.env.TM_OPENCODE_DIR };
const OC_SABLON = process.env.TM_OPENCODE_SABLON || '';

const IS_WIN = process.platform === 'win32';
// TESLIM-ACILIS-KARAKTER-01 (AS-6404): Windows-benzeri kol Mac/Linux'ta. Windows yerleşik ConPTY girdideki köşeli
// yapıştırma işaretlerini SİLER (WIN-TEST-1022 cpdiag): metin motora tuş akışı olarak ulaşır. TM_ISARET_SIL=1 aynı
// silmeyi pane yazımında yapar; TM_PLATFORM teslim koduna platformu söyler (win32 dalı Mac'te ölçülebilsin).
// İkisi de varsayılan kapalı: matrisin bugünkü koşuları değişmez.
const ISARET_SIL = process.env.TM_ISARET_SIL === '1';
const TESLIM_PLATFORM = process.env.TM_PLATFORM || null;
const COLS = 120; const ROWS = 32;
const SAHTE_ANAHTAR = 'sk-ant-api03-probe-not-a-real-key-000000000000000000000000';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const say = (o) => console.log(`TM ${JSON.stringify(o)}`);
const hamDosya = (motor) => path.join(OUT, `ham-${KULVAR}-${SURUM}-${motor}.jsonl`);
// TESLIM-OC-KUYRUK-01 (AS-6405): kırmızı ANA atımda pane'in açılıştan beri TAM VT akışı ayrı dosyaya yazılır
// (işlem başına en çok VT_KAYIT_ADET). Yerelde ürünün paneScreen'ine oynatılıp okuyucu hükmü baytı baytına
// yeniden üretilir (gerçek-bayt fikstürü). Akış yalnız sabit prob metnini + koşucu yollarını taşır.
const VT_KAYIT_TAVAN = 4 * 1024 * 1024;
const VT_KAYIT_ADET = 2;
let vtKayitSayisi = 0;
const sha = (s) => crypto.createHash('sha256').update(String(s), 'utf8').digest('hex').slice(0, 16);

// Hücre ilk kırmızıda kırmızıdır; üç kırmızıdan sonrası hükmü değiştirmez, tüm kusurlu kolda koşuyu 6 saat tavanına taşır.
// Üçten az kırmızı ×10'u tamamlar: aralıklı kusurun sıklığı tabloda kalır.
const KIRMIZI_TAVAN = 3;
const anaKirmizi = (d) => d.filter((x) => x.kol === 'ana' && !x.gecti).length;
function hucreDefteri(motor, hucreId) { return jsonl(hamDosya(motor)).filter((x) => x.hucre === hucreId); }
function hucreTamam(motor, hucreId) {
  const d = hucreDefteri(motor, hucreId);
  if (d.some((x) => (x.sebepler || []).includes('motor_acilmadi'))) return true;
  if (d.filter((x) => x.kol === 'ana').length < TEKRAR && anaKirmizi(d) < KIRMIZI_TAVAN) return false;
  return !POZITIF || SABOTAJLAR.every((z) => d.some((x) => x.kol === 'pozitif' && x.sabotaj === z));
}

function surucu() {
  fs.mkdirSync(OUT, { recursive: true });
  const hucreler = K.hucreler(MOTORLAR).filter((h) => GIRISLER.includes(h.giris) && MESAJLAR.includes(h.mesaj));
  say({ asama: 'surucu', surum: SURUM, kulvar: KULVAR, platform: process.platform, release: os.release(), arch: os.arch(), hucre: hucreler.length, tekrar: TEKRAR, pozitif: POZITIF });
  // MATRIS-ONARIM-01: motor başına süre duvarı. Duvara çarpan motor durur, "duvar" satırı yazılır (hücre
  // satırı DEĞİL: kapı onu atım saymaz), sıradaki motor koşar. Ölçülmeyen hücre kapıda ölçülemedi kalır.
  const motorBasi = new Map();
  const duvarli = new Set();
  for (const h of hucreler) {
    if (duvarli.has(h.motor)) continue;
    if (!motorBasi.has(h.motor)) motorBasi.set(h.motor, Date.now());
    const duvarMs = duvarDk(h.motor) * 60_000;
    const kalan = () => duvarMs - (Date.now() - motorBasi.get(h.motor));
    const t0 = Date.now();
    // Her hücre ayrı süreç: node-pty Windows'ta pane kapanışında süreci düşürebiliyor (0xC0000374). Çocuk
    // defterden kaldığı atımı okur; düşerse sürücü aynı hücreyi sürdürür, ölçüm kaybolmaz.
    // Sınır ilerlemeyen denemeye konur: defter büyüdükçe sayaç sıfırlanır, her düşüş ölçümü sürdürür.
    let r = { status: null, signal: null }; let bos = 0; let satir = hucreDefteri(h.motor, h.id).length;
    while (!hucreTamam(h.motor, h.id) && bos < 6 && kalan() > 0) {
      r = cp.spawnSync(process.execPath, [__filename], { stdio: 'inherit', timeout: Math.max(1000, Math.min(20 * 60_000, kalan())), env: { ...process.env, TM_COCUK: h.id } });
      const simdi = hucreDefteri(h.motor, h.id).length;
      bos = simdi > satir ? 0 : bos + 1;
      satir = simdi;
    }
    if (!hucreTamam(h.motor, h.id) && kalan() <= 0) {
      duvarli.add(h.motor);
      const kalanlar = hucreler.filter((x) => x.motor === h.motor && !hucreTamam(x.motor, x.id));
      const d = { duvar: true, motor: h.motor, duvar_dk: duvarDk(h.motor), gecen_dk: Math.round((Date.now() - motorBasi.get(h.motor)) / 60_000), son_hucre: h.id, olculmeyen: kalanlar.length, cikis: r.status, sinyal: r.signal, surum: SURUM, kulvar: KULVAR };
      fs.appendFileSync(hamDosya(h.motor), `${JSON.stringify(d)}\n`);
      say({ asama: 'duvar', ...d });
      continue;
    }
    if (!hucreTamam(h.motor, h.id)) {
      fs.appendFileSync(hamDosya(h.motor), `${JSON.stringify({ hucre: h.id, kol: 'ana', gecti: false, sebepler: ['prob_dustu'], cikis: r.status, sinyal: r.signal, surum: SURUM, kulvar: KULVAR })}\n`);
    }
    say({ asama: 'hucre', hucre: h.id, sn: Math.round((Date.now() - t0) / 1000), cikis: r.status });
  }
}

/** Duvar: katalogdaki değer; TM_DUVAR_DK yalnız KISALTIR (iş zaman aşımının altına inmek ya da kontrol kolu için). */
function duvarDk(motor) {
  const k = K.MOTOR_DUVAR_DK[motor] || 60;
  const e = Number(process.env.TM_DUVAR_DK);
  return e > 0 ? Math.min(k, e) : k;
}

// ── yerel yakalayıcı: gerçek CLI'nin modele sandığı yer ──
function govdeAc(buf, kodlama) {
  const k = String(kodlama || '').toLowerCase();
  if (k === 'gzip') return zlib.gunzipSync(buf);
  if (k === 'br') return zlib.brotliDecompressSync(buf);
  if (k === 'deflate') return zlib.inflateSync(buf);
  if (k === 'zstd') return zlib.zstdDecompressSync(buf);
  return buf;
}
function yakalayici() {
  const got = [];
  // Aynı metinle biten istek iki şey olabilir: yeniden deneme (kullanıcı turu sayısı aynı) ya da aynı mesajın
  // İKİNCİ turu (sayı arttı). İkincisi gerçek çift mesajdır, deftere girmeli (#taban pozitif kontrolü).
  const turSayisi = new Map();
  // Teşhis: oracle boş kaldığında "mesaj gitmedi" ile "yakalayıcı okuyamadı" ayrılabilsin.
  const iz = [];
  const srv = http.createServer((req, res) => {
    const parts = [];
    req.on('data', (c) => parts.push(c));
    req.on('end', () => {
      const kayit = { yol: req.url, kodlama: req.headers['content-encoding'] || null, bayt: 0 };
      try {
        const ham = Buffer.concat(parts);
        kayit.bayt = ham.length;
        const j = JSON.parse(govdeAc(ham, kayit.kodlama).toString('utf8'));
        const list = Array.isArray(j.messages) ? j.messages : Array.isArray(j.input) ? j.input : [];
        const ms = list.filter((m) => m && m.role === 'user');
        kayit.liste = list.length; kayit.user = ms.length; kayit.sn = Math.round(process.uptime() * 10) / 10;
        kayit.ogeler = list.map((m) => {
          const c = m && m.content;
          const t = typeof c === 'string' ? c : Array.isArray(c) ? c.map((x) => (x && x.text) || '').join('') : '';
          return `${(m && (m.role || m.type)) || '?'}:${Buffer.byteLength(t, 'utf8')}:${t.slice(0, 24).replace(/\s+/g, ' ')}`;
        });
        const last = ms[ms.length - 1];
        if (last) {
          const c = last.content;
          const t = typeof c === 'string' ? c : Array.isArray(c) ? c.map((x) => (x && x.text) || '').join('') : '';
          kayit.son_bayt = Buffer.byteLength(t || '', 'utf8');
          const once = turSayisi.get(t) || 0;
          if (t && (got[got.length - 1] !== t || ms.length > once)) got.push(t);
          if (t) turSayisi.set(t, Math.max(once, ms.length));
        }
      } catch (e) { kayit.hata = String(e && e.message).slice(0, 120); }
      iz.push(kayit);
      res.writeHead(400, { 'content-type': 'application/json' });
      res.end('{"error":{"message":"tm probe","type":"invalid_request_error"}}');
    });
  });
  srv.on('upgrade', (req, sock) => { iz.push({ yol: req.url, upgrade: req.headers.upgrade || true, sn: Math.round(process.uptime() * 10) / 10 }); sock.destroy(); });
  return new Promise((r) => srv.listen(0, '127.0.0.1', () => r({ got, iz, port: srv.address().port, stop: () => srv.close() })));
}

function nodeYolu() {
  const r = cp.spawnSync('where', ['node'], { encoding: 'utf8' });
  const y = String(r.stdout || '').split(/\r?\n/).map((x) => x.trim()).find((x) => /\.exe$/i.test(x));
  if (!y) throw new Error('sahte TUI için node bulunamadı');
  return y;
}

function evAc(tag) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), `tm-${tag}-`));
  const work = path.join(home, 'work');
  fs.mkdirSync(work);
  return { home, work };
}
function ortam(home, binDir, extra) {
  const env = { ...process.env };
  for (const k of Object.keys(env)) if (/^(GITHUB_|ACTIONS_|RUNNER_|TM_|ELECTRON_RUN_AS_NODE)/.test(k)) delete env[k];
  for (const k of ['OPENAI_API_KEY', 'CODEX_API_KEY', 'OPENAI_BASE_URL', 'ANTHROPIC_AUTH_TOKEN']) delete env[k];
  // MATRIS-OC-HAZIR-01: ubuntu koşucusu XDG_CONFIG_HOME'u ortak ~/.config'e kurar; sızarsa opencode taze HOME yerine
  // koşucunun ortak dizinini kullanır (hücreler arası sızıntı, ilk pane'de kurulum). Her pane taze bir müşteri evi olmalı.
  for (const k of ['XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_CACHE_HOME', 'XDG_STATE_HOME']) delete env[k];
  if (binDir) env.PATH = `${binDir}${path.delimiter}${env.PATH || env.Path || ''}`;
  if (IS_WIN) { env.Path = env.PATH; env.USERPROFILE = home; } else env.HOME = home;
  env.AGENTDESK_HOME = path.join(home, '.agentdesk');
  return { ...env, ...extra };
}
function dolas(dir, out = []) {
  let ents = []; try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { return out; }
  for (const e of ents) { const p = path.join(dir, e.name); if (e.isDirectory()) dolas(p, out); else out.push(p); }
  return out;
}
function jsonl(file) {
  const r = []; let body = ''; try { body = fs.readFileSync(file, 'utf8'); } catch { return r; }
  for (const l of body.split('\n')) { if (!l.trim()) continue; try { r.push(JSON.parse(l)); } catch { /* yarım satır */ } }
  return r;
}

const GERCEK = {
  codex: {
    kur(cap) {
      const h = evAc('cx');
      h.codexHome = path.join(h.home, '.codex'); fs.mkdirSync(h.codexHome);
      fs.writeFileSync(path.join(h.codexHome, 'auth.json'), JSON.stringify({ OPENAI_API_KEY: 'sk-probe-not-a-real-key' }));
      fs.writeFileSync(path.join(h.codexHome, 'config.toml'), [
        'check_for_update_on_startup = false', 'model = "tm-m"', 'model_provider = "tm"', '',
        '[model_providers.tm]', 'name = "tm"', `base_url = "http://127.0.0.1:${cap.port}/v1"`, 'wire_api = "responses"',
        'requires_openai_auth = false', 'stream_max_retries = 0', 'request_max_retries = 0', '',
        `[projects.${JSON.stringify(h.work)}]`, 'trust_level = "trusted"', '',
      ].join('\n'));
      h.env = ortam(h.home, BIN.codex, { CODEX_HOME: h.codexHome });
      return h;
    },
    // Codex başlık üretimi için ek istek atar: motorun kendi metni, teslim değil.
    defter: (h, cap) => cap.got.filter((t) => !/^Generate a concise, single-line task title/.test(t)),
    hazir: /Ask Codex|›\s/, mesgul: /esc to interrupt/, sessiz: 4000,
  },
  claude: {
    kur(cap) {
      const h = evAc('cl');
      fs.writeFileSync(path.join(h.home, '.claude.json'), JSON.stringify({ hasCompletedOnboarding: true, theme: 'dark', customApiKeyResponses: { approved: [SAHTE_ANAHTAR.slice(-20)], rejected: [] } }));
      h.env = ortam(h.home, BIN.claude, { ANTHROPIC_API_KEY: SAHTE_ANAHTAR, ANTHROPIC_BASE_URL: `http://127.0.0.1:${cap.port}`, DISABLE_AUTOUPDATER: '1' });
      return h;
    },
    defter: (h) => dolas(path.join(h.home, '.claude', 'projects')).filter((f) => f.endsWith('.jsonl')).flatMap((f) => jsonl(f))
      .filter((e) => e.type === 'user' && e.message && !e.isMeta && !e.toolUseResult).map((e) => {
        const c = e.message.content;
        return typeof c === 'string' ? c : Array.isArray(c) ? c.filter((x) => x && x.type === 'text').map((x) => x.text).join('') : '';
      }).filter(Boolean),
    hazir: /^\s*[❯>]|Try "|for shortcuts|bypass permissions/m, mesgul: /esc to interrupt/, sessiz: 3000,
  },
  opencode: {
    kur(cap) {
      const h = evAc('oc');
      // MATRIS-OC-HAZIR-01: ürünün pane eklentisi opencode'a ilk açılışta ~/.config/opencode içine
      // @opencode-ai/plugin'i npm ile kurdurur (TUI kurulum bitince çizilir). Müşteride bu bir kez olur; probda her
      // pane taze HOME aldığı için her pane'de yeniden olurdu. Kurulum adımı paketi bir kez kurar (TM_OPENCODE_SABLON),
      // her pane'e kopyalanır: açılış dönen müşterininkiyle aynı, ölçülen yol (oda → teslim → motor) değişmez.
      if (OC_SABLON) {
        const t = Date.now();
        fs.cpSync(OC_SABLON, path.join(h.home, '.config', 'opencode'), { recursive: true });
        h.sablonMs = Date.now() - t;
      }
      h.env = ortam(h.home, BIN.opencode, { OPENCODE_DISABLE_AUTOUPDATE: '1' });
      h.provider = { provider: { tm: { npm: '@ai-sdk/openai-compatible', name: 'tm', options: { baseURL: `http://127.0.0.1:${cap.port}/v1`, apiKey: 'x' }, models: { m: { name: 'm' } } } }, model: 'tm/m' };
      return h;
    },
    defter: (h, cap) => cap.got.slice(),
    hazir: /Ask anything|ctrl\+p|tab\s+agents?|ctrl\+x/i, mesgul: /esc interrupt|esc to interrupt/, sessiz: 4000,
  },
};

/** Hazır beklemesi: katalog.HAZIR_BEKLEME_SN (motor başına). TM_HAZIR_SN yalnız ölçüm/kontrol kolu içindir. */
function hazirBeklemeMs(motor) {
  const e = Number(process.env.TM_HAZIR_SN);
  if (e > 0) return e * 1000;
  return (K.HAZIR_BEKLEME_SN[motor] || K.HAZIR_BEKLEME_SN.varsayilan) * 1000;
}
const yolMaskele = (s) => String(s).replace(/(?:[A-Za-z]:|~)\\[^\s"\x1b]*/g, '<yol>').replace(/\/(Users|home|private|var|tmp)\/[^\s"\x1b]*/g, '<yol>');
/** HOME altındaki iz: ilk üç dizin düzeyi başına dosya sayısı + bayt; node_modules ayrıca sayılır. */
function evOzet(home) {
  const grup = new Map(); let nm = 0; let n = 0;
  for (const f of dolas(home)) {
    if (++n > 20000) break;
    const rel = path.relative(home, f).split(path.sep);
    if (rel.includes('node_modules')) nm += 1;
    const k = rel.slice(0, Math.min(3, rel.length - 1)).join('/') || '.';
    let b = 0; try { b = fs.statSync(f).size; } catch { /* */ }
    const g = grup.get(k) || [0, 0]; g[0] += 1; g[1] += b; grup.set(k, g);
  }
  return { node_modules_dosya: nm, dizin: [...grup].sort((x, y) => y[1][1] - x[1][1]).slice(0, 12).map(([k, [c, b]]) => `${k}:${c}/${Math.round(b / 1024)}K`) };
}

async function bekle(fn, ms, step = 250) {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (fn()) return true; await sleep(step); }
  return !!fn();
}

async function cocuk(hucreId) {
  const [motor, giris, mesaj] = hucreId.split('|');
  const app = (rel) => require(path.join(EL, rel));
  const pty = app('node_modules/node-pty');
  const paneScreen = app('paneScreen.cjs');
  const { deliverPrompt } = app('deliverPrompt.cjs');
  const { createAgentxDeliver } = app('agentxDeliver.cjs');
  const { ghostContextOf, composerDiag } = app('leaderComposer.cjs');
  const room = app('officeRoom.cjs');
  const deliveryCard = app('deliveryCard.cjs');
  let winInput = null;
  try { winInput = app('platform/winConsoleInput.cjs'); } catch { /* eski sürümde yok */ }
  const treeKill = (() => { try { return app('platform/ptyTreeKill.cjs'); } catch { return null; } })();
  const conptyKarar = (() => { try { return app('platform/conptyOption.cjs'); } catch { return null; } })();

  const G = K.GIRISLER[giris];
  const M = K.MESAJLAR[mesaj];
  const agentId = G.rol === 'lider' ? 'tm-lider' : 'tm-ayse';
  const DEPT = 'cekirdek';
  const ROSTER = [
    { id: 'tm-lider', match: 'lider', label: 'Lider', department: DEPT, role: 'lead' },
    { id: 'tm-ayse', match: 'ayşe', label: 'Ayşe', department: DEPT, role: 'Frontend' },
  ];
  const LEDGER = [{
    delegationId: 'd1', subtaskId: 's1', agentId: 'tm-ayse', jobId: 'TM-1', taskCode: 'TM-1',
    evidencePath: '/is/docs/agent-results/TM-1-ayse.md', status: 'done',
    dispatchedAt: Date.now() - 120_000, settledAt: Date.now() - 60_000, verification: { durum: 'dogrulandi' }, workTree: { path: '/is' },
  }];

  const cap = await yakalayici();
  const SAHTE = motor === 'antigravity';
  let defter;
  function paneAc() {
    let h; let file; let argv; let env;
    if (SAHTE) {
      h = evAc('sahte');
      h.log = path.join(h.home, 'tui.jsonl');
      fs.writeFileSync(h.log, '');
      // AgentSpace.exe Windows'ta GUI uygulaması: konsola bağlanmaz, stdin TTY olmaz. Sahte TUI gerçek node ile.
      file = IS_WIN && process.versions.electron ? nodeYolu() : process.execPath;
      argv = [path.join(__dirname, 'sahteTui.cjs'), h.log];
      env = { ...process.env };
      delete env.TM_COCUK;
      if (process.versions.electron) env.ELECTRON_RUN_AS_NODE = '1';
      defter = () => jsonl(h.log).filter((e) => typeof e.mesaj === 'string').map((e) => e.mesaj);
    } else {
      const def = GERCEK[motor];
      const agentRunner = app('agentRunner.js');
      const engineInstall = app('engineInstall.cjs');
      h = def.kur(cap);
      const saved = ['USERPROFILE', 'HOME', 'AGENTDESK_HOME'].map((k) => [k, process.env[k]]);
      Object.assign(process.env, { USERPROFILE: h.home, HOME: h.home, AGENTDESK_HOME: path.join(h.home, '.agentdesk') });
      let plan;
      try {
        plan = agentRunner.buildSpawn({ command: motor, agentId, cwd: h.work, disallowSubagent: true }, h.env, EL, {});
        if (plan && plan.trust && plan.trust.pending) agentRunner.ensureEngineTrusted(plan.key, plan.cwd, plan.env);
      } finally { for (const [k, v] of saved) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } }
      const bin = engineInstall.resolveBinary(plan.file, plan.env);
      if (!bin) throw new Error(`${motor} ikilisi yok`);
      const target = IS_WIN ? (() => { const t = engineInstall.execArgs(bin, plan.argv); return { file: t.file, argv: t.commandLine || t.argv }; })() : { file: bin, argv: plan.argv };
      file = target.file; argv = target.argv;
      env = { ...plan.env, ...(motor === 'codex' ? { CODEX_HOME: h.codexHome } : {}) };
      if (h.provider) {
        let cfg = {}; try { cfg = JSON.parse(env.OPENCODE_CONFIG_CONTENT || '{}'); } catch { /* */ }
        env.OPENCODE_CONFIG_CONTENT = JSON.stringify({ ...cfg, ...h.provider });
      }
      defter = () => def.defter(h, cap);
      // #taban: ürün kimliği konuşma turu olarak gönderiyorsa (codex pozisyonel) metin planın son argümanıdır.
      // identityTurn alanı olmayan eski sürümde kayıt defterinin taşıyıcı türü okunur. Brifing atımda sayılmaz.
      const son = Array.isArray(plan.argv) ? plan.argv[plan.argv.length - 1] : null;
      const tur = plan.identityTurn !== undefined ? plan.identityTurn === true
        : (() => { try { return app('engineRegistry.cjs').getEngine(motor).identity.kind === 'positional'; } catch { return false; } })();
      h.brifing = tur && typeof son === 'string' && son.trim() && !son.startsWith('-') ? son : null;
    }
    const paneBasi = defter().length;
    // main.js spawnPty ile aynı: dll kararı ürünün, prod kanalı ve motor adıyla. Prob kendi seçerse düzeltilmiş sürüm yine kırmızı çıkar.
    const taban = { name: 'xterm-256color', cols: COLS, rows: ROWS, cwd: h.work, env, ...(IS_WIN ? { useConpty: true } : {}) };
    const dll = conptyKarar ? conptyKarar.conptyDllVerdict({ channel: 'prod', engine: SAHTE ? 'antigravity' : motor }) : { options: {}, reason: 'modul_yok' };
    let conpty = dll.reason;
    const child = conptyKarar
      ? conptyKarar.spawnWithConptyFallback(pty.spawn, file, argv, taban, dll.options, () => { conpty = 'dll_dustu'; })
      : pty.spawn(file, argv, taban);
    const screen = paneScreen.createPaneScreen({ cols: COLS, rows: ROWS, scrollback: 500 });
    const p = { h, child, screen, conpty, cikis: null, bytes: 0, lastDataAt: 0, entry: {}, paneBasi, t0: Date.now(), ilkBaytMs: null, acilisIz: '', sonHam: '', kayit: '' };
    child.onData((d) => {
      p.bytes += d.length; p.lastDataAt = Date.now();
      if (p.ilkBaytMs === null) p.ilkBaytMs = p.lastDataAt - p.t0;
      if (p.acilisIz.length < 16000) p.acilisIz += d;
      if (p.hamIz != null && p.hamIz.length < 60000) p.hamIz += d;
      p.sonHam = (p.sonHam + d).slice(-3000); // AS-6405: hamIz 60 KB'de durur; kırmızı satırın son baytı bu kuyruktan
      if (p.kayit.length < VT_KAYIT_TAVAN) p.kayit += d; // AS-6405: pane'in TAM akışı (kırmızıda .raw.vt fikstürü)
      try { screen.write(d); } catch { /* */ }
    });
    child.onExit((e) => { p.cikis = e.exitCode; });
    // main.js:6341 ile aynı: motor Windows'ta yazma kodlayıcısını taşır.
    if (winInput) winInput.wrapWrite(child, { engine: SAHTE ? 'antigravity' : motor, platform: process.platform });
    return p;
  }
  function paneKapat(p) {
    if (!p) return;
    // Kendiliğinden kapanmış ConPTY'yi yeniden öldürmek node-pty'yi 0xC0000374 ile düşürür: satır yazılamaz, hüküm kaybolur.
    if (p.cikis !== null) return;
    try { if (treeKill) treeKill.killPaneTreesSync([p.child]); } catch { /* */ }
    try { p.child.kill(); } catch { /* */ }
    try { p.screen.dispose(); } catch { /* */ }
  }
  const canli = (p) => p.screen.liveLines().join('\n');
  const kutu = (p) => p.screen.composerLines().join('\n');
  async function hazirla(p) {
    if (SAHTE) { await bekle(() => /ctrl\+x/.test(canli(p)) || p.cikis !== null, 8000, 50); await sleep(300); return p.cikis === null; }
    const def = GERCEK[motor];
    const beklemeMs = hazirBeklemeMs(motor);
    const ok = await bekle(() => def.hazir.test(canli(p)) || p.cikis !== null, beklemeMs, 400);
    const hazirMs = ok && p.cikis === null ? Date.now() - p.t0 : null;
    await bekle(() => def.mesgul.test(canli(p)) || p.cikis !== null, 6000, 250);
    await sessiz(p);
    const hazir = ok && p.cikis === null;
    // MATRIS-OC-HAZIR-01: TUI ilk çizim süresi + HOME'da açılışın bıraktığı iz (npm kurulumu var mı) her açılışta.
    console.error(`TM-HAZIR ${JSON.stringify({ motor, kulvar: KULVAR, hazir, hazir_ms: hazirMs, ilk_bayt_ms: p.ilkBaytMs, bekleme_ms: beklemeMs, sablon_ms: p.h.sablonMs ?? null, bayt: p.bytes, cikis: p.cikis, ev: evOzet(p.h.home) })}`);
    // Teşhis: motor neden hazır olmadı? Ekran yalnız CLI'nin kendi yazısı; yollar maskeli. Ham açılış baytı kaçışlı.
    if (!hazir) console.error(`TM-TANI ${JSON.stringify({ hazir: ok, cikis: p.cikis, bayt: p.bytes, ekran: p.screen.liveLines().filter((l) => l.trim()).slice(-14).map((l) => l.trimEnd().slice(0, 110)).join(' ¦ ').replace(/(?:[A-Za-z]:|~)\\[^\s]*/g, '<yol>'), ham_bas: yolMaskele(p.acilisIz.slice(0, 2500)), ham_son: yolMaskele(p.acilisIz.slice(-1500)) })}`);
    return hazir;
  }
  async function sessiz(p, ms = 60_000) {
    if (SAHTE) return;
    const def = GERCEK[motor];
    let since = 0;
    await bekle(() => {
      if (p.cikis !== null) return true;
      if (def.mesgul.test(p.screen.liveLines().slice(-10).join('\n'))) { since = 0; return false; }
      if (!since) since = Date.now();
      return Date.now() - since > def.sessiz;
    }, ms, 400);
  }

  // Bir gönderim: oda + teslim zinciri o atım için kurulur (defter boş, açık soru temiz).
  // Teşhis: motorun kendi kaydı kırmızı satırda dursun (oturum defteri + günlük sonu; yalnız prob metni taşır).
  function motorIzi(p) {
    if (!p.h || !p.h.codexHome) return null;
    const dosyalar = dolas(p.h.codexHome).filter((f) => /\.(jsonl|log)$/.test(f));
    return dosyalar.slice(-6).map((f) => {
      let m = ''; try { m = fs.readFileSync(f, 'utf8'); } catch { /* */ }
      return { dosya: path.basename(f).slice(0, 40), bayt: m.length, son: m.slice(-700).replace(/[A-Za-z]:\\[^\s"]*/g, '<yol>') };
    });
  }

  // TESLIM-OC-KUYRUK-01 (AS-6405): kırmızı satırda ürünün KENDİ hükmü — makbuz hangi nedenle beklediğini, kutu
  // okuyucusu ekranı nasıl okuduğunu (dal + satır) ve son ham baytı (kaçışlar korunur) taşır. "kuyrukta" makbuzu
  // bir daha nedensiz kalmasın; çizim kayması (kutu çapası yok) ham akıştan okunabilsin. Hükme girmez.
  function urunTeshis(p, makbuzlar) {
    let kutuTeshis = null;
    try { if (composerDiag) { const d = composerDiag(kutu(p), { ignoreRunning: true }); kutuTeshis = { verdict: d.verdict, branch: d.branch, row: yolMaskele(d.row || '').slice(0, 110) }; } } catch { /* eski sürümde yok */ }
    const son = makbuzlar.length ? makbuzlar[makbuzlar.length - 1] : null;
    return {
      makbuz_sira: makbuzlar.map((m) => `${m.state}${m.reason ? ` (${m.reason})` : ''}`).slice(-12),
      makbuz_iz: son && Array.isArray(son.verdictTrail) ? son.verdictTrail.slice(-8).map((x) => yolMaskele(String(x)).slice(0, 200)) : null,
      kutu_teshis: kutuTeshis,
      // Ekranın ALT 8 satırı boşlar dahil (ekran alanı boşları süzer) + imleç: kutu çapası çizildi mi, kare yarım mı?
      ekran_alt: (() => { try { return p.screen.liveLines().slice(-8).map((l) => yolMaskele(l.trimEnd()).slice(0, 110)); } catch { return null; } })(),
      imlec: (() => { try { const b = p.screen.term.buffer.active; return { x: b.cursorX, y: b.cursorY, baseY: b.baseY, viewportY: b.viewportY, satir: b.length }; } catch { return null; } })(),
      ham_kacisli_son: yolMaskele(JSON.stringify(p.sonHam || '')),
    };
  }
  // Teşhis: ilk yazımdan sonra motorun ürettiği ham çıktı; denetim dizileri açılmış, görünür metin kesilmiş.
  function hamOzet(p) {
    const h = p.hamIz || '';
    const metin = h.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, (m) => (/[ABCDHJKfGdr]$/.test(m) ? '~' : '')).replace(/\x1b\][^\x07\x1b]*(\x07|\x1b\\)/g, '').replace(/[\x00-\x08\x0b-\x1f\x7f]/g, '').replace(/~+/g, '~').replace(/[A-Za-z]:\\[^\s~]*/g, '<yol>');
    return { bayt: h.length, bas: metin.slice(0, 1500), son: metin.slice(-800) };
  }
  async function atim(p, kol, sabotaj) {
    const ev = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-oda-'));
    const onceki = defter().length;
    const atimBasi = Math.round(process.uptime() * 10) / 10;
    const yazilan = [];
    const anlik = [];
    let enterYutuldu = 0;
    const entry = p.entry;
    const dio = {
      readPaneBuffer: () => kutu(p),
      writePane: (_id, data) => {
        let d = data;
        if (sabotaj === 'bayt' && typeof d === 'string' && d.length > 1 && /[^\r\n]/.test(d)) {
          // Pozitif kontrol: görünür metnin ORTASINDAN tek karakter düşür. Yakalanmazsa hücre kanıt değildir.
          const i = Math.floor(d.length / 2);
          d = d.slice(0, i) + d.slice(i + 1);
        }
        if (sabotaj === 'enter' && typeof d === 'string' && /^\r+$/.test(d)) { enterYutuldu += 1; return true; }
        if (typeof d === 'string' && /[^\r\n]/.test(d)) { entry.lastMachineTextAt = Date.now(); entry.lastMachineText = d; }
        yazilan.push(typeof d === 'string' ? d.length : 0);
        if (p.hamIz == null) p.hamIz = '';
        if (ISARET_SIL && typeof d === 'string') d = d.split('\x1b[200~').join('').split('\x1b[201~').join('');
        p.child.write(d);
        // Teşhis: yazımdan sonra kutu ne gösterdi? Mesajın nerede kaybolduğu kırmızı satırda okunsun.
        for (const ms of [300, 2000]) {
          setTimeout(() => {
            try { anlik.push({ yazim: yazilan.length, ms, bayt: p.bytes, ekran: p.screen.liveLines().filter((l) => l.trim()).slice(-7).map((l) => l.trimEnd().slice(0, 90)).join(' ¦ ').replace(/(?:[A-Za-z]:|~)\\[^\s]*/g, '<yol>') }); } catch { /* */ }
          }, ms);
        }
        return true;
      },
      sleep,
      now: () => Date.now(),
      ...(TESLIM_PLATFORM ? { platform: () => TESLIM_PLATFORM } : {}),
      livePaneCount: () => 1,
      bracketedPasteMode: () => { try { return p.screen.term.modes.bracketedPasteMode === true; } catch { return null; } },
      log: () => {},
    };
    const makbuzlar = [];
    const agentx = createAgentxDeliver({
      listPanes: () => [{ paneId: 'pane-1', agentId, department: DEPT, bytes: p.bytes, buffer: kutu(p), lastDataAt: p.lastDataAt }],
      readPaneBuffer: () => kutu(p),
      deliver: (paneId, text, opts) => deliverPrompt(paneId, text, opts, dio),
      paneEngine: () => (SAHTE ? 'antigravity' : motor),
      transcriptHas: () => null,
      ghostContext: () => ghostContextOf(entry),
      emit: (r) => makbuzlar.push(r),
      sleep,
      now: () => Date.now(),
      log: () => {},
    });
    let gonderilen = null;
    let sonIstek = null;
    if (M.acikSoru) {
      room.saveState({
        version: room.STORE_VERSION,
        messages: [{ id: 'q1', at: Date.now() - 5000, who: room.WHO.AGENT, agentId, team: DEPT, text: M.acikSoru, kind: 'question', awaiting: true }],
      }, ev);
    }
    const oda = room.createOfficeRoom({
      homedir: ev,
      listPanes: () => [{ paneId: 'pane-1', agentId, exited: false, department: DEPT }],
      readPaneScreen: () => canli(p),
      deliver: (req) => { gonderilen = req.text; sonIstek = req; return agentx.deliverConfirmed(req); },
      ledger: () => LEDGER,
      config: { replyPollMs: 500, replyBudgetMs: 1000 },
      sleep,
      log: () => {},
    });
    const t0 = Date.now();
    const istek = {
      text: G.metin(M.govde),
      ...(G.kaynak ? { source: G.kaynak } : {}),
      ctx: G.kaynak === 'mobile' ? { aliases: ROSTER, activeDepartment: DEPT } : { aliases: ROSTER, departments: [{ id: DEPT, label: 'Çekirdek' }], activeDepartment: DEPT },
      bossLabel: 'Patron',
      ...(G.duzeltme ? { revision: { deliveryId: deliveryCard.listDeliveries({ records: LEDGER, messages: [] })[0].deliveryId } } : {}),
    };
    let sonuc = null; let hata = null;
    try { sonuc = await oda.say(istek); } catch (e) { hata = String(e && e.message).slice(0, 200); }
    const brifing = p.h && p.h.brifing ? p.h.brifing : null;
    const ayir = () => K.alinanAyir({ hepsi: defter(), onceki, paneBasi: p.paneBasi, brifing });
    // Brifing sayılmaz: bekleme de brifing DIŞINDA bir mesaj iner inmez biter.
    if (gonderilen) await bekle(() => ayir().alinan.length > 0, sabotaj === 'enter' ? 8000 : 25_000, 300);
    // Çift kol (pozitif kontrol): ilk kopya yakalayıcıya İNDİKTEN sonra aynı istek ürünün teslim yolundan
    // (agentx.deliverConfirmed → deliverPrompt) bir kez daha gider; motor iki ayrı kullanıcı turu alır.
    // Kopya açılış penceresinde yazılırsa codex ikisini tek kutuda birleştirir: o "iki tur" değil, bayt farkıdır
    // (47524719891: 6955 = 3477×2+1). Bu yüzden ilk tur bitmeden ikinci teslim yapılmaz.
    if (sabotaj === 'cift' && sonIstek && ayir().alinan.length > 0) {
      await sleep(3000);
      try { await agentx.deliverConfirmed(sonIstek); } catch { /* teslim reddi de ölçümdür: kopya inmezse kol kırmızı vermez */ }
      await bekle(() => ayir().alinan.length > 1, 25_000, 300);
    }
    await sleep(SAHTE ? 300 : 1500);
    const ayrim = ayir();
    const alinan = ayrim.alinan;
    const hukum = K.atimHukmu({ govde: M.govde, gonderilen, alinan, brifing: ayrim.brifing });
    const makbuz = makbuzlar.length ? makbuzlar[makbuzlar.length - 1] : null;
    const satir = {
      surum: SURUM, kulvar: KULVAR, hucre: hucreId, motor, giris, mesaj, rol: G.rol, kol, sabotaj: sabotaj || null,
      ...hukum,
      urun: { ok: sonuc ? sonuc.ok === true : null, tur: sonuc ? sonuc.kind || null : null, makbuz: makbuz && makbuz.state, hata },
      yazim: yazilan, enter_yutuldu: enterYutuldu, sn: Math.round((Date.now() - t0) / 100) / 10,
      gonderilen_sha: gonderilen == null ? null : sha(K.normal(gonderilen)),
      alinan_sha: alinan.map((a) => sha(K.normal(a))),
      kutu_sonra: kutu(p).split('\n').filter((l) => l.trim()).slice(-3).join(' | ').slice(0, 200).replace(/(?:[A-Za-z]:|~)\\[^\s]*/g, '<yol>'),
      conpty: p.conpty,
      // Ham bayt: yalnız sabit prob metni taşır, kişisel veri yok.
      gonderilen, alinan,
      ...(brifing ? { brifing: { ...ayrim.brifing, bayt: Buffer.byteLength(brifing, 'utf8') } } : {}),
      ...(hukum.gecti ? {} : { atim_basi_sn: atimBasi, onceki, anlik, yakalayici: cap.iz.slice(-6), motor_izi: motorIzi(p), ham_cikti: hamOzet(p), ...urunTeshis(p, makbuzlar) }),
      ...(hukum.gecti ? {} : { ekran: p.screen.liveLines().filter((l) => l.trim()).slice(-12).map((l) => l.trimEnd().slice(0, 110)).join(' ¦ ').replace(/(?:[A-Za-z]:|~)\\[^\s]*/g, '<yol>').replace(/\/(Users|home|private|var|tmp)\/[^\s]*/g, '<yol>') }),
    };
    if (!hukum.gecti && kol === 'ana' && vtKayitSayisi < VT_KAYIT_ADET && p.kayit) {
      vtKayitSayisi += 1;
      const ad = `vt-${KULVAR}-${SURUM}-${motor}-${hucreId.replace(/[^\w-]+/g, '_')}-${vtKayitSayisi}.raw.vt`;
      try { fs.writeFileSync(path.join(OUT, ad), p.kayit, 'utf8'); satir.vt_kayit = { dosya: ad, bayt: p.kayit.length, sutun: COLS, satir: ROWS }; } catch { /* teşhis best-effort */ }
    }
    fs.appendFileSync(hamDosya(motor), `${JSON.stringify(satir)}\n`);
    try { oda.stop(); } catch { /* */ }
    // murat-win'de toplu silme yok: TMP = RUNNER_TEMP, iş bitince koşucu kendi temizler.
    if (KULVAR !== 'murat-win') { try { fs.rmSync(ev, { recursive: true, force: true, maxRetries: 3 }); } catch { /* */ } }
    return hukum;
  }

  const onceki = hucreDefteri(motor, hucreId);
  if (hucreTamam(motor, hucreId)) process.exit(0);
  const anaBitti = onceki.filter((x) => x.kol === 'ana').length;
  let pane = paneAc();
  let acildi = await hazirla(pane);
  // Bu süreçte pane'e henüz atım yapılmadıysa zaten temizdir: kapatıp açmak Windows'ta süreci düşürür ve sürdürülen
  // çocuk sabotaj atımına hiç ulaşamaz (koşu 41881153221).
  let taze = true;
  const yeniden = async () => { paneKapat(pane); await sleep(500); pane = paneAc(); acildi = await hazirla(pane); taze = true; };
  let kirmizi = anaKirmizi(onceki);
  for (let i = anaBitti; i < TEKRAR && kirmizi < KIRMIZI_TAVAN; i++) {
    if (!acildi || pane.cikis !== null) await yeniden();
    if (!acildi) {
      fs.appendFileSync(hamDosya(motor), `${JSON.stringify({ surum: SURUM, kulvar: KULVAR, hucre: hucreId, motor, giris, mesaj, kol: 'ana', gecti: false, sebepler: ['motor_acilmadi'], cikis: pane.cikis, ekran: canli(pane).slice(-400) })}\n`);
      break;
    }
    taze = false;
    const hk = await atim(pane, 'ana', null);
    await sessiz(pane);
    // Geçmeyen atımın kutuda bıraktığı metin sonrakini kirletmesin: temiz pane ile sür.
    if (!hk.gecti) { kirmizi += 1; await yeniden(); }
  }
  if (POZITIF && acildi) {
    for (const sabotaj of SABOTAJLAR) {
      if (onceki.some((x) => x.kol === 'pozitif' && x.sabotaj === sabotaj)) continue;
      if (!taze) await yeniden();
      if (!acildi) break;
      taze = false;
      await atim(pane, 'pozitif', sabotaj);
    }
  }
  paneKapat(pane);
  cap.stop();
  await sleep(200);
  process.exit(0);
}

if (require.main === module) {
  process.on('unhandledRejection', (e) => { console.error(e); process.exit(3); });
  if (process.env.TM_COCUK) cocuk(process.env.TM_COCUK).catch((e) => { console.error(e); process.exit(3); });
  else surucu();
}
// Birim testi için: gerçek yakalayıcı (pozitif kontrol aynı HTTP yolundan geçer).
module.exports = { yakalayici, ortam };
