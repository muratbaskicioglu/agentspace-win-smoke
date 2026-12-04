'use strict';
// Engine-path probe for the INSTALLED AgentSpace app.
//
// Runs with the app's own binary in Node mode (ELECTRON_RUN_AS_NODE=1) and loads the
// app's OWN modules from resources/app.asar, so what is measured is the shipped code,
// not a copy of it. No account, no login, no secrets: engines run with a throwaway
// home and a fake API key; nothing is sent to a model (the fake key is rejected).
//
//   AgentSpace.exe engineProbe.cjs --app <dir with agentRunner.js> --out <dir>
//     [--codex <label>=<bin dir>,...] [--opencode <label>=<bin dir>,...] [--only a,b]
//
// Scenarios (each prints one OK/FAIL line and writes <out>/<id>.json):
//   tree      pane closed with node-pty kill() (control) vs the app's tree kill
//   storm     engine that dies at startup, real exit codes fed to the app's spawn fuse
//   chars     which characters reach a raw-mode TUI through the pty (no engine involved)
//   codex     real Codex TUI: empty input box read by the app's reader, then typed text
//             (written through the app's own pane writer when the build has one), then the same
//             symbols as Win32-input-mode key records (technique arms w32keys-typed / w32keys-long)
//   opencode  real OpenCode pane with the app's own argv/env: alive after 25 s? leftovers?
//   claude    real Claude Code pane built like the app's main process: alive? what did it print?
//             resume-missing: a resume of a session that is not on disk must end in the app's own
//             dead-session reading + a live fresh pane (main.js fallback), never on the trust dialog
//   ocreader  idle OpenCode input box (wide + narrow): what does the app's own reader say?
//             Also saves the raw pty stream (<id>.raw.vt) and the per-row wrap flags (<id>.wrap.json)
//             so the same screen can be replayed later through the reader.
//   ocdeliver idle NARROW OpenCode pane: does the app's own delivery gate (agentxDeliver.paneStateOf)
//             let a job through, and does the app's own writer (deliverPrompt) put it in the input
//             box? Enter is NOT sent (it would reach a model): the Enter key write is swallowed.
//   cldeliver idle Claude Code pane (fresh / after /model / after a typed line, several widths):
//             does the app's own delivery gate read it idle, and does the app's writer put a job in?
//   clhook    idle Claude Code pane built by the app, with its hooks posting to a local bridge: does
//             each hook event carry the pane id, and does the prompt receipt arrive within 10 s of Enter?
//   agyping   Antigravity sign-in check with a STRICT FAKE agy binary (scripts/fakeAgy.cjs: only the
//             real agy 1.4.12 flags; no account, nothing reaches Google):
//             the app's own engineAuthGate runs its one-shot check, then the app's own status row
//             (decorateStatus) is read. Measured: exactly one check per click, the reason class,
//             the engine's own line with the home folder / e-mail / token masked (made-up names
//             only), the same row for settings and setup, and "signed in" -> "connected" on success.
//             Every arm is red when the app's check sends a flag the real agy rejects (flag_errors).
//             agyping-strict: control arm, the fake rejects `-o text` and accepts `--output-format text`.
//
// --overlay <dir> --overlay-files a.cjs,b.cjs: load those app modules from <dir> instead of the
// app (used by a private test run to compare a fix with the shipped code; never used here).
'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const cp = require('node:child_process');

const IS_WIN = process.platform === 'win32';
const ARGS = (() => {
  const a = { app: null, out: 'engine-probe', codex: [], opencode: [], claude: [], only: null, overlay: null, overlayFiles: [] };
  const v = process.argv.slice(2);
  for (let i = 0; i < v.length; i++) {
    const k = v[i]; const n = v[i + 1];
    if (k === '--app') { a.app = n; i++; }
    else if (k === '--out') { a.out = n; i++; }
    else if (k === '--codex') { a.codex = parsePairs(n); i++; }
    else if (k === '--opencode') { a.opencode = parsePairs(n); i++; }
    else if (k === '--claude') { a.claude = parsePairs(n); i++; }
    else if (k === '--only') { a.only = n.split(','); i++; }
    else if (k === '--overlay') { a.overlay = n; i++; }
    else if (k === '--overlay-files') { a.overlayFiles = n.split(',').filter(Boolean); i++; }
  }
  return a;
})();
function parsePairs(s) {
  return String(s || '').split(',').filter(Boolean).map((p) => {
    const i = p.indexOf('=');
    return { label: p.slice(0, i), dir: p.slice(i + 1) };
  });
}
if (!ARGS.app) { console.error('--app required'); process.exit(2); }
fs.mkdirSync(ARGS.out, { recursive: true });

// Overlay: the listed modules come from --overlay (their own relative requires resolve there);
// packages such as @xterm/headless still come from the app's node_modules (NODE_PATH).
if (ARGS.overlay) {
  process.env.NODE_PATH = [path.join(ARGS.app, 'node_modules'), process.env.NODE_PATH].filter(Boolean).join(path.delimiter);
  require('node:module')._initPaths();
}
const fromOverlay = (rel) => !!ARGS.overlay && ARGS.overlayFiles.includes(rel);
const app = (rel) => require(path.join(fromOverlay(rel) ? ARGS.overlay : ARGS.app, rel));
const appOpt = (rel) => { try { return app(rel); } catch (e) { return { loadError: String(e && e.message).slice(0, 300) }; } };
const pty = app('node_modules/node-pty');
const treeKill = app('platform/ptyTreeKill.cjs');
const stormGuard = app('spawnStormGuard.cjs');
const paneScreen = app('paneScreen.cjs');
const composer = app('leaderComposer.cjs');
const paste = app('pastePayload.cjs');
const agentRunner = app('agentRunner.js');
const rollout = app('codexRolloutProbe.cjs');
const restartResume = app('restartResume.cjs');
const engineInstall = app('engineInstall.cjs');

// What the app's main process does after buildSpawn: find the binary on the pane's PATH
// and, on Windows, wrap a .cmd shim the way node-pty needs it.
function paneTarget(plan) {
  const bin = engineInstall.resolveBinary(plan.file, plan.env);
  if (!bin) return null;
  if (IS_WIN) { const t = engineInstall.execArgs(bin, plan.argv); return { file: t.file, argv: t.commandLine || t.argv, bin }; }
  return { file: bin, argv: plan.argv, bin };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];
function report(id, pass, metrics) {
  results.push({ id, pass, metrics });
  fs.writeFileSync(path.join(ARGS.out, `${id}.json`), `${JSON.stringify({ id, pass, metrics }, null, 2)}\n`);
  console.log(`${pass ? 'OK  ' : 'FAIL'} ${id} - ${JSON.stringify(metrics).slice(0, 900)}`);
}
// Every scenario gets its own throwaway home: the app's spawn code writes engine
// profiles and plugin files under it, never into the runner's real profile.
function isoHome(tag) {
  const h = fs.mkdtempSync(path.join(os.tmpdir(), `asprobe-${tag}-`));
  return h;
}

// ---------- process table (Windows: CIM; POSIX: ps) ----------
function procTable() {
  if (IS_WIN) {
    const ps = 'Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,Name,@{n="Start";e={$_.CreationDate.ToFileTimeUtc()}} | ConvertTo-Json -Compress';
    const out = cp.execFileSync('powershell.exe', ['-NoProfile', '-Command', ps], { encoding: 'utf8', windowsHide: true, maxBuffer: 64 << 20 });
    return JSON.parse(out).map((p) => ({ pid: p.ProcessId, ppid: p.ParentProcessId, name: p.Name, start: String(p.Start) }));
  }
  const out = cp.execFileSync('ps', ['-axo', 'pid=,ppid=,lstart=,comm='], { encoding: 'utf8' });
  return out.split('\n').filter(Boolean).map((l) => {
    const m = l.trim().match(/^(\d+)\s+(\d+)\s+(\w+\s+\w+\s+\d+\s+[\d:]+\s+\d+)\s+(.*)$/);
    return m ? { pid: +m[1], ppid: +m[2], start: m[3], name: path.basename(m[4]) } : null;
  }).filter(Boolean);
}
// Windows hands out a dead process's pid again, and the dead process's children keep it
// as their ParentProcessId. A pane whose pid was such a reused pid would "adopt" them
// (run 37971756558: csrss, winlogon, dwm, fontdrvhost were listed and reaped, the runner's
// session died). So a child counts only if it started AFTER its parent.
const startNum = (p) => (IS_WIN ? Number(p.start) : Date.parse(p.start));
function descendants(rootPid, table = procTable()) {
  const root = table.find((p) => p.pid === rootPid);
  const born = new Map([[rootPid, root ? startNum(root) : -Infinity]]);
  const out = []; let grew = true;
  while (grew) {
    grew = false;
    for (const p of table) {
      if (!born.has(p.ppid) || born.has(p.pid)) continue;
      const t = startNum(p);
      if (!(t >= born.get(p.ppid))) continue;
      born.set(p.pid, t); out.push(p); grew = true;
    }
  }
  return out;
}
// A process counts as left over only if the SAME pid with the SAME start time still
// exists (Windows hands out freed pids again within seconds).
function stillAlive(list, table = procTable()) {
  const now = new Set(table.map((p) => `${p.pid}@${p.start}`));
  return list.filter((p) => now.has(`${p.pid}@${p.start}`));
}
// Second guard: never kill a system process by mistake, whatever the tree says.
const NEVER_REAP = /^(system|smss|csrss|wininit|winlogon|services|lsass|svchost|dwm|fontdrvhost|explorer|sihost|ctfmon|runtimebroker|launchd|kernel_task|systemd|init)(\.exe)?$/i;
function reap(list) {
  for (const p of list) {
    if (NEVER_REAP.test(p.name)) { console.log(`skip reaping system process ${p.name} (${p.pid})`); continue; }
    try { process.kill(p.pid, 'SIGKILL'); } catch { /* gone */ }
  }
}

const CONPTY_DLL = process.env.PROBE_CONPTY_DLL === '1';
function spawnPane(file, argv, opts = {}) {
  const t = pty.spawn(file, argv, {
    name: 'xterm-256color', cols: opts.cols || 120, rows: opts.rows || 32,
    cwd: opts.cwd || os.tmpdir(), env: opts.env || process.env,
    // PROBE_CONPTY_DLL=1: the conpty.dll bundled with node-pty (new ConPTY, like Windows 11)
    // instead of the one in this Windows; an older Windows then draws like a Windows 11 PC.
    ...(IS_WIN ? { useConpty: true, ...(CONPTY_DLL ? { useConptyDll: true } : {}) } : {}),
  });
  const screen = paneScreen.createPaneScreen({ cols: opts.cols || 120, rows: opts.rows || 32 });
  const rawCap = opts.rawCap || 400000;
  const state = { t, screen, bytes: 0, exit: null, startedAt: Date.now(), raw: '', rawCapped: false };
  t.onData((d) => {
    state.bytes += d.length;
    if (state.raw.length < rawCap) state.raw += d; else state.rawCapped = true;
    try { screen.write(d); } catch { /* reader fault */ }
  });
  t.onExit((e) => { state.exit = { code: e.exitCode, signal: e.signal || 0, ms: Date.now() - state.startedAt }; });
  return state;
}
const composerText = (s) => s.screen.composerLines().join('\n');
const liveText = (s) => s.screen.liveLines().join('\n');
async function waitFor(fn, ms, step = 250) {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (fn()) return true; await sleep(step); }
  return !!fn();
}
// Only the bottom of the screen is kept (the input box and its footer): that is all the
// reader looks at, and the rest is the app's own first prompt, which is not needed here.
const KEEP_ROWS = 15;
const tailRows = (t) => t.split('\n').slice(-KEEP_ROWS).join('\n');
function saveScreen(name, s) {
  fs.writeFileSync(path.join(ARGS.out, `${name}.screen.txt`), `${tailRows(liveText(s))}\n`);
  fs.writeFileSync(path.join(ARGS.out, `${name}.composer.txt`), `${tailRows(composerText(s))}\n`);
}

// ---------- tree ----------
async function scenarioTree() {
  for (const arm of ['control-pty-kill', 'app-tree-kill']) {
    const pidFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'asprobe-tree-')), 'gc.pid');
    const cmd = IS_WIN
      ? ['powershell.exe', ['-NoProfile', '-Command', `$p = Start-Process -FilePath powershell.exe -ArgumentList '-NoProfile','-Command','Start-Sleep -Seconds 300' -WindowStyle Hidden -PassThru; Set-Content -Path '${pidFile}' -Value $p.Id; Write-Host READY; Start-Sleep -Seconds 300`]]
      : ['/bin/sh', ['-c', `sleep 300 & echo $! > '${pidFile}'; echo READY; sleep 300`]];
    const s = spawnPane(cmd[0], cmd[1]);
    await waitFor(() => s.raw.includes('READY'), 30000);
    await sleep(800);
    const before = descendants(s.t.pid);
    if (arm === 'control-pty-kill') s.t.kill(); else treeKill.killPaneTreesSync([s.t]);
    await waitFor(() => s.exit, 10000);
    await sleep(3000);
    const left = stillAlive(before);
    report(`tree-${arm}`, arm === 'control-pty-kill' ? true : left.length === 0, {
      expect: arm === 'control-pty-kill' ? 'measured only (on Windows the grandchild is expected to survive)' : 'leftover 0',
      descendants_before: before.map((p) => p.name), leftover: left.map((p) => p.name), leftover_count: left.length,
      pty_exit: s.exit,
    });
    reap(left);
  }
}

// ---------- storm ----------
async function scenarioStorm() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'asprobe-storm-'));
  let file; let argv;
  if (IS_WIN) {
    file = path.join(dir, 'dies-at-start.cmd');
    fs.writeFileSync(file, '@echo off\r\necho engine could not start 1>&2\r\nexit /b 1\r\n');
    file = 'cmd.exe'; argv = ['/d', '/c', path.join(dir, 'dies-at-start.cmd')];
  } else { file = '/bin/sh'; argv = ['-c', 'echo engine could not start >&2; exit 1']; }
  const guard = stormGuard.createSpawnStormGuard();
  const opts = { agentId: 'probe-worker', command: 'codex', disallowSubagent: true };
  const rounds = [];
  for (let i = 1; i <= 5; i++) {
    const verdict = guard.check(opts);
    if (!verdict.ok) { rounds.push({ round: i, spawned: false, blocked: verdict.code, deaths: verdict.deaths }); continue; }
    const s = spawnPane(file, argv);
    await waitFor(() => s.exit, 15000);
    const e = s.exit || { code: null, signal: 0, ms: -1 };
    guard.noteExit({ agentId: opts.agentId, engine: opts.command, exitCode: e.code, signal: e.signal, msSinceSpawn: e.ms, disallowSubagent: true });
    rounds.push({ round: i, spawned: true, exit_code: e.code, signal: e.signal, ms: e.ms, counts_as_startup_death: stormGuard.countsAsStartupDeath({ exitCode: e.code, signal: e.signal, msSinceSpawn: e.ms }) });
  }
  const spawned = rounds.filter((r) => r.spawned).length;
  report('storm-fuse-trips', spawned === stormGuard.TRIP_AFTER && rounds.slice(spawned).every((r) => r.blocked === 'ERR_SPAWN_STORM'), { trip_after: stormGuard.TRIP_AFTER, rounds });

  // Control: a pane WE close (tree kill) must never count as the engine dying.
  const g2 = stormGuard.createSpawnStormGuard();
  const killed = [];
  for (let i = 1; i <= 4; i++) {
    const s = spawnPane(IS_WIN ? 'powershell.exe' : '/bin/sh', IS_WIN ? ['-NoProfile', '-Command', 'Write-Host READY; Start-Sleep -Seconds 60'] : ['-c', 'echo READY; sleep 60']);
    await waitFor(() => s.raw.includes('READY'), 20000);
    treeKill.killPaneTreesSync([s.t]);
    await waitFor(() => s.exit, 10000);
    const e = s.exit || { code: null, signal: 0, ms: -1 };
    g2.noteExit({ agentId: opts.agentId, engine: opts.command, exitCode: e.code, signal: e.signal, msSinceSpawn: e.ms, killedBy: 'user', disallowSubagent: true });
    killed.push({ exit_code: e.code, signal: e.signal, ms: e.ms, check_after: g2.check(opts).ok });
  }
  report('storm-closed-panes-not-counted', killed.every((k) => k.check_after === true), { rounds: killed });
}

// ---------- burst ----------
// 512 KB of "X" in one write. The raw pty stream is compared with what the app's own
// screen model (paneScreen, xterm) ends up holding: the stream may carry extra bytes
// (ConPTY repaints), but the terminal content must hold exactly the bytes written.
async function scenarioBurst() {
  const N = 512 * 1024; const cols = 200; const rows = 50;
  const node = process.env.PROBE_NODE || 'node';
  const s = spawnPane(node, ['-e', `process.stdout.write('X'.repeat(${N}) + '\\r\\nDONE\\r\\n')`], { cols, rows });
  // A screen model with room for the whole burst (the app's default keeps 2000 rows).
  const big = paneScreen.createPaneScreen({ cols, rows, scrollback: 10000 });
  let raw = '';
  s.t.onData((d) => { raw += d; big.write(d); });
  await waitFor(() => s.exit && /DONE/.test(raw), 120000, 250);
  await sleep(500);
  const b = big.term.buffer.active;
  let inBuffer = 0;
  for (let i = 0; i < b.length; i++) { const l = b.getLine(i); if (l) inBuffer += (l.translateToString(true).match(/X/g) || []).length; }
  const rawX = (raw.match(/X/g) || []).length;
  report('burst-512k', inBuffer === N, { expected: N, in_terminal: inBuffer, raw_stream_x: rawX, raw_extra: rawX - N, wrapped_rows: Math.ceil(N / cols), bytes: raw.length, exit: s.exit });
}

// ---------- chars ----------
const PROBE_TEXT = 'Görev · ölçüm — durum ⛔ bitti… “tırnak” ‘tek’ → ✓ ışık ÇĞİÖŞÜ 🚀 end';
// The fixed test string of AS-4437 (Turkish letters, euro, dashes, quotes, one emoji).
const CARD_TEXT = 'çğıöşü ÇĞİÖŞÜ €—“” 🚀 · — ⛔ … “ ” ‘ ’ → ✓ « » ½ ° ±';
// A long multi-line job, like a real delegation brief (about 5 KB, symbols on every line).
const LONG_TEXT = Array.from({ length: 40 }, (_, i) => `${i + 1}. Adım · ${CARD_TEXT} — “${i}” bitti… satır ${i + 1}`).join('\n');
// Win32 input mode: the KEY_EVENT_RECORD form ConPTY itself asks its terminal for (it prints
// CSI ?9001h at start): ESC [ Vk ; Sc ; Uc ; Kd ; Cs ; Rc _ . Vk 0 + Uc = one key press that
// carries the character, then its release. TECHNIQUE arm only (the probe's own encoding of the
// Windows protocol, not app code): measures whether ConPTY + Codex take a symbol sent this way.
// Letters and astral characters stay as text (they already arrive: AS-4437 run 41209725832).
// Older ConPTY reads its input 256 bytes at a time and drops an escape sequence that is cut
// at the end of a read; the rest then arrives as text (run 41384416301: `⛔;0;9940;0;0;1_` at
// byte 256, `✓;0;1_` at byte 512). So no escape sequence may cross a 256-byte line, counted
// from the start of the write: a gap of 14+ bytes gets an empty key release (Vk 0, char 0),
// a smaller gap is closed with leading zeros in the block's last sequence, or (block has only
// text) an empty release goes at the block start and the text moves over the line.
const w32key = (code) => `\x1b[0;0;${code};1;0;1_\x1b[0;0;${code};0;0;1_`;
const w32fill = (n) => `\x1b[${'0'.repeat(n - 13)};0;0;0;0;1_`;
function w32keys(text) {
  const parts = [];
  const t = String(text);
  for (let i = 0; i < t.length;) {
    const m = t[i] === '\x1b' ? /^\x1b\[[0-9;?]*[ -/]*[@-~]/.exec(t.slice(i, i + 64)) : null;
    if (m) { parts.push([m[0], true]); i += m[0].length; continue; }
    const ch = String.fromCodePoint(t.codePointAt(i)); const c = ch.codePointAt(0);
    parts.push(c >= 0xa0 && c <= 0xffff && !/\p{L}/u.test(ch) ? [w32key(c), true] : [ch, false]);
    i += ch.length;
  }
  const out = []; // [text, isSeq, bytes]
  let pos = 0;
  const total = () => out.reduce((n, o) => n + o[2], 0);
  const add = (str, seq, at = out.length) => { out.splice(at, 0, [str, seq, Buffer.byteLength(str)]); pos = total(); };
  for (const [str, seq] of parts) {
    const len = Buffer.byteLength(str); const p = pos % 256;
    if (!seq || p === 0 || p + len <= 256) { out.push([str, seq, len]); pos += len; continue; }
    const gap = 256 - p; const blockStart = pos - p;
    if (gap >= 14) { add(w32fill(gap), true); add(str, true); continue; }
    let start = pos; let last = -1; let first = out.length;
    for (let i = out.length - 1; i >= 0; i--) {
      start -= out[i][2];
      if (start < blockStart) break;
      first = i;
      if (out[i][1] && last < 0) last = i;
    }
    if (last >= 0) { out[last][0] = `\x1b[${'0'.repeat(gap)}${out[last][0].slice(2)}`; out[last][2] += gap; pos += gap; }
    else add(w32fill(14), true, first);
    add(str, true);
  }
  return out.map((o) => o[0]).join('');
}
// The app's own writer for an engine pane. Newer builds wrap a pane's pty write on Windows
// (platform/winConsoleInput.cjs, AS-4437); without the module text goes as it is, like those builds.
const winInput = appOpt('platform/winConsoleInput.cjs');
const APP_WRITER = winInput && typeof winInput.encodeForPane === 'function' ? 'app-winConsoleInput' : `raw (${(winInput && winInput.loadError) ? 'module not in this build' : 'no encodeForPane'})`;
const appWrite = (s, engine) => (d) => s.t.write(APP_WRITER === 'app-winConsoleInput' ? winInput.encodeForPane(d, { engine, platform: process.platform }) : d);
async function scenarioChars() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'asprobe-chars-'));
  const sink = path.join(dir, 'got.txt');
  const tui = path.join(dir, 'tui.cjs');
  fs.writeFileSync(tui, `
    const fs=require('fs');process.stdin.setRawMode(true);process.stdin.setEncoding('utf8');
    let got='';process.stdout.write('\\x1b[?2004hREADY\\r\\n');
    process.stdin.on('data',(d)=>{got+=d;fs.writeFileSync(${JSON.stringify(sink)},got);if(got.includes('\\x04'))process.exit(0);});
  `);
  const node = process.env.PROBE_NODE || 'node';
  const out = {};
  for (const mode of ['typed', 'bracketed']) {
    try { fs.unlinkSync(sink); } catch { /* none */ }
    const s = spawnPane(node, [tui]);
    await waitFor(() => s.raw.includes('READY'), 20000);
    const payload = mode === 'typed' ? paste.pastePayload(PROBE_TEXT) : paste.pastePayload(`${PROBE_TEXT}\nline two`, { bracketed: 'always' });
    s.t.write(payload);
    await sleep(1500);
    s.t.write('\x04');
    await waitFor(() => s.exit, 5000);
    let got = ''; try { got = fs.readFileSync(sink, 'utf8'); } catch { /* nothing arrived */ }
    got = got.replace(/\x04$/, '').replace(/\x1b\[20[01]~/g, '');
    const want = mode === 'typed' ? PROBE_TEXT : `${PROBE_TEXT}\nline two`;
    const lost = [...new Set([...want].filter((ch) => !got.includes(ch)))];
    out[mode] = { sent_chars: [...want].length, got_chars: [...got].length, lost, same: got.replace(/\r/g, '\n') === want };
    if (!s.exit) treeKill.killPaneTreesSync([s.t]);
  }
  report('chars-through-pty', out.typed.lost.length === 0 && out.bracketed.lost.length === 0, out);
}

// ---------- codex ----------
function codexHome(tag) {
  const home = isoHome(`codex-${tag}`);
  const ch = path.join(home, '.codex');
  fs.mkdirSync(ch, { recursive: true });
  // Fake key: lets the TUI open its input box without a login screen. Rejected by the
  // server if anything is ever sent, so nothing can be billed.
  fs.writeFileSync(path.join(ch, 'auth.json'), JSON.stringify({ OPENAI_API_KEY: 'sk-probe-not-a-real-key' }));
  const work = path.join(home, 'work'); fs.mkdirSync(work);
  const tomlPath = work.replace(/\\/g, '\\\\');
  fs.writeFileSync(path.join(ch, 'config.toml'), `check_for_update_on_startup = false\n\n[projects."${tomlPath}"]\ntrust_level = "trusted"\n`);
  return { home, codexHome: ch, work };
}
function envFor(home, binDir, extra = {}) {
  const env = { ...process.env, ...extra };
  for (const k of Object.keys(env)) if (/^(GITHUB_|ACTIONS_|RUNNER_)/.test(k)) delete env[k];
  env.PATH = `${binDir}${path.delimiter}${env.PATH || env.Path || ''}`;
  if (IS_WIN) { env.Path = env.PATH; env.USERPROFILE = home; } else env.HOME = home;
  env.AGENTDESK_HOME = path.join(home, '.agentdesk');
  return env;
}
async function scenarioCodex() {
  for (const { label, dir } of ARGS.codex) {
    const h = codexHome(label);
    const env = envFor(h.home, dir, { CODEX_HOME: h.codexHome });
    let plan = null; let planErr = null;
    try { plan = agentRunner.buildSpawn({ command: 'codex', agentId: 'probe-worker', cwd: h.work, disallowSubagent: true }, env, ARGS.app, {}); } catch (e) { planErr = e.message; }
    const target = plan ? paneTarget(plan) : null;
    if (!target) { report(`codex-${label}-spawn`, false, { plan_error: planErr, resolved: null }); continue; }
    const s = spawnPane(target.file, target.argv, { cwd: h.work, env: plan ? { ...plan.env, CODEX_HOME: h.codexHome } : env });
    // Wait for the input box (or give up after 60 s and save whatever is on screen).
    const reached = await waitFor(() => /Ask Codex|›\s/.test(liveText(s)) || s.exit, 60000, 500);
    // The app's spawn argv carries the identity as the first prompt, so Codex starts a
    // turn at once; with the fake key it fails and returns to an empty box. That
    // after-a-turn box is the state the field report is about: wait for it.
    const turnSeen = await waitFor(() => /esc to interrupt|Working/.test(liveText(s)) || s.exit, 20000, 250);
    let quietSince = 0;
    const turnEnded = await waitFor(() => {
      if (s.exit) return true;
      const busy = /esc to interrupt/.test(s.screen.liveLines().slice(-8).join('\n'));
      if (busy) { quietSince = 0; return false; }
      if (!quietSince) quietSince = Date.now();
      return Date.now() - quietSince > 5000;
    }, 150000, 500);
    saveScreen(`codex-${label}-afterturn-raw`, s);
    saveScreen(`codex-${label}-idle`, s);
    const idle = composer.composerDiag(composerText(s), { ignoreRunning: true });
    const idleCodex = composer.composerDiag(composerText(s), { ignoreRunning: true, engine: 'codex' });
    report(`codex-${label}-idle-box`, idle.verdict === 'empty', {
      plan: { file: path.basename(plan.file), bin: path.basename(target.bin), spawn: path.basename(target.file), argc: plan.argv.length },
      box_reached: reached && !s.exit, turn_seen: turnSeen, turn_ended: turnEnded, exit: s.exit,
      verdict: idle.verdict, branch: idle.branch, row: idle.row, verdict_engine_codex: idleCodex.verdict,
      tail: idle.rows,
    });
    if (s.exit) continue;
    const w = appWrite(s, 'codex');
    // Type the probe text the way the app delivers it (no Enter: nothing is sent).
    w(paste.pastePayload(PROBE_TEXT));
    await sleep(3000);
    saveScreen(`codex-${label}-typed`, s);
    const typed = composer.composerDiag(composerText(s), { ignoreRunning: true });
    const screen = s.screen.liveLines().slice(-6).join('\n');
    const lost = [...new Set([...PROBE_TEXT].filter((ch) => ch.trim() && !screen.includes(ch)))];
    report(`codex-${label}-typed-text`, typed.verdict === 'text' && lost.length === 0, {
      writer: APP_WRITER, verdict: typed.verdict, branch: typed.branch, lost_on_screen: lost,
    });
    // Submit (one Enter, as the app does). The fake key makes the request fail with 401,
    // but Codex writes the user message to its own session file first: that file is
    // what the app's delivery check reads, so it shows which characters really arrived.
    const sends = [
      { kind: 'typed', text: `${PROBE_TEXT} mark-p1`, mark: 'mark-p1', typedAlready: true },
      { kind: 'bracketed', text: `Teslim satırı · bir — iki ⛔ üç… dört\n${PROBE_TEXT}\nson satır mark-p2`, mark: 'mark-p2' },
      // TECHNIQUE arms (probe's own Win32-input-mode encoding after the app's pastePayload).
      { kind: 'w32keys-typed', text: `${CARD_TEXT} ${PROBE_TEXT} mark-p3`, mark: 'mark-p3', technique: true },
      { kind: 'w32keys-long', text: `${LONG_TEXT}\nson satır mark-p4`, mark: 'mark-p4', technique: true },
    ];
    for (const send of sends) {
      // Codex treats keys that arrive right before Enter as a paste and turns Enter into a
      // new line; the app waits before its Enter, so the probe does too.
      let onScreen = null;
      if (send.typedAlready) { w(' mark-p1'); await sleep(1500); }
      else {
        await waitFor(() => !/esc to interrupt/.test(s.screen.liveLines().slice(-8).join('\n')), 60000, 500);
        const payload = paste.pastePayload(send.text);
        if (send.technique) s.t.write(w32keys(payload)); else w(payload);
        if (send.kind === 'w32keys-typed') {
          // The screen is read once the box has settled, not at a fixed 2 s: on newer hosted
          // images Codex can redraw the box later. Wait at least 2 s (as before), then until
          // every character is on screen, at most 15 s in all. The pass rule below is
          // unchanged (every character on screen, no raw sequence).
          const box = () => s.screen.liveLines().slice(-8).join('\n');
          const lostOf = (scr) => [...new Set([...send.text].filter((ch) => ch.trim() && !scr.includes(ch)))];
          const t0 = Date.now();
          await sleep(2000);
          const lostAt2s = lostOf(box());
          let last = box(); let changedAfter2s = false;
          await waitFor(() => {
            const cur = box();
            if (cur !== last) { last = cur; changedAfter2s = true; }
            return lostOf(cur).length === 0;
          }, 13000, 250);
          const scr = box();
          // Whatever the box shows: a raw sequence on screen means ConPTY did not parse it.
          onScreen = { lost: lostOf(scr), raw_sequence_on_screen: /\[0;0;\d+;[01];0;1_/.test(scr),
            read_after_ms: Date.now() - t0, lost_at_2s: lostAt2s, changed_after_2s: changedAfter2s };
          saveScreen(`codex-${label}-w32keys-typed-read`, s);
        } else {
          await sleep(send.kind === 'w32keys-long' ? 6000 : 2000);
        }
      }
      s.t.write('\r');
      await sleep(1500);
      await waitFor(() => !/esc to interrupt/.test(s.screen.liveLines().slice(-8).join('\n')), 90000, 500);
      await sleep(1500);
      const needle = restartResume.needleOf(send.text);
      const probe = rollout.rolloutContains({ cwd: h.work, startedAt: s.startedAt }, needle, { codexHome: h.codexHome });
      const exact = (() => {
        if (!probe.file) return null;
        const body = fs.readFileSync(probe.file, 'utf8').split('\n').filter((l) => l.includes(send.mark)).join('\n');
        if (!body) return { missing_in_session_file: null, note: 'message with this mark not in session file' };
        const want = [...new Set([...send.text].filter((ch) => ch.trim()))];
        // The whole user message as Codex stored it, compared with what was sent.
        let stored = null;
        const walk = (v) => { if (stored) return; if (typeof v === 'string') { if (v.includes(send.mark) && v.length >= send.text.length - 2) stored = v; } else if (v && typeof v === 'object') for (const k of Object.keys(v)) walk(v[k]); };
        for (const l of body.split('\n')) { try { walk(JSON.parse(l)); } catch { /* not json */ } }
        const sent = send.text.replace(/\r\n?/g, '\n');
        const got = stored == null ? null : stored.replace(/\r\n?/g, '\n').trim();
        let firstDiff = null;
        if (got != null && got !== sent) {
          let i = 0; while (i < got.length && got[i] === sent[i]) i++;
          firstDiff = { at: i, sent: sent.slice(Math.max(0, i - 20), i + 40), got: got.slice(Math.max(0, i - 20), i + 40) };
        }
        return {
          missing_in_session_file: want.filter((ch) => !body.includes(ch) && !body.includes(JSON.stringify(ch).slice(1, -1))),
          same_text: got == null ? null : got === sent, sent_chars: [...sent].length, stored_chars: got == null ? null : [...got].length, first_diff: firstDiff,
        };
      })();
      const exactOk = exact && Array.isArray(exact.missing_in_session_file) && exact.missing_in_session_file.length === 0;
      // Technique arms must also store the text unchanged and leave no raw sequence on screen.
      const techOk = !send.technique || (exact && exact.same_text === true && (!onScreen || (onScreen.lost.length === 0 && !onScreen.raw_sequence_on_screen)));
      report(`codex-${label}-delivered-${send.kind}`, probe.checked && probe.found && exactOk && techOk, {
        writer: send.technique ? 'probe-w32keys (technique)' : APP_WRITER, conpty_dll: CONPTY_DLL,
        needle, rollout: { checked: probe.checked, found: probe.found, reason: probe.reason, candidates: probe.candidates }, ...(exact || {}), ...(onScreen ? { on_screen: onScreen } : {}),
      });
    }
    saveScreen(`codex-${label}-after-send`, s);
    const after = composer.composerDiag(composerText(s), { ignoreRunning: true });
    report(`codex-${label}-box-after-send`, after.verdict === 'empty', { verdict: after.verdict, branch: after.branch, row: after.row });
    const before = descendants(s.t.pid);
    treeKill.killPaneTreesSync([s.t]);
    await waitFor(() => s.exit, 10000);
    await sleep(2500);
    const left = stillAlive(before);
    report(`codex-${label}-close`, left.length === 0, { descendants_before: before.map((p) => p.name), leftover: left.map((p) => p.name) });
    reap(left);
  }
}

// OpenCode draws on the alternate screen: dump the ACTIVE buffer.
function dumpActive(s, name) {
  try {
    const b = s.screen.term.buffer.active;
    const rows = [];
    for (let i = 0; i < b.length; i++) { const l = b.getLine(i); if (l) rows.push(l.translateToString(true)); }
    fs.writeFileSync(path.join(ARGS.out, `${name}.active.txt`), `${b.type}\n${rows.join('\n')}\n`);
  } catch { /* screen model gone */ }
}
// Raw pty stream + per-row wrap flags of the viewport: lets the screen be replayed exactly.
function dumpRawAndWrap(s, name) {
  try { fs.writeFileSync(path.join(ARGS.out, `${name}.raw.vt`), s.raw); } catch { /* disk */ }
  try {
    const b = s.screen.term.buffer.active;
    const rows = [];
    for (let i = b.baseY; i < b.length; i++) { const l = b.getLine(i); if (l) rows.push({ wrapped: !!l.isWrapped, text: l.translateToString(true) }); }
    const wrapped = rows.filter((r) => r.wrapped).length;
    fs.writeFileSync(path.join(ARGS.out, `${name}.wrap.json`), `${JSON.stringify({ type: b.type, cols: s.screen.term.cols, rows: rows.length, wrapped, raw_bytes: s.raw.length, raw_capped: s.rawCapped, lines: rows }, null, 1)}\n`);
    return { rows: rows.length, wrapped, raw_bytes: s.raw.length, raw_capped: s.rawCapped };
  } catch (e) { return { error: String(e && e.message).slice(0, 200) }; }
}

// ---------- opencode-start ----------
// With an external plugin in its config, OpenCode waits for a dependency install into
// its config folder before it loads. Measure: first start in a fresh home, a second
// start in the SAME home, and three panes started at once in another fresh home.
function ocReady(s) { return /Ask anything/.test(activeText(s)); }
function activeText(s) {
  try {
    const b = s.screen.term.buffer.active; const rows = [];
    for (let i = 0; i < b.length; i++) { const l = b.getLine(i); if (l) rows.push(l.translateToString(true)); }
    return rows.join('\n');
  } catch { return ''; }
}
async function startOc(dir, home, tag, earlyText) {
  const work = path.join(home, `work-${tag}`); fs.mkdirSync(work, { recursive: true });
  const env = envFor(home, dir, {});
  const plan = agentRunner.buildSpawn({ command: 'opencode', agentId: `probe-${tag}`, cwd: work, disallowSubagent: true }, env, ARGS.app, {});
  const target = paneTarget(plan);
  const s = spawnPane(target.file, target.argv, { cwd: work, env: plan.env });
  // The app writes a delegated prompt once the pane has printed something and ~9 s have
  // passed. Write the same way at 10 s (no Enter: nothing is sent to a model).
  let early = null;
  if (earlyText) {
    await waitFor(() => s.exit, 10000, 500);
    early = { written_at_ms: Date.now() - s.startedAt, box_ready_then: ocReady(s) };
    if (!s.exit) s.t.write(paste.pastePayload(earlyText));
  }
  const ready = await waitFor(() => ocReady(s) || s.exit, 120000, 500);
  if (early) { await sleep(3000); early.in_box_after_ready = activeText(s).includes(earlyText.split(' ').pop()); dumpActive(s, `opencode-early-${tag}`); }
  return { s, early, plugin: (() => { try { return (JSON.parse(plan.env.OPENCODE_CONFIG_CONTENT || '{}').plugin || []).length; } catch { return null; } })(), readyMs: ready && !s.exit ? Date.now() - s.startedAt : null, exit: s.exit };
}
async function closeOc(list) {
  const before = list.flatMap((x) => (x.s.exit ? [] : descendants(x.s.t.pid)));
  treeKill.killPaneTreesSync(list.map((x) => x.s.t));
  await waitFor(() => list.every((x) => x.s.exit), 10000);
  await sleep(2500);
  const left = stillAlive(before); reap(left);
  return left.map((p) => p.name);
}
async function scenarioOpencodeStart() {
  for (const { label, dir } of ARGS.opencode) {
    const home = isoHome(`ocs-${label}`);
    const first = await startOc(dir, home, 'first', 'Probe teslim metni mark-oc1');
    const left1 = await closeOc([first]);
    const second = await startOc(dir, home, 'second');
    const left2 = await closeOc([second]);
    report(`opencode-${label}-start-first-vs-second`, first.readyMs !== null && second.readyMs !== null && left1.length + left2.length === 0, {
      plugin: first.plugin, first_ready_ms: first.readyMs, early_write: first.early, first_exit: first.exit, second_ready_ms: second.readyMs, second_exit: second.exit, leftover: [...left1, ...left2],
    });
    const home3 = isoHome(`ocp-${label}`);
    const three = await Promise.all([1, 2, 3].map((i) => startOc(dir, home3, `p${i}`)));
    const left3 = await closeOc(three);
    report(`opencode-${label}-start-3-parallel`, three.every((x) => x.readyMs !== null) && left3.length === 0, {
      ready_ms: three.map((x) => x.readyMs), exits: three.map((x) => x.exit), leftover: left3,
    });
  }
}

// ---------- opencode ----------
async function scenarioOpencode() {
  for (const { label, dir } of ARGS.opencode) {
    const arms = [
      { arm: 'app', extra: {} },
      { arm: 'no-plugin', extra: { AGENTSPACE_ENGINE_DONE_SIGNAL: '0' } },
      { arm: 'autoupdate-on', extra: { OPENCODE_DISABLE_AUTOUPDATE: '0' } },
    ].filter((a) => !process.env.PROBE_OC_ARMS || process.env.PROBE_OC_ARMS.split(',').includes(a.arm));
    for (const { arm, extra } of arms) {
      const home = isoHome(`oc-${label}-${arm}`);
      const work = path.join(home, 'work'); fs.mkdirSync(work);
      const env = envFor(home, dir, extra);
      let plan = null; let planErr = null;
      // The app reads its own switches (AGENTSPACE_*) from the app process, not from the
      // pane env: set them here for the duration of buildSpawn only.
      const own = Object.keys(extra).filter((k) => k.startsWith('AGENTSPACE_'));
      const saved = own.map((k) => [k, process.env[k]]);
      for (const k of own) process.env[k] = extra[k];
      try { plan = agentRunner.buildSpawn({ command: 'opencode', agentId: 'probe-worker', cwd: work, disallowSubagent: true }, env, ARGS.app, {}); } catch (e) { planErr = e.message; }
      for (const [k, v] of saved) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
      if (!plan) { report(`opencode-${label}-${arm}`, false, { plan_error: planErr }); continue; }
      const target = paneTarget(plan);
      if (!target) { report(`opencode-${label}-${arm}`, false, { resolved: null, plan_file: plan.file }); continue; }
      const verBefore = versionOf(dir);
      const s = spawnPane(target.file, target.argv, { cwd: work, env: plan.env });
      // Timeline: bytes drawn and child processes (MCP servers) every 5 s for 45 s.
      const timeline = [];
      for (let t = 5; t <= 45 && !s.exit; t += 5) {
        await waitFor(() => s.exit, 5000, 500);
        const kids = s.exit ? [] : descendants(s.t.pid).filter((p) => !/^conhost/i.test(p.name));
        timeline.push({ t, bytes: s.bytes, children: kids.map((p) => p.name) });
        if (t === 10) dumpActive(s, `opencode-${label}-${arm}-t10`);
      }
      // OpenCode's own log (under the throwaway home): which startup step waited.
      try {
        const logDir = path.join(home, '.local', 'share', 'opencode', 'log');
        for (const f of fs.readdirSync(logDir)) {
          const body = fs.readFileSync(path.join(logDir, f), 'utf8').split('\n').slice(0, 400).join('\n');
          fs.writeFileSync(path.join(ARGS.out, `opencode-${label}-${arm}.log.txt`), body.replace(/sk-[A-Za-z0-9_-]{8,}/g, 'sk-***'));
        }
      } catch { /* no log */ }
      saveScreen(`opencode-${label}-${arm}`, s);
      dumpActive(s, `opencode-${label}-${arm}`);
      const alive = !s.exit;
      const before = alive ? descendants(s.t.pid) : [];
      if (alive) treeKill.killPaneTreesSync([s.t]);
      await waitFor(() => s.exit, 10000);
      await sleep(2500);
      const left = stillAlive(before);
      reap(left);
      const cfg = (() => { try { return JSON.parse(plan.env.OPENCODE_CONFIG_CONTENT || '{}'); } catch { return {}; } })();
      report(`opencode-${label}-${arm}`, arm === 'autoupdate-on' ? true : alive && left.length === 0, {
        expect: arm === 'autoupdate-on' ? 'measured only (control arm)' : 'alive at 45 s, leftover 0',
        bin: path.basename(target.bin), spawn: path.basename(target.file), alive_45s: alive, exit_before_45s: alive ? null : s.exit, bytes: s.bytes, timeline,
        env_autoupdate: plan.env.OPENCODE_DISABLE_AUTOUPDATE || null, plugin_in_config: Array.isArray(cfg.plugin) ? cfg.plugin.length : 0,
        version_before: verBefore, version_after: versionOf(dir),
        descendants_before: before.map((p) => p.name), leftover: left.map((p) => p.name),
      });
    }
  }
}
// ---------- ocreader ----------
// An idle OpenCode pane started the way the app starts it. Once the input box is drawn,
// the app's own input box reader (leaderComposer.composerDiag) says what it sees. The app
// writes a job into a pane only when the reader says 'empty'. Two widths: wide (120) and
// narrow (45 and 36 columns, about a medium and a small pane). No key, no login: OpenCode uses its free default.
// The pane width goes through the app's own size floor (ptyResizeGate.engineSizeFloor), the same
// call the app makes before it starts or resizes a pane: below the engine's minimum width the app
// keeps the pty at that minimum and shows a "pane too narrow" strip. For each width under the
// floor there is also a 'raw' control arm: the pty really gets that width (what happens without
// the floor). It is measured only (OpenCode 1.18.18's Bun crashes there, outside the app).
// PROBE_OCR_CONTROL=0 skips the control arms.
function appPaneSize(engine, cols, rows) {
  const gate = appOpt('ptyResizeGate.cjs');
  if (gate.loadError || typeof gate.engineSizeFloor !== 'function') return { cols, rows, floored: false, gate: 'not in this build' };
  const r = gate.engineSizeFloor(engine, cols, rows, {});
  return { cols: r.cols, rows: r.rows, floored: !!r.floored, gate: 'app' };
}
async function scenarioOcReader() {
  const widths = (process.env.PROBE_OCR_COLS || '120,45,36').split(',').map(Number).filter((n) => n >= 20 && n <= 300);
  const arms = [];
  for (const cols of widths) {
    const size = appPaneSize('opencode', cols, 32);
    arms.push({ cols, size, control: false });
    if (size.floored && process.env.PROBE_OCR_CONTROL !== '0') arms.push({ cols, size: { cols, rows: 32, floored: false, gate: 'raw (control arm)' }, control: true });
  }
  for (const { label, dir } of ARGS.opencode) {
    for (const { cols, size, control } of arms) {
      const id = `ocreader-${label}-c${cols}${control ? '-raw' : ''}`;
      const home = isoHome(`ocr-${label}-${cols}`);
      const work = path.join(home, 'work'); fs.mkdirSync(work);
      const env = envFor(home, dir, {});
      let plan = null; let planErr = null;
      try { plan = agentRunner.buildSpawn({ command: 'opencode', agentId: 'probe-reader', cwd: work, disallowSubagent: true }, env, ARGS.app, {}); } catch (e) { planErr = e.message; }
      const target = plan ? paneTarget(plan) : null;
      if (!target) { report(id, false, { plan_error: planErr, resolved: null }); continue; }
      const s = spawnPane(target.file, target.argv, { cwd: work, env: plan.env, cols: size.cols, rows: size.rows, rawCap: 8 << 20 });
      const drawn = await waitFor(() => ocReady(s) || s.exit, 120000, 500);
      const drawnMs = drawn && !s.exit ? Date.now() - s.startedAt : null;
      await sleep(6000); // the status row (agent, model) settles after the box
      const wrap = dumpRawAndWrap(s, id);
      const live = liveText(s);
      const reads = {};
      for (const [k, o] of [['plain', undefined], ['engine', { engine: 'opencode' }], ['ignoreRunning', { ignoreRunning: true }]]) {
        try { const d = composer.composerDiag(live, o); reads[k] = { verdict: d.verdict, branch: d.branch, row: d.row }; } catch (e) { reads[k] = { error: String(e && e.message).slice(0, 200) }; }
      }
      const ghost = (live.match(/Ask anything[^\n]{0,60}/) || [''])[0];
      saveScreen(id, s);
      dumpActive(s, id);
      const alive = !s.exit;
      const before = alive ? descendants(s.t.pid) : [];
      if (alive) treeKill.killPaneTreesSync([s.t]);
      await waitFor(() => s.exit, 10000);
      await sleep(2000);
      const left = stillAlive(before); reap(left);
      report(id, control ? true : alive && !!reads.plain && reads.plain.verdict === 'empty', {
        expect: control ? 'measured only (control arm: no size floor)' : "pane alive and reader says 'empty' on an idle input box (needed before the app writes a job)",
        version: versionOf(dir), cols, pty_cols: size.cols, size_floored: size.floored, size_gate: size.gate, exit: alive ? null : s.exit, box_drawn_ms: drawnMs, alive_at_read: alive,
        ghost, ghost_has_u2026: ghost.includes('…'), reads, wrap, overlay: ARGS.overlay ? ARGS.overlayFiles : null, leftover: left.map((p) => p.name),
      });
    }
  }
}
// ---------- ocdeliver ----------
// The app writes a job into a pane only when its delivery gate says the pane is idle:
// agentxDeliver.paneStateOf({bytes, buffer}) === 'idle', where buffer is the input box text
// from the pane screen (paneScreen.composerLines). Here: a narrow, idle OpenCode pane, the
// gate is polled for 30 s (the app polls the same way, much longer), and if it opens the app's
// own writer (deliverPrompt) writes a job. The Enter key write is swallowed, so nothing is
// sent to a model; the job must then be visible in the input box.
async function scenarioOcDeliver() {
  const xd = appOpt('agentxDeliver.cjs');
  const dp = appOpt('deliverPrompt.cjs');
  const widths = (process.env.PROBE_OCD_COLS || '45').split(',').map(Number).filter((n) => n >= 20 && n <= 300);
  for (const { label, dir } of ARGS.opencode) {
    for (const cols of widths) {
      const id = `ocdeliver-${label}-c${cols}`;
      if (xd.loadError || dp.loadError || typeof xd.paneStateOf !== 'function' || typeof dp.deliverPrompt !== 'function') {
        report(id, false, { error: 'app delivery modules not loadable', agentxDeliver: xd.loadError || null, deliverPrompt: dp.loadError || null });
        continue;
      }
      const home = isoHome(`ocd-${label}-${cols}`);
      const work = path.join(home, 'work'); fs.mkdirSync(work);
      const env = envFor(home, dir, {});
      let plan = null; let planErr = null;
      try { plan = agentRunner.buildSpawn({ command: 'opencode', agentId: 'probe-deliver', cwd: work, disallowSubagent: true }, env, ARGS.app, {}); } catch (e) { planErr = e.message; }
      const target = plan ? paneTarget(plan) : null;
      if (!target) { report(id, false, { plan_error: planErr, resolved: null }); continue; }
      const s = spawnPane(target.file, target.argv, { cwd: work, env: plan.env, cols, rows: 32, rawCap: 8 << 20 });
      const drawn = await waitFor(() => ocReady(s) || s.exit, 300000, 500);
      const drawnMs = drawn && !s.exit ? Date.now() - s.startedAt : null;
      await sleep(6000);
      const gateOf = () => {
        const buffer = composerText(s);
        let state = null; let diag = null;
        try { state = xd.paneStateOf({ bytes: s.bytes, buffer }); } catch (e) { state = `error: ${String(e && e.message).slice(0, 120)}`; }
        try { const d = composer.composerDiag(buffer, { ignoreRunning: true }); diag = { verdict: d.verdict, branch: d.branch }; } catch (e) { diag = { error: String(e && e.message).slice(0, 120) }; }
        return { state, diag };
      };
      let gate = gateOf();
      const gateEnd = Date.now() + 30000;
      while (gate.state !== 'idle' && Date.now() < gateEnd && !s.exit) { await sleep(1000); gate = gateOf(); }
      const before = composerText(s);
      fs.writeFileSync(path.join(ARGS.out, `${id}.before.txt`), `${before}\n`);
      const job = `OCDELIVER probe job ${label} ${cols}`;
      const writes = []; let swallowedEnters = 0; let result = null; let deliverErr = null;
      if (gate.state === 'idle') {
        const io = {
          readPaneBuffer: () => composerText(s),
          writePane: (_id, data) => {
            if (data === '\r' || data === '\r\n') { swallowedEnters += 1; return true; }
            writes.push(data.length); s.t.write(data); return true;
          },
          sleep, now: () => Date.now(), livePaneCount: () => 1, platform: process.platform,
          bracketedPasteMode: () => { const on = s.raw.lastIndexOf('\x1b[?2004h'); return on < 0 ? null : on > s.raw.lastIndexOf('\x1b[?2004l'); },
          log: () => {},
        };
        try {
          result = await Promise.race([
            dp.deliverPrompt(id, job, { mode: 'auto', label: 'probe', bracketed: 'always', a4: true }, io),
            sleep(60000).then(() => ({ outcome: 'probe-timeout' })),
          ]);
        } catch (e) { deliverErr = String(e && e.message).slice(0, 300); }
        await sleep(3000);
      }
      const after = activeText(s);
      fs.writeFileSync(path.join(ARGS.out, `${id}.after.txt`), `${after}\n`);
      const jobOnScreen = after.replace(/\s+/g, ' ').includes(job);
      const wrap = dumpRawAndWrap(s, id);
      dumpActive(s, `${id}-end`);
      const alive = !s.exit;
      const kids = alive ? descendants(s.t.pid) : [];
      if (alive) treeKill.killPaneTreesSync([s.t]);
      await waitFor(() => s.exit, 10000);
      await sleep(2000);
      const left = stillAlive(kids); reap(left);
      report(id, gate.state === 'idle' && writes.length > 0 && jobOnScreen, {
        expect: 'the app\'s gate opens on the idle narrow pane and the app\'s writer puts the job in the input box',
        version: versionOf(dir), cols, box_drawn_ms: drawnMs, alive_at_gate: alive, gate,
        wrote: writes.length > 0, write_sizes: writes, enter_swallowed: swallowedEnters,
        deliver: result ? { outcome: result.outcome, reason: result.reason, wroteText: result.wroteText } : null, deliver_error: deliverErr,
        job_on_screen: jobOnScreen, wrap, overlay: ARGS.overlay ? ARGS.overlayFiles : null, leftover: left.map((p) => p.name),
      });
    }
  }
}
// ---------- claude ----------
// A real Claude Code pane started exactly like the app's main process does: buildSpawn
// with the app's identity-file sink (spawnPromptFile.createSink), then the Windows
// wrapper (engineInstall.execArgs). No login: a FAKE key, pre-approved, so the input box
// opens; nothing reaches a model. Measured: does the pane live 30 s, what did it print
// if it died, and does typed text reach its input box.
const spawnPromptFile = (() => { try { return app('spawnPromptFile.cjs'); } catch { return null; } })();
const FAKE_ANTHROPIC = 'sk-ant-api03-probe-not-a-real-key-000000000000000000000000';
function claudeHome(tag, onboarded) {
  const home = isoHome(`claude-${tag}`);
  const work = path.join(home, 'work'); fs.mkdirSync(work);
  if (onboarded) {
    fs.writeFileSync(path.join(home, '.claude.json'), JSON.stringify({
      hasCompletedOnboarding: true, theme: 'dark',
      customApiKeyResponses: { approved: [FAKE_ANTHROPIC.slice(-20)], rejected: [] },
    }));
  }
  return { home, work };
}
// The app reads HOME/USERPROFILE and its data root from ITS OWN process while it builds a
// pane (trust file, settings/MCP files, identity file): point them at the throwaway home.
const APP_HOME_KEY = ['AGENT', 'DESK_HOME'].join('');
function appDataDir(home) { return path.join(home, ['.agent', 'desk'].join('')); }
function withAppHome(home, fn) {
  const keys = { USERPROFILE: home, HOME: home, [APP_HOME_KEY]: appDataDir(home) };
  const saved = Object.keys(keys).map((k) => [k, process.env[k]]);
  Object.assign(process.env, keys);
  try { return fn(); } finally { for (const [k, v] of saved) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } }
}
const cleanText = (raw) => raw
  .replace(/\x1b\][^\x07\x1b]*(\x07|\x1b\\)/g, '')
  .replace(/\x1b[P^_][\s\S]*?\x1b\\/g, '')
  .replace(/\x1b\[[0-9;?<>=!]*[ -\/]*[@-~]/g, '')
  .replace(/\x1b[()][0-9A-Za-z]/g, '').replace(/\x1b[=>78DEHMc]/g, '')
  .replace(/sk-ant-[A-Za-z0-9_-]{6,}/g, 'sk-ant-***');
async function claudeArm(label, dir, arm, opts) {
  const { home, work } = claudeHome(`${label}-${arm}`, opts.onboarded !== false);
  const env = envFor(home, dir, { ANTHROPIC_API_KEY: FAKE_ANTHROPIC, DISABLE_AUTOUPDATER: '1', ...(opts.env || {}) });
  let plan = null; let planErr = null; let sinkInfo = 'none'; let trustOk = null;
  withAppHome(home, () => {
    let sink = null;
    if (opts.sink !== false && spawnPromptFile) {
      const bin = engineInstall.resolveBinary('claude', env);
      const t0 = Date.now();
      let logged = '';
      sink = spawnPromptFile.createSink({ engine: 'claude', bin, env, home: appDataDir(home), log: (l) => { logged = l.slice(0, 300); } });
      sinkInfo = `${sink ? 'sink' : 'NO sink'} (${Date.now() - t0} ms) ${logged}`;
    }
    try {
      plan = agentRunner.buildSpawn({ command: 'claude', agentId: `probe-${arm}`, cwd: work, disallowSubagent: true, ...(opts.spawn || {}) },
        env, ARGS.app, sink ? { promptFile: sink } : {});
    } catch (e) { planErr = String(e && e.message || e).slice(0, 400); }
    // main.js does this right after buildSpawn (plan.trust.pending → ensureEngineTrusted).
    if (plan && plan.trust && plan.trust.pending && opts.trust !== false) trustOk = agentRunner.ensureEngineTrusted(plan.key, plan.cwd, plan.env);
  });
  if (!plan) return { plan_error: planErr, sink: sinkInfo };
  const trustKeys = (() => { try { return Object.keys(JSON.parse(fs.readFileSync(path.join(home, '.claude.json'), 'utf8')).projects || {}); } catch { return null; } })();
  const target = paneTarget(plan);
  if (!target) return { resolved: null, plan_file: plan.file, sink: sinkInfo };
  const argvShape = plan.argv.map((a) => (a.startsWith('-') ? a : a.length > 40 ? `<${a.length} ch${/\n/.test(a) ? ', multi-line' : ''}>` : a.replace(/[0-9a-f-]{36}/, '<uuid>')));
  const cmdLine = typeof target.argv === 'string' ? target.argv : target.argv.join(' ');
  const s = spawnPane(target.file, target.argv, { cwd: work, env: plan.env, cols: 120, rows: 32 });
  const box = () => /❯|Try "|for shortcuts/.test(liveText(s));
  await waitFor(() => s.exit || box(), opts.waitMs || 30000, 250);
  const boxMs = box() ? Date.now() - s.startedAt : null;
  let typed = null;
  if (!s.exit && opts.type) {
    const needle = `probe${Math.random().toString(36).slice(2, 8)}`;
    s.t.write(`Probe teslim metni ${needle}`);
    await sleep(2500);
    typed = { needle, in_box: liveText(s).includes(needle) };
  }
  await waitFor(() => s.exit, opts.lingerMs || 8000, 250);
  dumpActive(s, `claude-${label}-${arm}`);
  const text = cleanText(s.raw);
  fs.writeFileSync(path.join(ARGS.out, `claude-${label}-${arm}.text.txt`), `${text.slice(0, 6000)}\n`);
  const alive = !s.exit;
  const before = alive ? descendants(s.t.pid) : [];
  if (alive) treeKill.killPaneTreesSync([s.t]);
  await waitFor(() => s.exit, 10000);
  await sleep(1500);
  const left = stillAlive(before); reap(left);
  return {
    sink: sinkInfo, spawn: path.basename(target.file), bin: path.basename(target.bin), argv: argvShape,
    cmdline_chars: cmdLine.length, cmdline_has_newline: /\n/.test(cmdLine),
    trust_written: trustOk, trust_keys_before: trustKeys, trust_keys_after: (() => { try { return Object.keys(JSON.parse(fs.readFileSync(path.join(home, '.claude.json'), 'utf8')).projects || {}); } catch { return null; } })(),
    trust_dialog: /trust this folder|Quick safety check|Do you trust/i.test(cleanText(s.raw)),
    alive, exit: alive ? null : s.exit, bytes: s.bytes, box_ms: boxMs, typed,
    // The app's own reading of this exit (main.js onExit): a resume pane that died young with
    // the engine's "no such session" line is replaced by a fresh pane with the same identity.
    dead_session_exit: !alive && typeof agentRunner.isDeadSessionExit === 'function'
      ? agentRunner.isDeadSessionExit({ buffer: s.raw, exitCode: s.exit && s.exit.code, uptimeMs: s.exit && s.exit.ms })
      : null,
    text_tail: text.replace(/\s+/g, ' ').trim().slice(-700), leftover: left.map((p) => p.name),
  };
}
async function scenarioClaude() {
  const want = process.env.PROBE_CLAUDE_ARMS ? process.env.PROBE_CLAUDE_ARMS.split(',') : null;
  const arms = [
    ['worker', { type: true }],
    ['worker-nosink', { sink: false, type: true }],
    ['worker-fresh-home', { onboarded: false }],
    ['resume-missing', { spawn: { resume: true, sessionId: '11111111-2222-4333-8444-555555555555' } }],
  ].filter(([a]) => !want || want.includes(a));
  for (const { label, dir } of ARGS.claude) {
    for (const [arm, opts] of arms) {
      let r;
      try { r = await claudeArm(label, dir, arm, opts); } catch (e) { r = { error: String(e && e.stack || e).slice(0, 1200) }; }
      if (arm === 'resume-missing') {
        // AS-4437: Claude Code exits 1 with "No conversation found" for a session that is not on
        // disk; that is the engine's answer, not a crash. The app's contract is the next step:
        // main.js recognises the exit (agentRunner.isDeadSessionExit) and spawns the same identity
        // FRESH ({...resumeOpts, resume:false, sessionId:undefined}). The arm measures both steps.
        // (Until 15.10 the arm passed only because the pane sat on the trust dialog and never
        // looked the session up: text_tail of run 38740262409 is "Quick safety check".)
        let fresh = null;
        if (!r.alive && r.dead_session_exit === true) {
          try { fresh = await claudeArm(label, dir, `${arm}-fresh`, { ...opts, spawn: { ...opts.spawn, resume: false, sessionId: undefined } }); } catch (e) { fresh = { error: String(e && e.stack || e).slice(0, 1200) }; }
        }
        r = { ...r, fresh_fallback: fresh && { alive: fresh.alive, exit: fresh.exit, argv: fresh.argv, trust_dialog: fresh.trust_dialog, text_tail: fresh.text_tail, error: fresh.error } };
        report(`claude-${label}-${arm}`, (!!r.alive && !r.trust_dialog) || (r.dead_session_exit === true && !!fresh && !!fresh.alive && !fresh.trust_dialog), r);
        continue;
      }
      // Measured, not judged by the arm: an arm passes when the pane is alive at the end
      // (and typed text reached the box). A death is the finding.
      report(`claude-${label}-${arm}`, !!r.alive && (!r.typed || r.typed.in_box), r);
    }
  }
}

// ---------- cldeliver ----------
// The leader's pane is a real Claude Code pane. The app writes a team-chat job into it only
// when its delivery gate reads the pane as idle: agentxDeliver.paneStateOf({bytes, buffer,
// ghost}) === 'idle', buffer = paneScreen.composerLines(). Measured per width and per screen:
//   idle         fresh session, empty input box
//   after-model  the user ran /model and kept the current model (local picker, no model call)
//   after-reply  the user typed a line in the pane itself (the FAKE key is rejected: an error line)
// For each: the gate state (with and without the Windows ghost context the app passes when
// nobody touched the box), the reader's verdict + branch, the bottom rows of the box, the wrap
// flags, and the raw pty stream for replay. On 'idle' the app's own writer (deliverPrompt) puts
// a job in the box; the Enter key write is swallowed, so nothing is sent.
async function scenarioClDeliver() {
  const xd = appOpt('agentxDeliver.cjs');
  const dp = appOpt('deliverPrompt.cjs');
  const widths = (process.env.PROBE_CLD_COLS || '120,60').split(',').map(Number).filter((n) => n >= 20 && n <= 300);
  const wantArms = (process.env.PROBE_CLD_ARMS || 'idle,after-model,after-reply').split(',');
  const wantLabels = process.env.PROBE_CLD_LABELS ? process.env.PROBE_CLD_LABELS.split(',') : null;
  const gateOf = (s) => {
    const buffer = composerText(s);
    const out = {};
    const st = (ghost) => { try { return xd.paneStateOf({ bytes: s.bytes, buffer, ...(ghost ? { ghost } : {}) }); } catch (e) { return `error: ${String(e && e.message).slice(0, 120)}`; } };
    out.state = st(null);
    out.state_ghost = IS_WIN ? st({ machineText: null }) : null;
    const dg = (o) => { try { const d = composer.composerDiag(buffer, o); return { verdict: d.verdict, branch: d.branch, engine: d.engine || null }; } catch (e) { return { error: String(e && e.message).slice(0, 120) }; } };
    out.diag = dg({ ignoreRunning: true });
    out.diag_engine = dg({ ignoreRunning: true, engine: 'claude' });
    out.tail = buffer.split('\n').slice(-8);
    return out;
  };
  for (const { label, dir } of ARGS.claude) {
    if (wantLabels && !wantLabels.includes(label)) continue;
    for (const cols of widths) {
      for (const arm of wantArms) {
        const id = `cldeliver-${label}-c${cols}-${arm}`;
        if (xd.loadError || typeof xd.paneStateOf !== 'function') { report(id, false, { error: 'agentxDeliver not loadable', detail: xd.loadError || null }); continue; }
        const { home, work } = claudeHome(`cld-${label}-${cols}-${arm}`, true);
        const env = envFor(home, dir, { ANTHROPIC_API_KEY: FAKE_ANTHROPIC, DISABLE_AUTOUPDATER: '1' });
        let plan = null; let planErr = null;
        withAppHome(home, () => {
          let sink = null;
          if (spawnPromptFile) { try { sink = spawnPromptFile.createSink({ engine: 'claude', bin: engineInstall.resolveBinary('claude', env), env, home: appDataDir(home), log: () => {} }); } catch { sink = null; } }
          try { plan = agentRunner.buildSpawn({ command: 'claude', agentId: `probe-cld-${arm}`, cwd: work, disallowSubagent: true }, env, ARGS.app, sink ? { promptFile: sink } : {}); } catch (e) { planErr = String(e && e.message || e).slice(0, 300); }
          if (plan && plan.trust && plan.trust.pending) { try { agentRunner.ensureEngineTrusted(plan.key, plan.cwd, plan.env); } catch { /* measured below */ } }
        });
        const target = plan ? paneTarget(plan) : null;
        if (!target) { report(id, false, { plan_error: planErr, resolved: null }); continue; }
        const s = spawnPane(target.file, target.argv, { cwd: work, env: plan.env, cols, rows: 32, rawCap: 8 << 20 });
        const box = () => /❯|Try "|for shortcuts|bypass permissions/.test(liveText(s));
        await waitFor(() => s.exit || box(), 45000, 250);
        const boxMs = box() ? Date.now() - s.startedAt : null;
        await sleep(5000);
        const steps = [];
        if (!s.exit && arm === 'after-model') {
          s.t.write('/model'); await sleep(1200); s.t.write('\r'); await sleep(3000);
          steps.push({ at: 'picker-open', ...gateOf(s) });
          s.t.write('\r'); await sleep(3000);
        } else if (!s.exit && arm === 'after-reply') {
          s.t.write('merhaba'); await sleep(800); s.t.write('\r'); await sleep(12000);
        }
        // Poll the gate like the app does (300 ms, here 20 s: the app's own fresh cap is 9 s).
        let gate = gateOf(s); let firstIdleMs = gate.state === 'idle' ? 0 : null; const t0 = Date.now();
        const seen = new Set([`${gate.state}|${gate.diag.verdict}|${gate.diag.branch}`]);
        while (Date.now() - t0 < 20000 && !s.exit) {
          await sleep(300); const g = gateOf(s);
          seen.add(`${g.state}|${g.diag.verdict}|${g.diag.branch}`);
          if (g.state === 'idle' && firstIdleMs == null) firstIdleMs = Date.now() - t0;
          gate = g;
        }
        fs.writeFileSync(path.join(ARGS.out, `${id}.composer.txt`), `${composerText(s)}\n`);
        fs.writeFileSync(path.join(ARGS.out, `${id}.screen.txt`), `${liveText(s)}\n`);
        let deliver = null; let jobOnScreen = null; let swallowed = 0;
        if (gate.state === 'idle' && arm === 'idle' && !dp.loadError && typeof dp.deliverPrompt === 'function') {
          const job = `CLDELIVER probe job ${label} ${cols}`;
          const io = {
            readPaneBuffer: () => composerText(s),
            writePane: (_id, data) => { if (data === '\r' || data === '\r\n') { swallowed += 1; return true; } s.t.write(data); return true; },
            sleep, now: () => Date.now(), livePaneCount: () => 1, platform: process.platform,
            bracketedPasteMode: () => { const on = s.raw.lastIndexOf('\x1b[?2004h'); return on < 0 ? null : on > s.raw.lastIndexOf('\x1b[?2004l'); },
            log: () => {},
          };
          try {
            const r = await Promise.race([dp.deliverPrompt(id, job, { mode: 'auto', label: 'probe', bracketed: 'always', a4: true }, io), sleep(60000).then(() => ({ outcome: 'probe-timeout' }))]);
            deliver = { outcome: r && r.outcome, reason: r && r.reason };
          } catch (e) { deliver = { error: String(e && e.message).slice(0, 200) }; }
          await sleep(2500);
          jobOnScreen = liveText(s).replace(/\s+/g, ' ').includes(job);
        }
        const wrap = dumpRawAndWrap(s, id);
        const alive = !s.exit;
        const kids = alive ? descendants(s.t.pid) : [];
        if (alive) treeKill.killPaneTreesSync([s.t]);
        await waitFor(() => s.exit, 10000);
        await sleep(1500);
        const left = stillAlive(kids); reap(left);
        report(id, gate.state === 'idle', {
          expect: 'the app\'s delivery gate reads the waiting Claude pane as idle',
          cols, arm, box_ms: boxMs, alive, first_idle_ms: firstIdleMs, final: gate, seen: [...seen], steps,
          deliver, enter_swallowed: swallowed, job_on_screen: jobOnScreen, wrap, conpty_dll: CONPTY_DLL, overlay: ARGS.overlay ? ARGS.overlayFiles : null,
          leftover: left.map((p) => p.name),
        });
      }
    }
  }
}

// ---------- clhook ----------
// The app's second source of truth for a team-chat job: Claude Code's OWN hooks. The shipped
// pane is built by the app (agentRunner.buildSpawn adds its `--settings` with the Stop and
// UserPromptSubmit hooks); the hooks post to a local bridge the way the app's main process
// receives them (AGENTSPACE_PANE_ID + bridge port/token in the pane env). Here the bridge is a
// tiny local server in this probe. Measured per width: does each hook event carry THIS pane's
// id, how long after Enter does the prompt receipt arrive, does its prompt signature contain
// the job, and what does the app's screen reader say at the same moment (blind or not).
// Enter IS sent here: the FAKE key is rejected, so nothing reaches a model (same as
// claude after-reply). Only event names, pane ids, times, lengths and booleans are saved:
// no prompt text leaves the bridge.
async function scenarioClHook() {
  const http = require('node:http');
  const crypto = require('node:crypto');
  const xd = appOpt('agentxDeliver.cjs');
  const widths = (process.env.PROBE_CLD_COLS || '120,60').split(',').map(Number).filter((n) => n >= 20 && n <= 300);
  const fold = (x) => String(x || '').replace(/\s+/g, ' ').trim();
  for (const { label, dir } of ARGS.claude) {
    for (const cols of widths) {
      const id = `clhook-${label}-c${cols}`;
      const paneId = `p-clhook-${label}-${cols}`;
      const token = crypto.randomBytes(16).toString('hex');
      const events = [];
      let currentJob = '';
      const srv = http.createServer((req, res) => {
        let b = '';
        req.on('data', (d) => { b += d; if (b.length > 70000) req.destroy(); });
        req.on('end', () => {
          let j = null; try { j = JSON.parse(b); } catch { j = null; }
          const probe = j && typeof j.promptProbe === 'string' ? j.promptProbe : null;
          events.push({
            t: Date.now(), auth: req.headers.authorization === `Bearer ${token}`, path: req.url,
            event: j && j.event, pane_ok: !!j && j.paneId === paneId, has_pane: !!(j && j.paneId),
            has_agent: !!(j && j.agentId), probe_len: probe == null ? null : probe.length,
            probe_has_job: probe == null ? null : (!!currentJob && fold(probe).includes(currentJob)),
          });
          res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"ok":true}');
        });
      });
      await new Promise((r) => srv.listen(0, '127.0.0.1', r));
      const port = srv.address().port;
      const { home, work } = claudeHome(`clh-${label}-${cols}`, true);
      const env = envFor(home, dir, { ANTHROPIC_API_KEY: FAKE_ANTHROPIC, DISABLE_AUTOUPDATER: '1' });
      let plan = null; let planErr = null;
      withAppHome(home, () => {
        let sink = null;
        if (spawnPromptFile) { try { sink = spawnPromptFile.createSink({ engine: 'claude', bin: engineInstall.resolveBinary('claude', env), env, home: appDataDir(home), log: () => {} }); } catch { sink = null; } }
        try { plan = agentRunner.buildSpawn({ command: 'claude', agentId: `probe-clh-${cols}`, cwd: work, disallowSubagent: true }, env, ARGS.app, sink ? { promptFile: sink } : {}); } catch (e) { planErr = String(e && e.message || e).slice(0, 300); }
        if (plan && plan.trust && plan.trust.pending) { try { agentRunner.ensureEngineTrusted(plan.key, plan.cwd, plan.env); } catch { /* measured below */ } }
      });
      const target = plan ? paneTarget(plan) : null;
      if (!target) { srv.close(); report(id, false, { plan_error: planErr, resolved: null }); continue; }
      const settingsIdx = plan.argv.indexOf('--settings');
      let hookEvents = null;
      try { hookEvents = settingsIdx >= 0 ? Object.keys(JSON.parse(fs.readFileSync(plan.argv[settingsIdx + 1], 'utf8')).hooks || {}).sort() : null; } catch { hookEvents = null; }
      const paneEnv = { ...plan.env, AGENTSPACE_PANE_ID: paneId, AGENTSPACE_BRIDGE_PORT: String(port), AGENTSPACE_BRIDGE_TOKEN: token };
      for (const k of Object.keys(paneEnv)) if (/^AGENT[_]?DESK_(BRIDGE|PANE)/.test(k)) delete paneEnv[k];
      const s = spawnPane(target.file, target.argv, { cwd: work, env: paneEnv, cols, rows: 32, rawCap: 8 << 20 });
      const box = () => /❯|Try "|for shortcuts|bypass permissions/.test(liveText(s));
      await waitFor(() => s.exit || box(), 45000, 250);
      const boxMs = box() ? Date.now() - s.startedAt : null;
      await sleep(5000);
      const reader = () => {
        const buffer = composerText(s);
        let state = null; try { state = xd.paneStateOf({ bytes: s.bytes, buffer }); } catch (e) { state = `error: ${String(e && e.message).slice(0, 80)}`; }
        let diag = null; try { const d = composer.composerDiag(buffer, { ignoreRunning: true, engine: 'claude' }); diag = { verdict: d.verdict, branch: d.branch }; } catch { diag = null; }
        return { state, diag };
      };
      const jobs = [];
      for (let n = 1; n <= 2 && !s.exit; n++) {
        const job = `CLHOOK probe job ${n} ${label} ${cols} ${crypto.randomBytes(3).toString('hex')}`;
        currentJob = job;
        const before = reader();
        const from = events.length;
        const writtenAt = Date.now();
        s.t.write(`\x1b[200~${job}\x1b[201~`);
        await sleep(700);
        const enterAt = Date.now();
        s.t.write('\r');
        await waitFor(() => events.slice(from).some((e) => e.event === 'user-prompt-submit' && e.pane_ok), 15000, 50);
        const rc = events.slice(from).find((e) => e.event === 'user-prompt-submit' && e.pane_ok) || null;
        await waitFor(() => events.slice(from).some((e) => /stop/.test(String(e.event)) && e.pane_ok), 30000, 100);
        const st = events.slice(from).find((e) => /stop/.test(String(e.event)) && e.pane_ok) || null;
        const after = reader();
        jobs.push({
          n, reader_before: before, reader_after: after,
          receipt_ms_after_enter: rc ? rc.t - enterAt : null, receipt_ms_after_write: rc ? rc.t - writtenAt : null,
          receipt_signed: rc ? rc.probe_has_job : null, stop_ms_after_enter: st ? st.t - enterAt : null,
          events: events.slice(from).map((e) => ({ dt: e.t - enterAt, event: e.event, pane_ok: e.pane_ok, auth: e.auth })),
        });
        await sleep(3000);
      }
      currentJob = '';
      const wrap = dumpRawAndWrap(s, id);
      const alive = !s.exit;
      const kids = alive ? descendants(s.t.pid) : [];
      if (alive) treeKill.killPaneTreesSync([s.t]);
      await waitFor(() => s.exit, 10000);
      await sleep(1500);
      const left = stillAlive(kids); reap(left);
      srv.close();
      fs.writeFileSync(path.join(ARGS.out, `${id}.events.json`), `${JSON.stringify(events.map((e) => ({ ...e, t: e.t - s.startedAt })), null, 1)}\n`);
      const allPane = events.length > 0 && events.every((e) => e.pane_ok && e.auth);
      const pass = jobs.length === 2 && allPane && jobs.every((j) => j.receipt_ms_after_enter != null && j.receipt_ms_after_enter <= 10000 && j.receipt_signed === true);
      report(id, pass, {
        expect: 'every hook event carries this pane id; the prompt receipt of each job arrives within 10 s of Enter and its signature contains the job',
        cols, box_ms: boxMs, hook_events_in_settings: hookEvents, events_total: events.length, all_events_this_pane: allPane,
        jobs, wrap, conpty_dll: CONPTY_DLL, leftover: left.map((p) => p.name),
      });
    }
  }
}

// ---------- clstop ----------
// AS-4615: does the app's screen reader still say "running" AFTER a real Claude turn ends?
// A real turn needs a model; the free runner has no key. So Claude talks to a LOCAL fake
// Messages API (ANTHROPIC_BASE_URL → 127.0.0.1): it streams a short reply after a delay, so
// the TUI shows its real spinner ("esc to interrupt"), then ends the turn and the Stop hook
// fires. Nothing leaves the machine; the key is a made-up one. Saved: event names, times,
// byte offsets of the raw stream at each event, reader states. No prompt text is saved.
async function scenarioClStop() {
  const http = require('node:http');
  const crypto = require('node:crypto');
  const xd = appOpt('agentxDeliver.cjs');
  const widths = (process.env.PROBE_CLS_COLS || '120,60').split(',').map(Number).filter((n) => n >= 20 && n <= 300);
  const delayMs = Number(process.env.PROBE_CLS_DELAY_MS || 4000);
  const sse = (ev, data) => `event: ${ev}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const { label, dir } of ARGS.claude) {
    for (const cols of widths) {
      const id = `clstop-${label}-c${cols}`;
      const paneId = `p-clstop-${label}-${cols}`;
      const token = crypto.randomBytes(16).toString('hex');
      const events = [];
      const api = [];
      let s = null;
      const at = () => (s ? { raw_off: s.raw.length, bytes: s.bytes, quiet_ms: s.lastDataAt ? Date.now() - s.lastDataAt : null } : {});
      const bridge = http.createServer((req, res) => {
        let b = '';
        req.on('data', (d) => { b += d; if (b.length > 70000) req.destroy(); });
        req.on('end', () => {
          let j = null; try { j = JSON.parse(b); } catch { j = null; }
          events.push({ t: Date.now(), auth: req.headers.authorization === `Bearer ${token}`, event: j && j.event, pane_ok: !!j && j.paneId === paneId, ...at() });
          res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"ok":true}');
        });
      });
      const fake = http.createServer((req, res) => {
        let b = '';
        req.on('data', (d) => { b += d; if (b.length > 4 << 20) req.destroy(); });
        req.on('end', () => {
          const p = String(req.url || '').split('?')[0];
          let j = null; try { j = JSON.parse(b); } catch { j = null; }
          api.push({ t: Date.now(), method: req.method, path: p, stream: !!(j && j.stream), model: j && typeof j.model === 'string' ? j.model.replace(/[^a-z0-9.-]/gi, '').slice(0, 40) : null });
          if (req.method === 'POST' && p === '/v1/messages/count_tokens') { res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"input_tokens":12}'); return; }
          if (req.method !== 'POST' || p !== '/v1/messages') { res.writeHead(404, { 'content-type': 'application/json' }); res.end('{"type":"error","error":{"type":"not_found_error","message":"probe"}}'); return; }
          const model = (j && j.model) || 'claude-probe';
          const msg = { id: `msg_${crypto.randomBytes(6).toString('hex')}`, type: 'message', role: 'assistant', model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 12, output_tokens: 1 } };
          if (!(j && j.stream)) {
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ ...msg, content: [{ type: 'text', text: 'OK' }], stop_reason: 'end_turn', usage: { input_tokens: 12, output_tokens: 2 } }));
            return;
          }
          res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' });
          res.write(sse('message_start', { type: 'message_start', message: msg }));
          setTimeout(() => {
            res.write(sse('content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }));
            res.write(sse('content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'PROBE-OK' } }));
            res.write(sse('content_block_stop', { type: 'content_block_stop', index: 0 }));
            res.write(sse('message_delta', { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 3 } }));
            res.end(sse('message_stop', { type: 'message_stop' }));
          }, delayMs);
        });
      });
      await new Promise((r) => bridge.listen(0, '127.0.0.1', r));
      await new Promise((r) => fake.listen(0, '127.0.0.1', r));
      const { home, work } = claudeHome(`cls-${label}-${cols}`, true);
      const env = envFor(home, dir, { ANTHROPIC_API_KEY: FAKE_ANTHROPIC, ANTHROPIC_BASE_URL: `http://127.0.0.1:${fake.address().port}`, DISABLE_AUTOUPDATER: '1', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1' });
      let plan = null; let planErr = null;
      withAppHome(home, () => {
        let sink = null;
        if (spawnPromptFile) { try { sink = spawnPromptFile.createSink({ engine: 'claude', bin: engineInstall.resolveBinary('claude', env), env, home: appDataDir(home), log: () => {} }); } catch { sink = null; } }
        try { plan = agentRunner.buildSpawn({ command: 'claude', agentId: `probe-cls-${cols}`, cwd: work, disallowSubagent: true }, env, ARGS.app, sink ? { promptFile: sink } : {}); } catch (e) { planErr = String(e && e.message || e).slice(0, 300); }
        if (plan && plan.trust && plan.trust.pending) { try { agentRunner.ensureEngineTrusted(plan.key, plan.cwd, plan.env); } catch { /* measured below */ } }
      });
      const target = plan ? paneTarget(plan) : null;
      if (!target) { bridge.close(); fake.close(); report(id, false, { plan_error: planErr }); continue; }
      const paneEnv = { ...plan.env, AGENTSPACE_PANE_ID: paneId, AGENTSPACE_BRIDGE_PORT: String(bridge.address().port), AGENTSPACE_BRIDGE_TOKEN: token };
      for (const k of Object.keys(paneEnv)) if (/^AGENT[_]?DESK_(BRIDGE|PANE)/.test(k)) delete paneEnv[k];
      s = spawnPane(target.file, target.argv, { cwd: work, env: paneEnv, cols, rows: 32, rawCap: 8 << 20 });
      s.lastDataAt = 0;
      s.t.onData(() => { s.lastDataAt = Date.now(); });
      const box = () => /❯|Try "|for shortcuts|bypass permissions/.test(liveText(s));
      await waitFor(() => s.exit || box(), 45000, 250);
      const boxMs = box() ? Date.now() - s.startedAt : null;
      await sleep(5000);
      const reader = () => {
        const buffer = composerText(s);
        let state = null; try { state = xd.paneStateOf({ bytes: s.bytes, buffer }); } catch (e) { state = `error: ${String(e && e.message).slice(0, 80)}`; }
        let diag = null; try { const d = composer.composerDiag(buffer, { ignoreRunning: true, engine: 'claude' }); diag = { verdict: d.verdict, branch: d.branch }; } catch { diag = null; }
        let rawScan = null; try { rawScan = composer.composerScan(s.raw); } catch { rawScan = null; }
        return { state, diag, raw_scan: rawScan, ...at() };
      };
      const jobs = [];
      for (let n = 1; n <= 3 && !s.exit; n++) {
        const job = `CLSTOP probe job ${n} ${label} ${cols} ${crypto.randomBytes(3).toString('hex')}`;
        const before = reader();
        const from = events.length;
        const writtenAt = Date.now();
        s.t.write(`\x1b[200~${job}\x1b[201~`);
        await sleep(700);
        const enterAt = Date.now();
        s.t.write('\r');
        await sleep(Math.min(1500, delayMs / 2));
        const during = reader();
        await waitFor(() => events.slice(from).some((e) => e.event === 'stop' && e.pane_ok), 30000, 50);
        const st = events.slice(from).find((e) => e.event === 'stop' && e.pane_ok) || null;
        const atStop = reader();
        await sleep(1500);
        const after = reader();
        const rc = events.slice(from).find((e) => e.event === 'user-prompt-submit' && e.pane_ok) || null;
        jobs.push({
          n, reader_before: before, reader_during: during, reader_at_stop: atStop, reader_after_1500: after,
          receipt_ms_after_write: rc ? rc.t - writtenAt : null, stop_ms_after_enter: st ? st.t - enterAt : null,
          events: events.slice(from).map((e) => ({ dt: e.t - enterAt, t_ms: e.t - s.startedAt, event: e.event, pane_ok: e.pane_ok, auth: e.auth, raw_off: e.raw_off, quiet_ms: e.quiet_ms })),
        });
        await sleep(1500);
      }
      const wrap = dumpRawAndWrap(s, id);
      const alive = !s.exit;
      const kids = alive ? descendants(s.t.pid) : [];
      if (alive) treeKill.killPaneTreesSync([s.t]);
      await waitFor(() => s.exit, 10000);
      await sleep(1500);
      const left = stillAlive(kids); reap(left);
      bridge.close(); fake.close();
      fs.writeFileSync(path.join(ARGS.out, `${id}.api.json`), `${JSON.stringify(api.map((a) => ({ ...a, t: a.t - s.startedAt })), null, 1)}\n`);
      // Previous turn's Stop → this job's prompt receipt (the app's 10 s delivery window).
      for (let i = 1; i < jobs.length; i++) {
        const st = jobs[i - 1].events.find((e) => e.event === 'stop' && e.pane_ok);
        const rc = jobs[i].events.find((e) => e.event === 'user-prompt-submit' && e.pane_ok);
        jobs[i].receipt_ms_after_prev_stop = st && rc ? rc.t_ms - st.t_ms : null;
      }
      const turned = jobs.length === 3 && jobs.every((j) => j.stop_ms_after_enter != null) && jobs.slice(1).every((j) => j.receipt_ms_after_prev_stop != null && j.receipt_ms_after_prev_stop <= 10000);
      const stale = jobs.filter((j) => j.reader_after_1500.state === 'busy').length;
      report(id, turned, {
        expect: 'three real turns against a local fake API: each job gets a Stop hook and the next job\'s receipt comes within 10 s of the previous Stop; the reader state 1.5 s after Stop is recorded (busy = stale)',
        cols, delay_ms: delayMs, box_ms: boxMs, api_calls: api.length, stale_busy_after_stop: stale,
        jobs, wrap, conpty_dll: CONPTY_DLL, leftover: left.map((p) => p.name),
      });
    }
  }
}

// ---------- agyping ----------
// Antigravity "signed in -> connected" check, run by the app's own engineAuthGate with a FAKE
// agy binary: a .cmd shim (like an npm-installed CLI) that prints a canned answer to `-p` and
// counts its calls. No account, no network, nothing reaches Google. The app's binary override
// (AGENTSPACE_FAKE_ENGINE_BIN) points the gate at the fake. Each arm has its own made-up home
// (USERPROFILE), so the home folder in the fake's error line is a real Windows path built by
// the OS (os.homedir()), with a space and non-ASCII letters in the user name.
// All names are MADE UP (Ayşe Örnekoğlu, ayse.ornek@example.com); the token is not a real token.
const AGY_ARMS = {
  ok: { user: 'Ayse', lines: null, expect: 'bagli' },
  D0: { user: 'Ayse', home: true, lines: (h) => [`Loading credentials from ${h}\\.gemini\\antigravity-cli\\oauth.json`, `Error: 403 PERMISSION_DENIED: The caller does not have permission (account ayse.ornek@example.com) at ${h}\\.gemini\\antigravity-cli\\oauth.json`], forbid: ['Ayse', 'ayse.ornek@example.com'] },
  D1: { user: 'Ayşe Örnekoğlu', home: true, lines: (h) => [`Error: 403 PERMISSION_DENIED: cannot read ${h}\\.gemini\\antigravity-cli\\oauth.json`], forbid: ['Ayşe', 'Örnekoğlu'] },
  D2: { user: 'Ayşe Örnekoğlu', home: true, lines: (h) => [JSON.stringify({ error: { code: 403, status: 'PERMISSION_DENIED', path: `${h}\\.gemini\\antigravity-cli\\oauth.json` } })], forbid: ['Ayşe', 'Örnekoğlu'] },
  D3: { user: 'Ayse', lines: () => ['\u001b[2K\rConnecting... \rConnecting... ', '\u001b[33mwarning\u001b[0m: telemetry disabled', '\u001b[31mError: 401 UNAUTHENTICATED\u001b[0m Authorization: Bearer ya29.a0AfB_byC9xQ7mZ-ExampleOnly_NotARealToken_4f3e2d1c0b9a8 for Ayse.Ornek+AGY@Example.COM'], forbid: ['ya29.a0AfB_byC9xQ7mZ-ExampleOnly_NotARealToken_4f3e2d1c0b9a8', 'Ayse.Ornek+AGY@Example.COM', 'Ornek+AGY'] },
  // The OS builds the line: Node's own ENOENT message for the credentials file under the home.
  D4: { user: 'Ayşe Örnekoğlu', home: true, lines: 'os-error', forbid: ['Ayşe', 'Örnekoğlu'] },
};
// The fake is STRICT (scripts/fakeAgy.cjs): only the real agy 1.4.12 flags pass; any other flag
// gets the real "flags provided but not defined: -X" line and exit 2, so a release whose check
// sends a flag the real agy does not know goes red here, as it would on every customer machine.
const FAKE_AGY = require('./fakeAgy.cjs');
function fakeAgy(dir) {
  return FAKE_AGY.writeFakeAgy(dir, process.env.PROBE_NODE || 'node', IS_WIN);
}
function readAgyCalls(file) {
  try { return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)); } catch { return []; }
}
async function scenarioAgyPing() {
  const gate = appOpt('engineAuthGate.cjs');
  if (gate.loadError || typeof gate.verifyEngine !== 'function' || typeof gate.decorateStatus !== 'function') {
    report('agyping-load', false, { error: 'engineAuthGate not loadable', loadError: gate.loadError || null });
    return;
  }
  const binDir = isoHome('agy-bin');
  const bin = fakeAgy(binDir);
  // Control: the fake itself rejects the broken argv and accepts the real form. If this is red,
  // the fake (not the app) is wrong and the arms below prove nothing.
  {
    const st = FAKE_AGY.selfTest(bin, { ...process.env, AGY_FAKE_CALLS: path.join(binDir, 'selftest.jsonl') });
    report('agyping-strict', st.pass, { expect: 'strict fake: `-o text` -> exit 2 "flags provided but not defined: -o"; `--output-format text` -> OK; bad value -> exit 2; --version -> 1.4.12', fake_version: FAKE_AGY.AGY_VERSION, arms: st.arms });
  }
  for (const [arm, spec] of Object.entries(AGY_ARMS)) {
    const id = `agyping-${arm}`;
    const box = isoHome(`agy-${arm}`);
    const calls = path.join(box, 'calls.jsonl');
    // The fake's home (what os.homedir() returns in it) is this platform's; the canned lines
    // always carry the Windows form, as a Windows engine prints them.
    const home = IS_WIN ? `C:\\Users\\${spec.user}` : `/Users/${spec.user}`;
    const lines = typeof spec.lines === 'function' ? spec.lines(`C:\\Users\\${spec.user}`) : [];
    const env = {
      ...process.env, USERPROFILE: home, HOME: home,
      APPDATA: path.join(box, 'AppData', 'Roaming'), LOCALAPPDATA: path.join(box, 'AppData', 'Local'),
      AGENTSPACE_FAKE_ENGINE_BIN: '1', AGENTSPACE_ENGINE_BIN_ANTIGRAVITY: bin,
      AGY_FAKE_CALLS: calls, AGY_FAKE_MODE: spec.lines === 'os-error' ? 'os-error' : arm === 'ok' ? 'ok' : 'lines',
      AGY_FAKE_LINES: JSON.stringify(lines),
    };
    // The status row the app reads before the check: installed, signed in, not checked yet.
    const row = { engine: 'antigravity', installed: true, loggedIn: true, flow: 'external' };
    const deps = { env, statusRow: row, cwd: box, probeTimeoutMs: 60000, platform: process.platform };
    let before = null; let res = null; let after = null; let after2 = null; let err = null;
    try {
      gate.forgetVerification('antigravity');
      before = gate.decorateStatus(row, deps);
      res = await gate.verifyEngine('antigravity', deps);
      after = gate.decorateStatus(row, deps);
      await sleep(3000); // idle: no new check may start by itself
      after2 = gate.decorateStatus(row, deps);
    } catch (e) { err = String(e && e.stack || e).slice(0, 1200); }
    const callRecs = readAgyCalls(calls).filter((c) => c.argv0 === '-p');
    const nCalls = callRecs.length;
    // What the app sent: flag names only (no prompt text) and the fake's flag error, if any.
    const sent = callRecs.map((c) => ({ flags: c.flags || null, flag_error: c.err || null }));
    const flagErrors = sent.filter((c) => c.flag_error).map((c) => c.flag_error);
    const pick = (o) => (o ? { kurulumDurumu: o.kurulumDurumu, verified: o.verified, verifyUntried: o.verifyUntried, verifyError: o.verifyError, verifyReason: o.verifyReason, verifyDetail: o.verifyDetail } : null);
    const shown = (after && after.verifyDetail) || '';
    const leaked = (spec.forbid || []).filter((w) => shown.includes(w) || (res && String(res.satir || '').includes(w)));
    let pass; let expect;
    if (arm === 'ok') {
      expect = "before 'girisli' (untried), one check, then 'bagli' with no error";
      pass = !err && flagErrors.length === 0 && before && before.kurulumDurumu === 'girisli' && before.verifyUntried === true
        && res && res.verified === true && after && after.kurulumDurumu === 'bagli' && after.verified === true && !after.verifyError && nCalls === 1;
    } else {
      expect = "one check; reason 'ret'; engine line shown with the home folder -> ~ (arms with a path) and e-mail/token masked; settings row == setup row; no new check when idle";
      pass = !err && flagErrors.length === 0 && res && res.verified === false && res.neden === 'ret' && nCalls === 1
        && after && after.verified === false && after.verifyReason === res.neden && after.verifyDetail === res.satir && after.verifyError === res.error
        && !!res.satir && leaked.length === 0 && (!spec.home || /~/.test(res.satir)) && !/\u001b/.test(res.satir)
        && JSON.stringify(pick(after)) === JSON.stringify(pick(after2));
    }
    report(id, !!pass, {
      expect, user_dir: arm === 'ok' ? null : (spec.user.includes(' ') ? 'spaced, non-ASCII' : 'plain'),
      checks_run: nCalls, sent, flag_errors: flagErrors, result: res ? { verified: res.verified, error: res.error, neden: res.neden, satir: res.satir } : null,
      before: pick(before), after: pick(after), after_idle: pick(after2), leaked, error: err,
    });
  }
}

function versionOf(binDir) {
  try {
    const pkg = path.join(binDir, IS_WIN ? '' : '..', 'lib', 'node_modules', 'opencode-ai', 'package.json');
    const alt = path.join(binDir, 'node_modules', 'opencode-ai', 'package.json');
    const f = fs.existsSync(pkg) ? pkg : alt;
    return JSON.parse(fs.readFileSync(f, 'utf8')).version;
  } catch { return null; }
}

(async () => {
  const want = (id) => !ARGS.only || ARGS.only.includes(id);
  const steps = [['tree', scenarioTree], ['storm', scenarioStorm], ['burst', scenarioBurst], ['chars', scenarioChars], ['codex', scenarioCodex], ['opencode', scenarioOpencode], ['ocstart', scenarioOpencodeStart], ['ocreader', scenarioOcReader], ['ocdeliver', scenarioOcDeliver], ['claude', scenarioClaude], ['cldeliver', scenarioClDeliver], ['clhook', scenarioClHook], ['clstop', scenarioClStop], ['agyping', scenarioAgyPing]];
  for (const [id, fn] of steps) {
    if (!want(id)) continue;
    try { await fn(); } catch (e) { report(`${id}-crashed`, false, { error: String(e && e.stack || e).slice(0, 1500) }); }
  }
  const failed = results.filter((r) => !r.pass);
  fs.writeFileSync(path.join(ARGS.out, 'summary.json'), `${JSON.stringify({ platform: process.platform, arch: process.arch, versions: process.versions, results }, null, 2)}\n`);
  console.log(failed.length ? `FAILED: ${failed.map((f) => f.id).join(', ')}` : 'ALL OK');
  process.exit(failed.length ? 1 : 0);
})();
