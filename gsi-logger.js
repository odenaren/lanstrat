// Tyst lokal GSI-loggare: NAR under draften syns spelarens EGEN hjalte i GSI:s hero-block?
// Avgor om Playbook kan folja spelarens faktiska val redan under HERO_SELECTION
// (TODO: "uppdatera currentDraft automatiskt nar GSI visar annat an planen").
// Dota skickar till 127.0.0.1:3399 via cfg/gamestate_integration/gamestate_integration_dhslogg.cfg
// (installeras av install-realtime-logger.ps1). Skriver till Skrivbord\dhs-realtime-test\<datum>\:
//   gsi.txt          en rad per forandring av speltillstand / hero-block / lag
//   gsi_<STATE>.json forsta hela payloaden i varje draft-tillstand (auth borttagen)
const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');

const PORT = 3399;
const base = path.join(os.homedir(), 'Desktop', 'dhs-realtime-test');
let lastSig = null;
const dumped = new Set();

function outDir() {
  const d = new Date();
  const day = d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
  const dir = path.join(base, day);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

http.createServer((req, res) => {
  let raw = '';
  req.on('data', c => { raw += c; });
  req.on('end', () => {
    res.end('ok');
    try {
      const b = JSON.parse(raw);
      delete b.auth;
      const state = ((b.map && b.map.game_state) || '-').replace('DOTA_GAMERULES_STATE_', '');
      const h = b.hero || {};
      const heroTxt = 'hero.id=' + (h.id === undefined ? '-' : h.id) + ' hero.name=' + (h.name || '-')
        + (h.selected_unit !== undefined ? ' selected_unit=' + h.selected_unit : '');
      const team = (b.player && b.player.team_name) || '-';
      const sig = state + '|' + heroTxt + '|' + team;
      const dir = outDir();
      if (sig !== lastSig) {
        lastSig = sig;
        const t = new Date().toTimeString().slice(0, 8);
        fs.appendFileSync(path.join(dir, 'gsi.txt'), t + '  match ' + ((b.map && b.map.matchid) || '-') + '  ' + state + '  lag=' + team + '  ' + heroTxt + '\n');
      }
      // En dump per tillstand OCH hero-id, sa vi ser payloaden fore och efter att hjalten valts
      const key = ((b.map && b.map.matchid) || '-') + state + (h.id || 0);
      if (/HERO_SELECTION|STRATEGY_TIME|PRE_GAME/.test(state) && !dumped.has(key)) {
        dumped.add(key);
        fs.writeFileSync(path.join(dir, 'gsi_' + state + '_hero' + (h.id || 0) + '.json'), JSON.stringify(b, null, 2));
      }
    } catch (e) { /* trasig payload - ignorera */ }
  });
}).listen(PORT, '127.0.0.1');
