const { app, BrowserWindow, ipcMain, desktopCapturer, screen } = require('electron');
const { execSync, exec, spawnSync } = require('child_process');
const os = require('os');
const path = require('path');
const { createConsoleTail } = require('./console-tail');
const fs = require('fs');

// AKTIVITETSLOGG (lokalt, lamnar aldrig datorn): allt overlayn gor skrivs till
// <overlaymappen>\logs\<datum>\overlay.txt, och varje skarmbild som skickas
// till servern sparas aven i overlay-bilder\ — sa ett test kan granskas i efterhand.
// Ligger i overlayns egen mapp (fore 2026-12-20: skrivbordet) sa loggarna
// forsvinner nar overlayn tas bort.
function logDir() {
  const d = new Date();
  const day = d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
  const dir = path.join(__dirname, 'logs', day);
  try { fs.mkdirSync(path.join(dir, 'overlay-bilder'), { recursive: true }); } catch (e) {}
  return dir;
}
function stamp() { return new Date().toTimeString().slice(0, 8); }
function olog(msg) {
  try { fs.appendFileSync(path.join(logDir(), 'overlay.txt'), stamp() + '  ' + msg + '\n'); } catch (e) {}
}
function saveShot(name, img) {
  try {
    const file = stamp().replace(/:/g, '') + '_' + name + '.png';
    fs.writeFileSync(path.join(logDir(), 'overlay-bilder', file), img.toPNG());
    return file;
  } catch (e) { return '(kunde inte sparas: ' + e.message + ')'; }
}
ipcMain.on('dhs-log', (e, msg) => olog(String(msg).slice(0, 2000)));

// Screenshot av skarmens topp-remsa (Dota-topbaren) for fiendehjalte-avlasning.
// BARA remsan lamnar datorn — aldrig hela skarmen. Se preload.js + servern.
ipcMain.handle('dhs-capture-top-strip', async () => {
  try {
    const disp = screen.getPrimaryDisplay();
    const size = {
      width: Math.round(disp.size.width * disp.scaleFactor),
      height: Math.round(disp.size.height * disp.scaleFactor)
    };
    const sources = await desktopCapturer.getSources({ types: ['screen'], thumbnailSize: size });
    const src = sources.find(s => String(s.display_id) === String(disp.id)) || sources[0];
    if (!src || src.thumbnail.isEmpty()) { olog('TOPBAR-bild: ingen skarmkalla/tom bild (' + sources.length + ' kallor)'); return null; }
    const stripH = Math.max(60, Math.round(size.width * 80 / 1919)); // samma proportion som servern raknar med
    const strip = src.thumbnail.crop({ x: 0, y: 0, width: size.width, height: stripH });
    // Svart bild (overgang/laddning) skickas inte — servern fragar igen strax
    const bmp = strip.toBitmap(); // BGRA
    let sum = 0, n = 0;
    for (let i = 0; i < bmp.length; i += 4 * 97) { sum += bmp[i] + bmp[i + 1] + bmp[i + 2]; n += 3; }
    const mean = n ? sum / n : 0;
    if (mean < 8) { olog('TOPBAR-bild svart (ljus ' + mean.toFixed(1) + ') — skickas inte, ' + saveShot('topbar-svart', strip)); return null; }
    olog('TOPBAR-bild tagen ' + size.width + 'x' + stripH + ' (skarm ' + size.width + 'x' + size.height + ', skala ' + disp.scaleFactor + ') -> ' + saveShot('topbar', strip));
    return strip.toPNG().toString('base64');
  } catch (e) {
    olog('TOPBAR-bild FEL: ' + e.message);
    return null; // servern hanterar utebliven bild som "kunde inte lasa av"
  }
});

// Screenshot av ban-logg-panelen (bottom-right chattloggen, "X has been
// Banned.") for OCR-baserad ban-avlasning i All Pick — se ban-log-match.js
// pa serversidan. BARA panelen lamnar datorn, aldrig hela skarmen, samma
// princip som topp-remsan ovan. Matt pa en 1919x1079 16:9-referens (samma
// referens som topp-remsan anvander).
ipcMain.handle('dhs-capture-ban-log', async () => {
  try {
    const disp = screen.getPrimaryDisplay();
    const size = {
      width: Math.round(disp.size.width * disp.scaleFactor),
      height: Math.round(disp.size.height * disp.scaleFactor)
    };
    const sources = await desktopCapturer.getSources({ types: ['screen'], thumbnailSize: size });
    const src = sources.find(s => String(s.display_id) === String(disp.id)) || sources[0];
    if (!src || src.thumbnail.isEmpty()) { olog('BANLOGG-bild: ingen skarmkalla/tom bild'); return null; }
    const x0 = Math.round(size.width * 825 / 1919);
    const y0 = Math.round(size.width * 860 / 1919);
    const x1 = Math.round(size.width * 1330 / 1919);
    const y1 = Math.round(size.width * 1050 / 1919);
    const crop = src.thumbnail.crop({ x: x0, y: y0, width: x1 - x0, height: y1 - y0 });
    olog('BANLOGG-bild tagen ' + (x1 - x0) + 'x' + (y1 - y0) + ' -> ' + saveShot('banlogg', crop));
    return crop.toPNG().toString('base64');
  } catch (e) {
    olog('BANLOGG-bild FEL: ' + e.message);
    return null;
  }
});

// Steam skriver den just nu inloggade anvandarens 32-bitars account_id hit —
// sa widgeten kan sjalv veta vem den kors som, utan nagon per-spelare-config.
function getSteamAccountId() {
  try {
    const out = execSync('reg query "HKCU\\Software\\Valve\\Steam\\ActiveProcess" /v ActiveUser', { encoding: 'utf8' });
    const m = out.match(/REG_DWORD\s+0x([0-9a-fA-F]+)/);
    if (!m) return null;
    const id = parseInt(m[1], 16);
    return id > 0 ? id : null; // 0 = ingen inloggad
  } catch (e) {
    return null; // Steam kors inte, eller nyckeln finns inte an
  }
}

// ── UTGANGSDATUM (integritet, beslut 2026-12-20) ──────────────────────────────
// Overlayn ska bara leva under LAN:et. Den tar bort sig sjalv (autostart, GSI-fil,
// dhsoverlay://-lanken, och sist hela mappen via uninstall-overlay.ps1) nar det
// tidigaste av dessa passerats:
//   - 7 dagar efter installationen (install.json, skrivs av install-overlay.ps1)
//   - datumet som satts i Playbooks Admin (config.js vid installation, sedan med
//     varje poll; senaste vardet sparas i expiry.json). Servern kan bara korta tiden.
// Galler bara den installerade kopian i %LOCALAPPDATA%\DHS-Overlay — en overlay som
// kors direkt fran repot (start.bat, utveckling) tar aldrig bort nagot.
const MAX_LIFETIME_MS = 7 * 24 * 3600 * 1000;
const INSTALLED = !!process.env.LOCALAPPDATA &&
  path.resolve(__dirname).toLowerCase() === path.join(process.env.LOCALAPPDATA, 'DHS-Overlay').toLowerCase();
function readJson(file) {
  try { return JSON.parse(fs.readFileSync(path.join(__dirname, file), 'utf8').replace(/^\uFEFF/, '')); } catch (e) { return null; }
}
function expiryTime() {
  const info = readJson('install.json');
  const installedAt = info && Date.parse(info.installedAt);
  // Saknas install.json (trasig installation): rakna fran nar main.js laddades ner
  let start = installedAt;
  if (!start) { try { start = fs.statSync(path.join(__dirname, 'main.js')).mtimeMs; } catch (e) { start = Date.now(); } }
  let t = start + MAX_LIFETIME_MS;
  const srv = readJson('expiry.json');
  const m = srv && /^(\d{4})-(\d{2})-(\d{2})$/.exec(srv.expiresAt || '');
  if (m) t = Math.min(t, new Date(+m[1], +m[2] - 1, +m[3], 23, 59, 59).getTime()); // till och med den dagen
  return t;
}
function setServerExpiry(v) {
  if (typeof v !== 'string') return;
  const cur = readJson('expiry.json');
  if (cur && cur.expiresAt === v) return;
  try { fs.writeFileSync(path.join(__dirname, 'expiry.json'), JSON.stringify({ expiresAt: v })); } catch (e) {}
  olog('Utgangsdatum fran servern: ' + (v || '(inget, bara 7-dagarsgransen)'));
  checkExpiry();
}
ipcMain.on('dhs-expires-at', (e, v) => setServerExpiry(v));
// Vardet i config.js ar fran installationstillfallet — anvands bara tills servern svarat en gang
ipcMain.on('dhs-config-expires-at', (e, v) => { if (!readJson('expiry.json')) setServerExpiry(v); });
let removing = false;
function checkExpiry() {
  if (!INSTALLED || removing) return false;
  if (Date.now() < expiryTime()) return false;
  removing = true;
  olog('=== Utgangsdatum passerat — overlayn tar bort sig sjalv ===');
  // Det viktigaste gors har direkt, sa det sker aven om PowerShell-steget skulle fallera:
  try { fs.unlinkSync(path.join(app.getPath('appData'), 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Startup', 'DHS Overlay.lnk')); } catch (e) {}
  const info = readJson('install.json');
  if (info && info.gsiPath) { try { fs.unlinkSync(info.gsiPath); } catch (e) {} }
  try { app.removeAsDefaultProtocolClient('dhsoverlay', process.execPath, [path.resolve(__dirname)]); } catch (e) {}
  // Resten (ovriga GSI-platser, gamla loggar, hela mappen) gor avinstallationsskriptet
  // fran TEMP, efter att den har processen avslutats. Startas via WMI: en vanlig
  // (aven detached) barnprocess dodas av Windows nar Electron avslutas (verifierat
  // 2026-12-20) — samma problem som install-overlay.ps1 loser pa samma satt.
  try {
    const tmp = path.join(os.tmpdir(), 'dhs-uninstall-overlay.ps1');
    fs.copyFileSync(path.join(__dirname, 'uninstall-overlay.ps1'), tmp);
    const q = str => str.replace(/'/g, "''");
    const cmd = 'powershell.exe -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File "' + tmp + '" -Quiet';
    const r = spawnSync('powershell.exe', ['-NoProfile', '-Command',
      "(Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = '" + q(cmd) + "'; CurrentDirectory = '" + q(os.tmpdir()) + "' }).ReturnValue"],
      { windowsHide: true, timeout: 20000, encoding: 'utf8' });
    olog('Avinstallation startad (WMI-svar ' + String(r.stdout || r.error || '').trim() + ')');
  } catch (e) { olog('Avinstallation kunde inte startas: ' + e.message); }
  app.quit();
  return true;
}

// ── VILA NAR DOTA INTE KOR ────────────────────────────────────────────────────
// Overlayn pratar bara med servern (och laser console.log/Steam-kontot) medan
// dota2.exe kor. Annars gor den ingenting utom att titta efter Dota var 30:e sekund,
// sa ingen kan se pa servern att datorn ar pa och prestandan inte paverkas.
function isDotaRunning(cb) {
  exec('tasklist /FI "IMAGENAME eq dota2.exe" /NH', { windowsHide: true }, (err, out) => cb(!err && /dota2\.exe/i.test(out || '')));
}

// En instans i taget — ett klick pa dhsoverlay://-lanken medan appen redan kors
// ska bara vakna den befintliga instansen, inte oppna ett andra fonster.
const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (win) loadWithCurrentAccount(); // uppdatera direkt vid nytt klick, ifall Steam-kontot bytts
  });

  let win;
  let lastAccountId = null;
  let dotaActive = false;
  let accountTimer = null, tailTimer = null, tail = null;

  function loadWithCurrentAccount() {
    if (!dotaActive) return; // registret lases bara medan Dota kor
    const accountId = getSteamAccountId();
    if (accountId === lastAccountId) return;
    olog('Steam-konto: ' + (accountId ? 'inloggat (id ' + String(accountId).slice(-3).padStart(String(accountId).length, '*') + ')' : 'INTE inloggat — overlayn vet inte vem den ar'));
    lastAccountId = accountId;
    win.loadFile('index.html', { search: accountId ? 'accountId=' + accountId : '' });
  }

  function createWindow() {
    win = new BrowserWindow({
      width: 360,
      height: 300, // plats for langre notiser (hela itemplanen); fonstret ar genomskinligt och klickbart igenom
      x: 20,
      y: 20,
      frame: false,
      transparent: true,
      alwaysOnTop: true,
      skipTaskbar: true,
      resizable: false,
      focusable: false,
      hasShadow: false,
      webPreferences: { contextIsolation: true, preload: path.join(__dirname, 'preload.js') }
    });
    win.setIgnoreMouseEvents(true);
    win.setAlwaysOnTop(true, 'screen-saver');
    win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
    // Sidan laddas direkt (utan Steam-konto) men pollar inte forran main sager att Dota kor.
    // Efter varje omladdning (kontobyte) far den veta lagets igen.
    win.webContents.on('did-finish-load', () => win.webContents.send('dhs-active', dotaActive));
    win.loadFile('index.html');
    win.hide();

    // Taila Dota:s console.log (kraver -condebug i launch options, se
    // console-tail.js): matchid rapporteras till servern via renderern
    // (som har baseUrl+losenord fran config.js), GSI-saknas-varningen
    // visas lokalt i overlayn. Saknas loggen gor tailern ingenting.
    tail = createConsoleTail(function (ev) {
      olog('console.log: ' + (ev.type === 'match-connect' ? 'ansluter till match ' + ev.matchId : ev.type === 'gsi-missing' ? 'VARNING gamestate_integration_dhs.cfg laddades inte' : ev.type));
      if (win) win.webContents.send('dhs-console-event', ev);
    });

    const checkDota = () => isDotaRunning(running => {
      if (running === dotaActive) return;
      dotaActive = running;
      olog(running ? 'Dota startat — overlayn vaknar' : 'Dota avslutat — overlayn vilar (ingen kontakt med servern)');
      if (running) {
        lastAccountId = undefined; // tvinga omladdning med aktuellt Steam-konto
        loadWithCurrentAccount();
        // Om Steam loggas in EFTER att Dota upptacktes — hamta ratt konto inom 10 sek.
        accountTimer = setInterval(loadWithCurrentAccount, 10000);
        tailTimer = setInterval(tail.poll, 3000);
        win.showInactive();
      } else {
        clearInterval(accountTimer); clearInterval(tailTimer);
        win.hide();
      }
      win.webContents.send('dhs-active', dotaActive);
    });
    checkDota();
    setInterval(checkDota, 30000);
  }

  app.whenReady().then(() => {
    olog('=== Overlay startad (' + __dirname + ') ===' + (INSTALLED ? ' tas bort ' + new Date(expiryTime()).toLocaleString('sv-SE') : ' (ej installerad kopia — inget utgangsdatum)'));
    if (checkExpiry()) return;
    setInterval(checkExpiry, 30 * 60 * 1000); // datorn kan sta pa over utgangstiden
    // Registrerar dhsoverlay:// sa Hero Pool Manager-sidans lank kan starta/vacka
    // appen — sa spelaren aldrig behover leta ratt pa start.bat efter forsta gangen.
    app.setAsDefaultProtocolClient('dhsoverlay', process.execPath, [path.resolve(__dirname)]);
    createWindow();
  });
  app.on('window-all-closed', () => app.quit());
}
