const { app, BrowserWindow, ipcMain, desktopCapturer, screen } = require('electron');
const { execSync } = require('child_process');
const path = require('path');
const { createConsoleTail } = require('./console-tail');
const fs = require('fs');

// AKTIVITETSLOGG (lokalt, lamnar aldrig datorn): allt overlayn gor skrivs till
// Skrivbord\dhs-realtime-test\<datum>\overlay.txt, och varje skarmbild som skickas
// till servern sparas aven i overlay-bilder\ — sa ett test kan granskas i efterhand.
function logDir() {
  const d = new Date();
  const day = d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
  const dir = path.join(app.getPath('desktop'), 'dhs-realtime-test', day);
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

  function loadWithCurrentAccount() {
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
    loadWithCurrentAccount();
    // Om Steam startas/loggas in EFTER widgeten — hamta ratt konto inom 10 sek utan omstart.
    setInterval(loadWithCurrentAccount, 10000);

    // Taila Dota:s console.log (kraver -condebug i launch options, se
    // console-tail.js): matchid rapporteras till servern via renderern
    // (som har baseUrl+losenord fran config.js), GSI-saknas-varningen
    // visas lokalt i overlayn. Saknas loggen gor tailern ingenting.
    const tail = createConsoleTail(function (ev) {
      olog('console.log: ' + (ev.type === 'match-connect' ? 'ansluter till match ' + ev.matchId : ev.type === 'gsi-missing' ? 'VARNING gamestate_integration_dhs.cfg laddades inte' : ev.type));
      if (win) win.webContents.send('dhs-console-event', ev);
    });
    setInterval(tail.poll, 3000);
  }

  app.whenReady().then(() => {
    olog('=== Overlay startad (' + __dirname + ') ===');
    // Registrerar dhsoverlay:// sa Hero Pool Manager-sidans lank kan starta/vacka
    // appen — sa spelaren aldrig behover leta ratt pa start.bat efter forsta gangen.
    app.setAsDefaultProtocolClient('dhsoverlay', process.execPath, [path.resolve(__dirname)]);
    createWindow();
  });
  app.on('window-all-closed', () => app.quit());
}
