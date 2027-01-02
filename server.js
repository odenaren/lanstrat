const express = require('express');
const cors = require('cors');
const path = require('path');
const fs = require('fs');
const { identifyTopbarHeroes, evaluateSlots, confidentHeroes, mergeBestSlots } = require('./topbar-match');
const { readBannedHeroes } = require('./ban-log-match');
const { cleanCasterLog, casterPromptSection } = require('./caster-recap'); // vad live-castern sa, till eftersnacket
const diag = require('./diag'); // sjalvdiagnostik for draftavlasningen, se GET /api/diag

const app = express();
const PORT = process.env.PORT || 3000;
const JSONBIN_API_KEY = process.env.JSONBIN_API_KEY;
const JSONBIN_BASE = 'https://api.jsonbin.io/v3';

app.use(cors());
app.use(express.json({ limit: '8mb' })); // 8mb: /api/overlay-capture tar emot en base64-PNG-remsa (topbaren), stor pa 4K-skarmar
app.use((req, res, next) => {
  res.setHeader('Content-Security-Policy',
    "default-src 'self'; " +
    "script-src 'self' 'unsafe-inline'; " +
    "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; " +
    "font-src https://fonts.gstatic.com; " +
    "img-src 'self' https://cdn.dota2.com https://cdn.cloudflare.steamstatic.com https://cdn.steamstatic.com https://steamcdn-a.akamaihd.net data:; " +
    "connect-src 'self' https://api.opendota.com; " +
    "media-src 'self'"
  );
  next();
});
const SITE_PASSWORD = process.env.SITE_PASSWORD;
const SITE_OPEN = true; // OPPET UNDER LAN:ET 2027-01-02 (Oskar): inget losenord alls. Satt till false efterat
app.use((req, res, next) => {
  if (req.path === '/api/gsi') return next(); // Dota GSI klienten kan inte skicka Basic Auth, autentiseras via egen token istallet
  if (SITE_OPEN || !SITE_PASSWORD) return next();
  const auth = req.headers.authorization || '';
  if (auth.startsWith('Basic ')) {
    const decoded = Buffer.from(auth.slice(6), 'base64').toString('utf8');
    const password = decoded.slice(decoded.indexOf(':') + 1);
    if (password === SITE_PASSWORD) return next();
  }
  res.setHeader('WWW-Authenticate', 'Basic realm="Dreamhack Skyrup"');
  res.status(401).send('Authentication required');
});
app.use(express.static(path.join(__dirname, 'public')));

const BIN_IDS = { players: null, matches: null, draftpools: null, config: null };

const DEFAULT_CONFIG = {
  seasons: [
    { id: 'season1', from: '2026-07-28', to: '2026-09-22', label: 'Sasong 1' }
  ],
  scoring: {
    teamWinPoints: 10,
    challengeLevelPoints: { '1': 3, '2': 5, '3': 8 },
    universal: {
      multiKillPoints: 5,
      buybackWinPoints: 2,
      stunSecondsThreshold: 20,
      stunPoints: 3,
      killShareThreshold: 0.6,
      killSharePoints: 4,
      obsPlacedThreshold: 8,
      wardPoints: 3,
      mostAssistsPoints: 2,
      longestMatchPoints: 2
    }
  }
};

async function jsonbinRequest(method, path, body) {
  const headers = {
    'Content-Type': 'application/json',
    'X-Access-Key': JSONBIN_API_KEY
  };
  const kind = method.toLowerCase();
  let res;
  try {
    res = await fetch(JSONBIN_BASE + path, {
      method,
      headers,
      body: body ? JSON.stringify(body) : undefined
    });
  } catch (e) {
    diag.bin(kind, false, 'natverksfel: ' + e.message);
    throw e;
  }
  if (!res.ok) {
    const text = await res.text();
    diag.bin(kind, false, res.status + ' ' + text.slice(0, 120));
    throw new Error(`JSONBin ${method} ${path}: ${res.status} ${text}`);
  }
  diag.bin(kind, true);
  return res.json();
}

// ── Cache framfor JSONBin ───────────────────────────────────────────────────
// JSONBins requests ar en ENGANGSPUCKEL (Pro: 100 000 st, aterstalls aldrig,
// verifierat mot pricing-sidan 2026-08-16) — inte en manadskvot. Hela puckeln
// tog slut pa en enda spelkvall: GSI-configen vi delar ut har throttle 0.1, sa
// nio spelare postar ~90 payloads/s, och varje payload gjorde forr en egen
// readPlayers() plus (under capture-fonstret) en readMatches() = uppemot 180
// JSONBin-anrop i sekunden precis nar draften skulle lasas av.
//
// Cachen ar write-through: setBin lagger in det skrivna vardet direkt, sa
// appens egna andringar syns omedelbart oavsett TTL. TTL:n behovs bara for
// skrivningar fran UTSIDAN av serverprocessen (lokala scripts som
// link-matches.js och generate-studio.js skriver rakt mot JSONBin).
const BIN_CACHE_TTL_MS = Number(process.env.BIN_CACHE_TTL_MS) || 10 * 60 * 1000; // env-knappen finns for tester
const binCache = new Map(); // key -> { record, ts }

async function getBin(key) {
  if (!BIN_IDS[key]) {
    const id = process.env['JSONBIN_' + key.toUpperCase() + '_ID'];
    if (!id) return null;
    BIN_IDS[key] = id;
  }
  const cached = binCache.get(key);
  if (cached && Date.now() - cached.ts < BIN_CACHE_TTL_MS) { diag.cacheHit(); return cached.record; }
  try {
    const data = await jsonbinRequest('GET', `/b/${BIN_IDS[key]}/latest`);
    binCache.set(key, { record: data.record, ts: Date.now() });
    return data.record;
  } catch (e) {
    console.error('getBin error:', e.message);
    // Hellre gammal data an ingen alls: null tolkades forr som "tom lista" av
    // anroparna (se readPlayers nedan) och stangde av funktioner tyst.
    if (cached) {
      console.error('getBin: serverar utgangen cache for ' + key + ' (' + Math.round((Date.now() - cached.ts) / 1000) + 's gammal)');
      return cached.record;
    }
    return null;
  }
}

async function setBin(key, data) {
  if (!BIN_IDS[key]) {
    const id = process.env['JSONBIN_' + key.toUpperCase() + '_ID'];
    if (!id) throw new Error('No bin ID for ' + key);
    BIN_IDS[key] = id;
  }
  await jsonbinRequest('PUT', `/b/${BIN_IDS[key]}`, data);
  binCache.set(key, { record: data, ts: Date.now() }); // forst efter lyckad skrivning
}

async function createBin(key, initial) {
  const res = await jsonbinRequest('POST', '/b', initial);
  const id = res.metadata.id;
  BIN_IDS[key] = id;
  console.log(`Created ${key} bin: ${id} — add to Railway variables: JSONBIN_${key.toUpperCase()}_ID=${id}`);
  return id;
}

async function initBins() {
  for (const key of ['players', 'matches', 'draftpools']) {
    const envId = process.env['JSONBIN_' + key.toUpperCase() + '_ID'];
    if (envId) {
      BIN_IDS[key] = envId;
      console.log(`Using existing ${key} bin: ${envId}`);
    } else {
      const initial = { data: [] };
      await createBin(key, initial);
    }
  }
  const configEnvId = process.env.JSONBIN_CONFIG_ID;
  if (configEnvId) {
    BIN_IDS.config = configEnvId;
    console.log(`Using existing config bin: ${configEnvId}`);
  } else {
    await createBin('config', DEFAULT_CONFIG);
  }
}

// Ett misslyckat bin-anrop far ALDRIG se ut som "det finns inga data". Forr gav
// getBin null -> [], vilket tyst gjorde tre skadliga saker nar JSONBin var nere
// (verifierat 2026-08-16, nar requestpuckeln tagit slut):
//   1. GSI-capture-blocket sag ingen match och satte gsiCaptureState.done = true
//      — servern slutade be om topbar-screenshots helt for den matchen.
//   2. /api/overlay-capture hittade ingen spelare och svarade "okant steam-konto"
//      — screenshoten kastades.
//   3. Las-andra-skriv-vagarna (t.ex. POST /api/players) kunde skriva tillbaka en
//      trunkerad lista over hela binen.
// Nu kastas ett fel istallet: routes svarar 500, GSI-handlerns catch loggar, och
// ingen skrivning sker pa tomt underlag. Cachen ovan gor att detta bara intraffar
// nar binen ALDRIG kunnat lasas sedan servern startade.
async function binData(key) {
  const r = await getBin(key);
  if (!r) throw new Error('JSONBin: kunde inte lasa ' + key + '-binen');
  return r.data || [];
}
async function readPlayers() { return binData('players'); }
async function writePlayers(data) { await setBin('players', { data }); }
async function readDraftPools() { return binData('draftpools'); }
async function writeDraftPools(data) { await setBin('draftpools', { data }); }
async function readMatches() { return binData('matches'); }
async function writeMatches(data) { await setBin('matches', { data }); }
async function readAppConfig() { const r = await getBin('config'); return (r && r.scoring) ? r : DEFAULT_CONFIG; }
async function writeAppConfig(data) { await setBin('config', data); }

// ── Studio-bins i JSONBin — overlever Railway-deploys eftersom JSONBin ligger
// utanfor appens filsystem. OBS (verifierat mot API:t): JSONBins nginx-proxy
// stoppar requests over 1MiB (413), oavsett bin-storlekens 10MB-tak — darfor
// far VARJE replik sin egen bin (liten, valdigt under grasen) istallet for
// en delad bin per match. Matchens manifest (text, inget ljud) far ocksa en
// egen liten bin, och pekar pa varje repliks ljud-bin via segments[i].binId.
const STUDIO_MAX_BIN_BYTES = 900 * 1024; // 900KB — marginal under nginx 1MiB-taket
const studioManifestCache = new Map(); // matchId -> { data, ts }
const studioSegmentCache = new Map();  // segmentBinId -> { data, ts }
const STUDIO_CACHE_TTL_MS = 5 * 60 * 1000;
async function createStudioBin(payload) {
  const res = await jsonbinRequest('POST', '/b', payload);
  return res.metadata.id;
}
async function setStudioBinData(binId, payload) {
  await jsonbinRequest('PUT', `/b/${binId}`, payload);
}
function checkStudioBinSize(payload, label) {
  const bytes = Buffer.byteLength(JSON.stringify(payload), 'utf8');
  if (bytes > STUDIO_MAX_BIN_BYTES) {
    throw new Error(label + ' blev ' + Math.round(bytes / 1024) + 'KB — for stort for en JSONBin-bin (max ~900KB, JSONBins proxy stoppar over 1MiB).');
  }
}
// Kollar ElevenLabs-kvoten INNAN TTS-genereringen startar, sa vi inte branner
// halva batchen och kraschar pa replik N med en kryptisk 401. Failar OPPET
// (blockerar inte) om kvot-anropet sjalvt strular — bara ett riktigt,
// bekraftat kvotunderskott ska stoppa genereringen.
async function checkElevenLabsQuota(elKey, estimatedChars) {
  let remaining = null;
  try {
    const res = await fetch('https://api.elevenlabs.io/v1/user/subscription', { headers: { 'xi-api-key': elKey } });
    if (res.ok) {
      const sub = await res.json();
      if (typeof sub.character_count === 'number' && typeof sub.character_limit === 'number') {
        remaining = sub.character_limit - sub.character_count;
      }
    }
  } catch (e) { /* natverksfel etc — fail open */ }
  if (remaining !== null && remaining < estimatedChars) {
    throw new Error('ElevenLabs-kvoten racker inte — ' + remaining + ' tecken kvar, behover ~' + estimatedChars + ' tecken for hela studion. Vanta pa nasta kvotcykel eller uppgradera planen.');
  }
}
async function getStudioManifestCached(match) {
  const cached = studioManifestCache.get(match.id);
  if (cached && (Date.now() - cached.ts) < STUDIO_CACHE_TTL_MS) return cached.data;
  const data = await jsonbinRequest('GET', `/b/${match.studioBinId}/latest`).then(r => r.record);
  studioManifestCache.set(match.id, { data, ts: Date.now() });
  if (studioManifestCache.size > 20) studioManifestCache.delete(studioManifestCache.keys().next().value);
  return data;
}
async function getStudioSegmentCached(binId) {
  const cached = studioSegmentCache.get(binId);
  if (cached && (Date.now() - cached.ts) < STUDIO_CACHE_TTL_MS) return cached.data;
  const data = await jsonbinRequest('GET', `/b/${binId}/latest`).then(r => r.record);
  studioSegmentCache.set(binId, { data, ts: Date.now() });
  if (studioSegmentCache.size > 100) studioSegmentCache.delete(studioSegmentCache.keys().next().value);
  return data;
}

// PLAYERS
app.get('/api/players', async (req, res) => {
  try { res.json(await readPlayers()); }
  catch(e) { res.status(500).json({ error: e.message }); }
});

app.post('/api/players', async (req, res) => {
  const { name, steamId } = req.body;
  if (!name) return res.status(400).json({ error: 'Name required' });
  try {
    const players = await readPlayers();
    if (players.find(p => p.name === name)) return res.status(409).json({ error: 'Player exists' });
    players.push({ name, heroes: [], steamIds: steamId ? [String(steamId)] : [] });
    await writePlayers(players);
    res.json(players);
  } catch(e) { res.status(500).json({ error: e.message }); }
});

app.put('/api/players/:name/rename', async (req, res) => {
  const { newName } = req.body;
  if (!newName) return res.status(400).json({ error: 'newName required' });
  try {
    const players = await readPlayers();
    const p = players.find(p => p.name === req.params.name);
    if (!p) return res.status(404).json({ error: 'Not found' });
    if (players.find(p => p.name === newName)) return res.status(409).json({ error: 'Name taken' });
    p.name = newName;
    await writePlayers(players);
    res.json(players);
  } catch(e) { res.status(500).json({ error: e.message }); }
});

app.delete('/api/players/:name', async (req, res) => {
  try {
    const players = (await readPlayers()).filter(p => p.name !== req.params.name);
    await writePlayers(players);
    res.json(players);
  } catch(e) { res.status(500).json({ error: e.message }); }
});

app.put('/api/players/:name/heroes', async (req, res) => {
  try {
    const players = await readPlayers();
    const p = players.find(p => p.name === req.params.name);
    if (!p) return res.status(404).json({ error: 'Not found' });
    p.heroes = req.body.heroes || [];
    await writePlayers(players);
    res.json(p);
  } catch(e) { res.status(500).json({ error: e.message }); }
});

app.put('/api/players/:name/challenge-pool', async (req, res) => {
  try {
    const players = await readPlayers();
    const p = players.find(p => p.name === req.params.name);
    if (!p) return res.status(404).json({ error: 'Not found' });
    p.challengePool = req.body.challengePool || [];
    await writePlayers(players);
    res.json(p);
  } catch(e) { res.status(500).json({ error: e.message }); }
});

app.put('/api/players/:name/prefs', async (req, res) => {
  try {
    const players = await readPlayers();
    const p = players.find(p => p.name === req.params.name);
    if (!p) return res.status(404).json({ error: 'Not found' });
    if (req.body.itemTipsEnabled !== undefined) p.itemTipsEnabled = !!req.body.itemTipsEnabled;
    if (req.body.challengeTipsEnabled !== undefined) p.challengeTipsEnabled = !!req.body.challengeTipsEnabled;
    await writePlayers(players);
    res.json(p);
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// Lagg till ett Steam-konto pa en spelare (flera konton per person stods).
// Markerar (blockerar INTE) om kontot redan finns pa nagon annans profil —
// delade konton ar ett kant randfall som medvetet lamnas oatgardat, se TODO.
app.post('/api/players/:name/steamids', async (req, res) => {
  try {
    const steamId = String(req.body.steamId || '').trim();
    if (!steamId) return res.status(400).json({ error: 'steamId kravs' });
    const players = await readPlayers();
    const p = players.find(p => p.name === req.params.name);
    if (!p) return res.status(404).json({ error: 'Not found' });
    const acc = Number(steamId);
    const dupOwner = players.find(pl => pl.name !== p.name && playerAccountIds(pl).includes(acc));
    const ids = playerSteamIds(p);
    if (!ids.map(Number).includes(acc)) ids.push(steamId);
    p.steamIds = ids;
    delete p.steamId; // migrera bort skalaren nar arrayen tar over
    await writePlayers(players);
    res.json({ player: p, duplicateOf: dupOwner ? dupOwner.name : null });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// Ta bort ett Steam-konto fran en spelare.
app.delete('/api/players/:name/steamids/:steamId', async (req, res) => {
  try {
    const players = await readPlayers();
    const p = players.find(p => p.name === req.params.name);
    if (!p) return res.status(404).json({ error: 'Not found' });
    const target = Number(req.params.steamId);
    p.steamIds = playerSteamIds(p).filter(id => Number(id) !== target);
    delete p.steamId;
    await writePlayers(players);
    res.json({ player: p });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// Rensa alla spelares hero pools och utmaningspooler
app.post('/api/players/reset-pools', async (req, res) => {
  try {
    const players = await readPlayers();
    players.forEach(p => { p.heroes = []; p.challengePool = []; });
    await writePlayers(players);
    res.json({ ok: true });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// ── DRAFT POOLS (för /pool-sidan, helt separat från skarp spelardata) ──
app.get('/api/draftpools', async (req, res) => {
  try { res.json(await readDraftPools()); }
  catch(e) { res.status(500).json({ error: e.message }); }
});

app.put('/api/draftpools/:name/heroes', async (req, res) => {
  try {
    let pools = await readDraftPools();
    let entry = pools.find(p => p.name === req.params.name);
    if (!entry) {
      entry = { name: req.params.name, heroes: [] };
      pools.push(entry);
    }
    entry.heroes = req.body.heroes || [];
    await writeDraftPools(pools);
    res.json(entry);
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// Importera draft pools till skarp spelardata (körs manuellt strax före LAN)
app.post('/api/draftpools/import', async (req, res) => {
  try {
    const draftPools = await readDraftPools();
    const players = await readPlayers();
    let imported = 0;
    draftPools.forEach(dp => {
      const p = players.find(p => p.name === dp.name);
      if (p) { p.heroes = dp.heroes || []; imported++; }
    });
    await writePlayers(players);
    res.json({ ok: true, imported, total: draftPools.length });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// ── ELEVENLABS TTS (hype announcer) ──────────────────
const hypeAudioCache = new Map();
async function generateHypeAudio(matchId, text) {
  const key = process.env.ELEVENLABS_API_KEY;
  const voiceId = process.env.ELEVENLABS_VOICE_ID;
  if (!key || !voiceId || !text) return null;
  const res = await fetch('https://api.elevenlabs.io/v1/text-to-speech/' + voiceId, {
    method: 'POST',
    headers: { 'xi-api-key': key, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      text: text,
      model_id: 'eleven_multilingual_v2',
      voice_settings: { stability: 0.4, similarity_boost: 0.8, style: 0.55 }
    })
  });
  if (!res.ok) throw new Error('ElevenLabs ' + res.status + ': ' + await res.text());
  const buf = Buffer.from(await res.arrayBuffer());
  hypeAudioCache.set(matchId, buf);
  if (hypeAudioCache.size > 20) hypeAudioCache.delete(hypeAudioCache.keys().next().value);
  return buf;
}

app.get('/api/hype-audio/:id', async (req, res) => {
  try {
    let buf = hypeAudioCache.get(req.params.id);
    if (!buf) {
      const matches = await readMatches();
      const match = matches.find(m => m.id === req.params.id);
      const spoken = match && (match.hypeSpoken || match.hype);
      if (!spoken) return res.status(404).json({ error: 'No hype text for this match' });
      buf = await generateHypeAudio(req.params.id, spoken);
      if (!buf) return res.status(503).json({ error: 'TTS not configured' });
    }
    res.set('Content-Type', 'audio/mpeg');
    res.send(buf);
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// ── STUDIOANALYS (efterhandsgenerering, samma logik som generate-studio.js) ──
const RECAP_HISTORY_FILE = path.join(__dirname, 'recap-history.json');
let _studioVoices = null;
function studioVoices() {
  if (_studioVoices) return _studioVoices;
  let voices = {};
  try { voices = JSON.parse(fs.readFileSync(path.join(__dirname, 'bank-config.json'), 'utf8')).voices || {}; } catch(e) {}
  if (!voices.host) voices.host = 'XAYhxwN5SJaMioCWTDBq';
  if (!voices.analytic2) voices.analytic2 = 'T7JgacQ8vdcmJYfOsKeH';
  _studioVoices = voices;
  return voices;
}
const STUDIO_ARCHETYPE_LABELS = {
  deathball:'Deathball — win before 25 min', snowball:'Early Snowball — dominate laning',
  gank:'Gank & Dominate', teamfight:'Teamfight — wait for the right fight',
  pickoff:'Pick-off — hunt isolated enemies', poke:'Poke & Siege', lategame:'Late Game Scaling — explode at 35+',
  splitpush:'Splitpush', chaos:'Chaos & Disruption — chaos IS the plan', objective:'Objective Control',
  towerdive:'Tower Dive Heavy', global:'Global Presence', magicimmune:'Magic Immune — BKB focus',
  roshan:'Roshan & Aegis Timing', vision:'Vision & Info Warfare',
  powerspike:'Powerspike Rush — all-in on one timing', counterdraft:'Counter-Draft Trap',
  trilane:'Trilane Domination — 3-man safelane from minute 0', buybackdenial:'Buyback Denial — fight only when they can\'t buy back',
  smokechain:'Smoke Timing Chain — scheduled ganks on power spikes', roleswap:'Role-Swap Draft — heroes in unconventional roles'
};
const STUDIO_NOTABLE_ITEMS = ['rapier','hand_of_midas','black_king_bar','ultimate_scepter','aghanims_shard',
  'refresher','gem','blink','divine_rapier','radiance','heart','satanic','swift_blink','overwhelming_blink',
  'arcane_blink','bloodstone','octarine_core','sheepstick','abyssal_blade','moon_shard','travel_boots_2'];
function studioNormHero(n){ return String(n||'').toLowerCase().replace(/[^a-z]/g,''); }

let _studioHeroCache = null;
async function studioHeroes() {
  if (_studioHeroCache) return _studioHeroCache;
  const heroes = {};
  const hRes = await fetch('https://api.opendota.com/api/heroes');
  if (hRes.ok) (await hRes.json()).forEach(h => { heroes[h.id] = h.localized_name; });
  _studioHeroCache = heroes;
  return heroes;
}

// Appens EGNA interna hjalte-id:n (fran HERO_LIST i public/index.html, det som sparas i
// player.heroes nar nagon valjer i hjaltepoolen) matchar INTE OpenDotas riktiga hjalte-id:n
// (studioHeroes() ovan) — verifierat 2026-07-27: appens id:1 = Axe, OpenDotas riktiga id 1
// = Anti-Mage. Denna funktion laser HEROES-arrayen direkt ur index.html sa server.js far
// ratt id-rymd nar den ska tolka en spelares sparade pool (player.heroes).
let _appHeroIdCache = null;
function appHeroIdToName() {
  if (_appHeroIdCache) return _appHeroIdCache;
  const html = fs.readFileSync(path.join(__dirname, 'public', 'index.html'), 'utf8');
  const start = html.indexOf('const HEROES = [');
  const end = html.indexOf('\n];', start) + 3;
  const block = html.slice(start, end);
  const map = {};
  const re = /\{id:(\d+),name:"([^"]+)"/g;
  let m;
  while ((m = re.exec(block))) map[m[1]] = m[2];
  _appHeroIdCache = map;
  return map;
}

let _heroNameToIdCache = null;
async function heroNameToIdMap() {
  if (_heroNameToIdCache) return _heroNameToIdCache;
  const map = {};
  const hRes = await fetch('https://api.opendota.com/api/heroes');
  if (hRes.ok) (await hRes.json()).forEach(h => { map[h.localized_name.toLowerCase()] = h.id; });
  _heroNameToIdCache = map;
  return map;
}

// Kalibreringsdata for utmaningar: OpenDotas percentiler per hjalte (/benchmarks).
// Utan dem gissade AI:n vilt (2026-12-12: "6000 hero damage" pa Bristleback dar medianen
// ar ~700/min, dvs ~28 000 pa en 40-minutersmatch). Cachas per hjalte; fel -> utelamnas.
const _heroBenchCache = {};
async function heroBenchmarkLine(heroName) {
  try {
    const ids = await heroNameToIdMap();
    const id = ids[String(heroName || '').toLowerCase()];
    if (!id) return null;
    if (!_heroBenchCache[id]) {
      const r = await fetch('https://api.opendota.com/api/benchmarks?hero_id=' + id);
      if (!r.ok) return null;
      _heroBenchCache[id] = (await r.json()).result;
    }
    const res = _heroBenchCache[id] || {};
    const at = (arr, p) => { const x = (arr || []).find(e => e.percentile === p); return x ? Number(x.value) : null; };
    const fmt = v => v == null ? '?' : (Math.abs(v) >= 100 ? Math.round(v) : Math.round(v * 100) / 100);
    return Object.keys(res).map(k => k + ' ' + [0.5, 0.8, 0.95].map(p => fmt(at(res[k], p))).join('/')).join('; ');
  } catch (e) { return null; }
}
async function challengeBenchmarkBlock(pairs) {
  const lines = (await Promise.all(pairs.map(async ([alias, hero]) => {
    const l = await heroBenchmarkLine(hero);
    return l ? '- ' + alias + ' (' + hero + '): ' + l : null;
  }))).filter(Boolean);
  if (!lines.length) return '';
  return '\n\nKALIBRERINGSDATA (OpenDota, riktiga pub-matcher per hjalte, varden for percentil 50/80/95; *_per_min ar PER MINUT, tower_damage ar totalt per match):\n'
    + lines.join('\n')
    + '\nAnvand dem for nivaerna: niva 1 ungefar vid p50 (hjaltens median), niva 2 vid p80, niva 3 vid p95 eller hogre — omraknat till den matchlangd planen pekar pa (per-minut-varde x forvantade minuter). '
    + 'For metrics dar LAGRE ar battre (deaths) ar skalan omvand: niva 3 ska vara langt under medianen. For metrics utan data har: resonera i samma anda och gissa aldrig lagt.';
}

let _gsiHeroNameCache = null;
async function heroInternalNameMap() {
  if (_gsiHeroNameCache) return _gsiHeroNameCache;
  const map = {};
  const hRes = await fetch('https://api.opendota.com/api/heroes');
  if (hRes.ok) (await hRes.json()).forEach(h => { map[h.name] = h.localized_name; });
  _gsiHeroNameCache = map;
  return map;
}

// Displaynamn ("Black King Bar") -> GSI-internnamn UTAN "item_"-prefix ("black_king_bar")
let _itemNameCache = null;
async function itemDisplayNameMap() {
  if (_itemNameCache) return _itemNameCache;
  const map = {};
  const iRes = await fetch('https://api.opendota.com/api/constants/items');
  if (iRes.ok) {
    const items = await iRes.json();
    Object.keys(items).forEach(key => {
      const dname = items[key] && items[key].dname;
      if (dname) map[dname.toLowerCase()] = key;
    });
  }
  _itemNameCache = map;
  return map;
}

// GSI:s player.steamid ar ett 64-bitars SteamID, men spelarnas steamId i players-binen
// ar ett 32-bitars OpenDota account_id — konvertera med Valves standardoffset.
const STEAM64_OFFSET = 76561197960265728n;
function steam64ToAccountId(steamid64) {
  try { return Number(BigInt(String(steamid64)) - STEAM64_OFFSET); }
  catch (e) { return null; }
}
// Ett spelarkort kan ha flera Steam-konton. Nya/redigerade kort lagrar dem i
// steamIds (array av strangar); aldre kort har bara skalaren steamId. Las alltid
// via dessa helpers sa bada formaten fungerar utan bin-migrering.
function playerSteamIds(p) {
  if (Array.isArray(p.steamIds)) return p.steamIds;
  return (p.steamId != null && p.steamId !== '') ? [String(p.steamId)] : [];
}
function playerAccountIds(p) {
  return playerSteamIds(p).map(Number).filter(n => Number.isFinite(n));
}
// Faltet saknas for alla spelare idag -> tolkas som PA (opt-out, inte opt-in) sa
// ingen tystnar av misstag nar funktionen lanseras.
function tipsEnabled(player, field) {
  return !player || player[field] !== false;
}
async function findAliasBySteamId64(steamid64) {
  const accountId = steam64ToAccountId(steamid64);
  if (accountId === null) return null;
  const players = await readPlayers();
  const p = players.find(pl => playerAccountIds(pl).includes(accountId));
  return p ? p.name : null;
}

// ── SASONGSKONTEXT (storylines over sasongen) ────────────────────────────────
// Deterministiska fakta ur matchhistoriken (bara matches-binen, inga extra
// OpenDota-anrop): lagets och spelarnas sviter, hjaltupprepningar, arketypfacit,
// aterkommande fiendehjaltar och lagkamratpar. Koden raknar — AI:n far bara
// formulera (projektregel: hitta aldrig pa data). Pubmatcher (mode:'pub') och
// excludeFromMemory-matcher raknas inte in i sasongen.
// OBS: identisk kopia finns i generate-studio.js — hall dem synkade.
const SEASON_ALIAS_MERGE = { 'TOBBE': 'PUGGE' }; // PUGGE har alias Tobbe/TOBBE — mergas i all aggregering (samma som statssidan)
function seasonAlias(name) {
  const up = String(name || '').toUpperCase();
  return SEASON_ALIAS_MERGE[up] || up;
}
function seasonOrd(n) {
  return n + (n % 10 === 1 && n % 100 !== 11 ? 'st' : n % 10 === 2 && n % 100 !== 12 ? 'nd' : n % 10 === 3 && n % 100 !== 13 ? 'rd' : 'th');
}
function buildSeasonContext(allMatches, currentMatch, archetypeLabels) {
  const resultOf = m => m.matchResult || m.result || null; // bada falten forekommer (kand inkonsekvens)
  const season = allMatches
    .filter(m => !m.excludeFromMemory && m.mode !== 'pub' && resultOf(m))
    .filter(m => new Date(m.createdAt) <= new Date(currentMatch.createdAt))
    .sort((a, b) => new Date(a.createdAt) - new Date(b.createdAt));
  const games = season.map((m, i) => ({
    num: m.gameNumber || (i + 1),
    id: m.id,
    win: resultOf(m) === 'win',
    draft: m.currentDraft || m.draft || {},
    enemies: m.enemies || [],
    archetype: m.archetype || null,
    wildcard: !!m.wildcard
  }));
  const curIdx = games.findIndex(g => g.id === currentMatch.id);
  if (curIdx === -1 || games.length < 3) return null; // kvallens match saknar resultat/ar exkluderad, eller for lite historik
  const cur = games[curIdx];
  const upTo = games.slice(0, curIdx + 1); // sasongen t.o.m. kvallen
  const before = upTo.slice(0, -1);
  const lines = [];

  const wins = upTo.filter(g => g.win).length;
  lines.push('DHS season record incl. tonight: ' + wins + 'W-' + (upTo.length - wins) + 'L over ' + upTo.length + ' games.');

  let streak = 1;
  for (let i = upTo.length - 2; i >= 0 && upTo[i].win === cur.win; i--) streak++;
  if (streak >= 2) lines.push('The squad is on a ' + streak + '-game ' + (cur.win ? 'winning' : 'losing') + ' streak, tonight included.');

  Object.keys(cur.draft).forEach(rawAlias => {
    const alias = seasonAlias(rawAlias);
    const inDraft = g => Object.keys(g.draft).some(a => seasonAlias(a) === alias);
    const mine = upTo.filter(inDraft);
    if (mine.length < 2) return;
    const w = mine.filter(g => g.win).length;
    let line = rawAlias + ': ' + w + 'W-' + (mine.length - w) + 'L in the games ' + rawAlias + ' played this season';
    let ps = 1;
    for (let i = mine.length - 2; i >= 0 && mine[i].win === cur.win; i--) ps++;
    if (ps >= 2) line += '; ' + ps + ' straight personal ' + (cur.win ? 'wins' : 'losses');
    const hero = cur.draft[rawAlias];
    const prevOnHero = before.filter(g => Object.keys(g.draft).some(a => seasonAlias(a) === alias && g.draft[a] === hero));
    if (prevOnHero.length) {
      const hw = prevOnHero.filter(g => g.win).length;
      line += '; plays ' + hero + ' for the ' + seasonOrd(prevOnHero.length + 1) + ' time (' + hw + 'W-' + (prevOnHero.length - hw) + 'L on it before tonight)';
    } else {
      line += '; first season game on ' + hero;
    }
    lines.push(line + '.');
  });

  if (cur.archetype) {
    const label = (archetypeLabels && archetypeLabels[cur.archetype]) || cur.archetype;
    const prevArch = before.filter(g => g.archetype === cur.archetype);
    if (!prevArch.length) lines.push("Tonight's archetype (" + label + ') was played for the FIRST time this season.');
    else {
      const aw = prevArch.filter(g => g.win).length;
      lines.push("Tonight's archetype (" + label + '): played for the ' + seasonOrd(prevArch.length + 1) + ' time; ' + aw + 'W-' + (prevArch.length - aw) + 'L before tonight.');
    }
  }

  (cur.enemies || []).map(hero => {
    const prevE = before.filter(g => (g.enemies || []).includes(hero));
    return { hero, prevE };
  }).filter(x => x.prevE.length >= 1)
    .sort((a, b) => b.prevE.length - a.prevE.length).slice(0, 3)
    .forEach(x => {
      const w = x.prevE.filter(g => g.win).length;
      lines.push('Enemy ' + x.hero + ' showed up for the ' + seasonOrd(x.prevE.length + 1) + ' time this season — DHS were ' + w + 'W-' + (x.prevE.length - w) + 'L against it before tonight.');
    });

  // Lagkamratpar som spelar ihop igen efter lang paus (max 1, minst 5 spel sedan sist)
  const curAliasKeys = Object.keys(cur.draft);
  let bestPair = null;
  for (let i = 0; i < curAliasKeys.length; i++) for (let j = i + 1; j < curAliasKeys.length; j++) {
    const a = seasonAlias(curAliasKeys[i]), b = seasonAlias(curAliasKeys[j]);
    let lastNum = null;
    before.forEach(g => {
      const al = Object.keys(g.draft).map(seasonAlias);
      if (al.includes(a) && al.includes(b)) lastNum = g.num;
    });
    if (lastNum !== null && cur.num - lastNum >= 5 && (!bestPair || cur.num - lastNum > bestPair.gap)) {
      bestPair = { gap: cur.num - lastNum, text: curAliasKeys[i] + ' and ' + curAliasKeys[j] + ' are teammates again for the first time since game ' + lastNum + '.' };
    }
  }
  if (bestPair) lines.push(bestPair.text);

  if (cur.wildcard) {
    const prevW = before.filter(g => g.wildcard);
    const ww = prevW.filter(g => g.win).length;
    lines.push('Tonight was a WILDCARD game (AI given free rein)' + (prevW.length ? '; previous wildcard games: ' + ww + 'W-' + (prevW.length - ww) + 'L.' : ' — the first one this season.'));
  }

  return lines.join('\n');
}

// Pre-match sasongskontext for hype-announcern — draft-OBEROENDE lag-narrativ (facit + svit + matchnummer),
// till skillnad fran buildSeasonContext som ar draft-/resultatberoende och racknas EFTER matchen. Racker for
// hype eftersom draften genereras i samma AI-anrop och alltsa inte finns nar hype-texten skrivs.
function buildPreMatchSeasonContext(allMatches) {
  const resultOf = m => m.matchResult || m.result || null; // bada falten forekommer (kand inkonsekvens)
  const season = (allMatches || [])
    .filter(m => !m.excludeFromMemory && m.mode !== 'pub' && resultOf(m))
    .sort((a, b) => new Date(a.createdAt) - new Date(b.createdAt));
  const gameNumber = season.length + 1;
  if (season.length < 2) return { gameNumber, record: { wins: 0, losses: 0 }, streak: null, recentForm: [], text: null };

  const forms = season.map(m => resultOf(m) === 'win' ? 'win' : 'loss');
  const wins = forms.filter(r => r === 'win').length;
  const losses = forms.length - wins;

  const last = forms[forms.length - 1];
  let streakLen = 1;
  for (let i = forms.length - 2; i >= 0 && forms[i] === last; i--) streakLen++;
  const streak = streakLen >= 2 ? { type: last, length: streakLen } : null;
  const recentForm = forms.slice(-5);

  const parts = ['This is game ' + gameNumber + ' of the season.'];
  parts.push('DHS season record so far: ' + wins + 'W-' + losses + 'L.');
  if (streak) parts.push('Going into tonight the squad is on a ' + streak.length + '-game ' + (streak.type === 'win' ? 'winning' : 'losing') + ' streak.');
  parts.push('Recent form (oldest to newest): ' + recentForm.map(r => r === 'win' ? 'W' : 'L').join('-') + '.');

  return { gameNumber, record: { wins, losses }, streak, recentForm, text: parts.join(' ') };
}

async function generateStudioForMatch(strategyMatch, force) {
  const odId = strategyMatch.openDotaMatchId;
  if (strategyMatch.studioBinId && !force) return { alreadyExists: true };

  const voices = studioVoices();
  if (!voices.analytic) throw new Error('analytic-röst saknas i bank-config.json');
  const VOICE_MAP = { host: voices.host, analyst1: voices.analytic, analyst2: voices.analytic2 };
  const SETTINGS_MAP = {
    host:     { stability: 0.45, similarity_boost: 0.8, style: 0.5 },
    analyst1: { stability: 0.5,  similarity_boost: 0.8, style: 0.4 },
    analyst2: { stability: 0.5,  similarity_boost: 0.8, style: 0.45 }
  };
  const ANTHROPIC_KEY = process.env.ANTHROPIC_API_KEY;
  const EL_KEY = process.env.ELEVENLABS_API_KEY;
  if (!ANTHROPIC_KEY) throw new Error('ANTHROPIC_API_KEY saknas');
  if (!EL_KEY) throw new Error('ELEVENLABS_API_KEY saknas');

  const heroes = await studioHeroes();
  const res = await fetch('https://api.opendota.com/api/matches/' + odId);
  if (!res.ok) throw new Error('OpenDota ' + res.status);
  const m = await res.json();

  const heroName = id => heroes[id] || ('hero_' + id);
  const min = t => Math.floor(t / 60);
  const matchResult = strategyMatch.matchResult || strategyMatch.result;
  const weAreRadiant = (matchResult === 'win') === !!m.radiant_win;
  const draft = strategyMatch.currentDraft || strategyMatch.draft || {};

  const aliasByHero = {};
  Object.keys(draft).forEach(alias => { aliasByHero[studioNormHero(draft[alias])] = alias; });
  // Vem spelade vad: Steam-konto (OpenDota account_id) i forsta hand — det ar den riktiga datan.
  // Hjaltmatchning mot draften bara som reserv (privat profil). Annars blev en DHS-spelare som
  // valt annat an planen namnlos = "motstandare" i prompten.
  const aliasByAccount = {};
  try {
    (await readPlayers()).forEach(pl => { if (pl.name in draft) playerAccountIds(pl).forEach(id => { aliasByAccount[id] = pl.name; }); });
  } catch (e) { console.error('[studio] spelare kunde inte lasas, kopplar via hjalte:', e.message); }
  const nickFor = p => aliasByAccount[p.account_id] || aliasByHero[studioNormHero(heroName(p.hero_id))] || null;

  const players = (m.players || []).map(p => {
    const isOurSide = (p.player_slot < 128) === weAreRadiant;
    const nick = isOurSide ? nickFor(p) : null;
    const purchases = (p.purchase_log || []).filter(x => STUDIO_NOTABLE_ITEMS.includes(x.key)).map(x => x.key + '@min' + min(x.time));
    return {
      team: p.player_slot < 128 ? 'Radiant' : 'Dire',
      name: nick || undefined,
      is_dhs: nick ? true : undefined,
      hero: heroName(p.hero_id),
      lane_role: p.lane_role,
      kda: p.kills + '/' + p.deaths + '/' + p.assists,
      gpm: p.gold_per_min, xpm: p.xp_per_min, net_worth: p.net_worth,
      last_hits: p.last_hits, denies: p.denies,
      hero_damage: p.hero_damage, tower_damage: p.tower_damage, hero_healing: p.hero_healing,
      obs_placed: p.obs_placed, sen_placed: p.sen_placed,
      stuns_seconds: p.stuns != null ? Math.round(p.stuns) : null,
      teamfight_participation: p.teamfight_participation != null ? Math.round(p.teamfight_participation * 100) + '%' : null,
      buybacks: (p.buyback_log || []).map(b => 'min' + min(b.time)),
      notable_purchases: purchases,
      firstblood: p.firstblood_claimed ? true : undefined
    };
  });

  let pivotalFight = null;
  (m.teamfights || []).forEach(tf => {
    let dhsG = 0, enemyG = 0, dhsPlayers = [], enemyHeroes = [];
    (tf.players || []).forEach((pl, idx) => {
      const op = m.players[idx]; if (!op) return;
      const isUs = (op.player_slot < 128) === weAreRadiant;
      if (isUs) { dhsG += (pl.gold_delta||0); const nick = nickFor(op); dhsPlayers.push(nick || heroName(op.hero_id)); }
      else { enemyG += (pl.gold_delta||0); enemyHeroes.push(heroName(op.hero_id)); }
    });
    if (!dhsPlayers.length || !enemyHeroes.length) return;
    const net = dhsG - enemyG, imp = Math.abs(net) + (tf.deaths||0) * 300;
    if (!pivotalFight || imp > pivotalFight.imp) {
      pivotalFight = { start: tf.start, at_minute: min(tf.start), net_gold_swing: net, dhs_won: net > 0, deaths: tf.deaths||0, dhs_players: dhsPlayers, enemy_heroes: enemyHeroes, imp };
    }
  });
  const teamfights = pivotalFight ? [{
    at_minute: pivotalFight.at_minute,
    net_gold_swing: pivotalFight.net_gold_swing,
    dhs_won: pivotalFight.dhs_won,
    deaths: pivotalFight.deaths,
    dhs_players: pivotalFight.dhs_players,
    enemy_heroes: pivotalFight.enemy_heroes
  }] : [];
  const roshans = (m.objectives || []).filter(o => o.type === 'CHAT_MESSAGE_ROSHAN_KILL').map(o => 'min' + min(o.time));

  // Utmaningsutfall — verifieras mot matchdatan och ges till panelen som underlag
  let challengeResults = null;
  if (Array.isArray(strategyMatch.challenges) && strategyMatch.challenges.length) {
    const odRowByAlias = {};
    (m.players || []).forEach(p => {
      if ((p.player_slot < 128) !== weAreRadiant) return;
      const nick = nickFor(p);
      if (nick) odRowByAlias[nick] = p;
    });
    challengeResults = strategyMatch.challenges.map(ch => {
      const row = odRowByAlias[ch.alias];
      if (!row) return { alias: ch.alias, challenge: ch.text, result: 'unknown — player not found in match data' };
      const r = evalChallenge(ch, row);
      return { alias: ch.alias, challenge: ch.text, target: challengeTargetLabel(ch), actual: r.actual, passed: r.passed, achieved_level: r.level, max_level: r.maxLevel };
    });
  }

  const summary = {
    dhs_team: weAreRadiant ? 'Radiant' : 'Dire',
    dhs_result: matchResult,
    duration_minutes: min(m.duration),
    winner: m.radiant_win ? 'Radiant' : 'Dire',
    score: 'Radiant ' + m.radiant_score + ' — ' + m.dire_score + ' Dire',
    radiant_gold_advantage_per_minute: m.radiant_gold_adv || null,
    biggest_teamfights: teamfights,
    roshan_kills: roshans,
    personal_challenges: challengeResults,
    match_awards: (strategyMatch && strategyMatch.gsiAwards && strategyMatch.gsiAwards.awards && strategyMatch.gsiAwards.awards.length)
      ? strategyMatch.gsiAwards.awards.map(a => ({ award: a.title, player: a.alias, detail: a.text })) : null,
    // Dueller (alla spelare sedan 2026-12-13, skuggduell = mot sin egen normala niva). Aldre matcher: duel/duelResult.
    duels: (() => {
      if (!strategyMatch) return null;
      const ds = Array.isArray(strategyMatch.duels) ? strategyMatch.duels : (strategyMatch.duel ? [strategyMatch.duel] : []);
      const rs = Array.isArray(strategyMatch.duelResults) ? strategyMatch.duelResults : (strategyMatch.duelResult ? [strategyMatch.duelResult] : []);
      const out = ds.map((d, i) => ({ d, r: rs[i] })).filter(x => x.r && x.r.matched).map(({ d, r }) => {
        const who = [d.a, d.b].filter(Boolean);
        return {
          type: d.shadow ? 'shadow duel (vs own usual level)' : 'head-to-head', players: who, stat: d.metric,
          winner: d.shadow ? (r.winner ? d.a : 'the shadow') : (r.winner || 'draw'),
          vs_own_average: Object.fromEntries(who.map(al => [al, r[al].score]))
        };
      });
      return out.length ? out : null;
    })(),
    players: players
  };

  const strategyContext = {
    strategy_name: strategyMatch.name || null,
    archetype: strategyMatch.archetype ? (STUDIO_ARCHETYPE_LABELS[strategyMatch.archetype] || strategyMatch.archetype) : null,
    wildcard: !!strategyMatch.wildcard,
    briefing_excerpt: (strategyMatch.briefingEn || strategyMatch.briefing || '').slice(0, 600) || null,
    planned_draft: draft,
    captain_notes: strategyMatch.captainNotes || null
  };

  let history = [];
  try { history = JSON.parse(fs.readFileSync(RECAP_HISTORY_FILE, 'utf8')); } catch(e) {}
  const recentAngles = history.slice(-4).flatMap(h => h.angles || []);

  // Sasongskontext for storylines — deterministiskt beraknad ur matchhistoriken
  let seasonContext = null;
  try { seasonContext = buildSeasonContext(await readMatches(), strategyMatch, STUDIO_ARCHETYPE_LABELS); }
  catch (e) { console.error('SeasonContext:', e.message); }

  const prompt = 'You are writing the post-match STUDIO segment for an esports broadcast at a private Dota 2 LAN (Dreamhack Limhamn). '
    + 'Three voices on the panel: HOST (curious, guides the conversation, asks real questions, occasionally challenges), '
    + 'ANALYST1 (female, the strategic mind: big picture, momentum, macro decisions, what the teams were TRYING to do) and '
    + 'ANALYST2 (male, the numbers guy: stats, item timings, minute marks, gold curves — grounds every claim in data). '
    + 'The analysts have different perspectives and are allowed to DISAGREE and push back on each other; the host mediates '
    + 'and stirs the pot. Make it feel like a real panel, not people taking turns.'
    + '\n\nUNIQUE ANGLE — THE PLAN: before this match, the DHS squad was given a secret AI-generated strategy (see STRATEGY CONTEXT). '
    + 'The panel KNOWS the plan and the audience loves hearing whether the team actually followed it. Weave the plan-vs-reality '
    + 'thread naturally into the discussion when the data supports it — did they play the archetype? did the plan survive contact?'
    + '\n\nStudy the match data and find what is GENUINELY remarkable about THIS match. Let the data decide the story. '
    + 'Pick the 2-3 threads that matter most in this specific game.'
    + '\n\nIDENTITY RULES: The panel are NEUTRAL broadcasters covering the event — they are NOT on the team and must NEVER '
    + 'say "our team", "we", "us", "ours" or similar about the players. Refer to the featured squad as "the DHS squad", '
    + '"the home crew", "tonight\'s team", or simply by player nicknames — vary it naturally. '
    + 'Players with a "name" field are the featured DHS players — always refer to them by that nickname. '
    + 'Players WITHOUT a name are opponents — refer to them ONLY by hero name. '
    + 'The DHS squad is the emotional center of the recap regardless of who won.'
    + '\n\nPERSONAL COLOR: Where the data genuinely earns it, drop a natural personal remark about one of the DHS players — '
    + 'one or two per recap. NEVER walk through the roster player by player; most of our players should go unmentioned.'
    + '\n\nPERSONAL CHALLENGES: if personal_challenges is present in MATCH DATA, each DHS player had a public personal '
    + 'challenge for this match, with verified results. Each challenge has three escalating levels (L1 hard, L2 harder, '
    + 'L3 nearly impossible); achieved_level says how far they got (0 = missed even L1, 3 = the near-impossible feat). '
    + 'Weave the 1-3 most interesting outcomes into the discussion — a level 3 is a huge deal, a 0 is a flop. Do NOT recite the full challenge list.'
    + ' If duels is present: every DHS player was in a duel. Head-to-head = two DHS players, the winner is whoever beat their OWN usual level in that stat by the most (vs_own_average, in percentile points). Shadow duel = one player against their own usual level (won if vs_own_average > 0). Pick at most one or two duels worth a quick jab — do not list them all.'
    + ' If match_awards is present: fun live-tracked awards for the DHS players (e.g. most distance run, most time dead, most gold left unspent). Pick at most one or two that fit the story — they are jokes and colour, not analysis.'
    + '\n\nTEAMFIGHT: biggest_teamfights in MATCH DATA contains the single most decisive teamfight of the match (net_gold_swing, dhs_won, deaths, who was involved). '
    + 'If — and only if — the conversation naturally reaches that part of the match, have one voice describe what was at stake and who came out ahead. '
    + 'Do not force it in, do not invent a different fight, and never state an exact game-clock time (you don\'t have one, only an approximate minute). '
    + 'On EVERY dialogue line that is primarily about this fight, set "pivotal_fight": true; all other lines: "pivotal_fight": false.'
    + (seasonContext ? '\n\nSEASON CONTEXT — verified facts computed in code from the season\'s match history. '
      + 'Use them for storyline continuity across the season: streaks, revenge games, firsts, deja vu. Weave in the 1-2 '
      + 'that genuinely fit tonight\'s story — never recite the list, and NEVER invent season facts beyond these:\n' + seasonContext : '')
    + (recentAngles.length ? '\n\nANGLES ALREADY USED in recent recaps tonight (find DIFFERENT threads): ' + recentAngles.join('; ') : '')
    + casterPromptSection(casterLogs[String(odId)])
    + '\n\nFormat: 10-14 dialogue lines. HOST opens with a short scene-setting line and closes the segment. '
    + 'Both analysts must speak multiple times, and at least once react directly to what the OTHER analyst just said. '
    + 'Written to be SPOKEN: short sentences, ellipses for pauses, at most one CAPS-emphasized word per line. English.'
    + '\n\nSTRATEGY CONTEXT:\n' + JSON.stringify(strategyContext)
    + '\n\nMATCH DATA:\n' + JSON.stringify(summary)
    + '\n\nReply ONLY with JSON, no markdown: {"headline":"4-8 word segment title","dialogue":[{"speaker":"host"|"analyst1"|"analyst2","text":"...","mentions":["exact nicknames of OUR players explicitly mentioned in this line, empty array if none"],"pivotal_fight":true|false}],"angles":["2-4 word label per main thread"]}';

  let recap = null;
  for (let attempt = 1; attempt <= 2 && !recap; attempt++) {
    const aiRes = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: { 'x-api-key': ANTHROPIC_KEY, 'anthropic-version': '2023-06-01', 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'claude-sonnet-5-5', max_tokens: 6000, thinking: { type: 'between_tools' }, output_config: { effort: 'medium' }, messages: [{ role: 'user', content: prompt }] })
    });
    if (!aiRes.ok) throw new Error('Anthropic ' + aiRes.status + ': ' + (await aiRes.text()).slice(0,200));
    const data = await aiRes.json();
    const text = (data.content || []).map(c => c.text || '').join('').replace(/```json|```/g, '').trim();
    try { recap = JSON.parse(text); }
    catch(e) { if (attempt === 2) throw new Error('Kunde inte tolka AI-svaret'); }
  }
  if (!Array.isArray(recap.dialogue) || !recap.dialogue.length) throw new Error('Tomt dialogue-fält från AI');

  const estimatedChars = recap.dialogue.reduce((s, d) => s + (d.text || '').length, 0);
  await checkElevenLabsQuota(EL_KEY, estimatedChars);

  const validAliases = new Set(Object.keys(draft));
  recap.dialogue.forEach(d => { d.mentions = (d.mentions || []).filter(x => validAliases.has(x)); });

  const segments = [];
  for (let i = 0; i < recap.dialogue.length; i++) {
    const d = recap.dialogue[i];
    const fname = 'seg_' + String(i).padStart(2, '0') + '.mp3';
    const body = { text: d.text, model_id: 'eleven_multilingual_v2', voice_settings: SETTINGS_MAP[d.speaker] || SETTINGS_MAP.analyst1 };
    if (i > 0) body.previous_text = recap.dialogue[i-1].text;
    if (i < recap.dialogue.length - 1) body.next_text = recap.dialogue[i+1].text;
    const tRes = await fetch('https://api.elevenlabs.io/v1/text-to-speech/' + (VOICE_MAP[d.speaker] || voices.analytic), {
      method: 'POST',
      headers: { 'xi-api-key': EL_KEY, 'Content-Type': 'application/json' },
      body: JSON.stringify(body)
    });
    if (!tRes.ok) {
      const errBody = await tRes.text().catch(() => '');
      let detail = errBody;
      try { const j = JSON.parse(errBody); detail = (j.detail && (j.detail.message || j.detail.status)) || errBody; } catch (e) {}
      throw new Error('ElevenLabs ' + tRes.status + ' på replik ' + i + ': ' + detail);
    }
    const audioBase64 = Buffer.from(await tRes.arrayBuffer()).toString('base64');
    await new Promise(r => setTimeout(r, 800));

    // Varje replik far sin egen bin — en delad bin for hela matchen blir for
    // stor for JSONBins 1MiB-request-tak (se STUDIO_MAX_BIN_BYTES ovan).
    const segmentPayload = { audioBase64 };
    checkStudioBinSize(segmentPayload, 'Replik ' + i + ' (' + d.speaker + ')');
    const segmentBinId = await createStudioBin(segmentPayload);

    segments.push({ speaker: d.speaker, text: d.text, mentions: d.mentions, file: fname, binId: segmentBinId, pivotalFight: !!d.pivotal_fight });
  }

  const manifest = {
    odMatchId: String(odId),
    strategyMatchId: strategyMatch.id,
    strategyName: strategyMatch.name || null,
    headline: recap.headline || null,
    generatedAt: new Date().toISOString(),
    segments: segments,
    angles: recap.angles || [],
    challengeResults: challengeResults,
    casterLines: (casterLogs[String(odId)] || []).length, // 0 = castern var inte igang
    pivotalFightStart: pivotalFight ? pivotalFight.start : null
  };

  // Manifestet (text + repliks bin-id:n, inget ljud) far ocksa en egen liten bin.
  const manifestPayload = { manifest };
  checkStudioBinSize(manifestPayload, 'Manifestet');

  let binId = strategyMatch.studioBinId;
  if (binId) await setStudioBinData(binId, manifestPayload);
  else binId = await createStudioBin(manifestPayload);

  history.push({ match_id: String(odId), angles: recap.angles || [], at: new Date().toISOString() });
  fs.writeFileSync(RECAP_HISTORY_FILE, JSON.stringify(history.slice(-10), null, 2));

  return { ok: true, studioBinId: binId, segments: segments.length };
}

// Generera studioanalys i efterhand (knapp i Playbook — samma logik som generate-studio.js CLI)
app.post('/api/studio-generate/:id', async (req, res) => {
  try {
    const matches = await readMatches();
    const match = matches.find(m => m.id === req.params.id);
    if (!match) return res.status(404).json({ error: 'Match not found' });
    if (!match.openDotaMatchId) return res.status(400).json({ error: 'Matchen saknar OpenDota-länk — länka matchen först' });
    serverStatus.generating = true;
    const result = await generateStudioForMatch(match, !!req.body.force);
    if (result.studioBinId) {
      match.studioBinId = result.studioBinId;
      await writeMatches(matches);
      studioManifestCache.delete(match.id);
    }
    res.json(result);
  } catch(e) {
    res.status(500).json({ error: e.message });
  } finally {
    serverStatus.generating = false;
  }
});

// Servera studiomanifest + ljud fran den matchens JSONBin-bin (ersatter statiska filer under public/studio/)
app.get('/studio/:odId/manifest.json', async (req, res) => {
  try {
    const matches = await readMatches();
    const match = matches.find(m => String(m.openDotaMatchId) === req.params.odId);
    if (!match || !match.studioBinId) return res.status(404).json({ error: 'Ingen studioanalys genererad för denna match' });
    const data = await getStudioManifestCached(match);
    res.json(data.manifest);
  } catch(e) { res.status(500).json({ error: e.message }); }
});

app.get('/studio/:odId/:file', async (req, res) => {
  try {
    const matches = await readMatches();
    const match = matches.find(m => String(m.openDotaMatchId) === req.params.odId);
    if (!match || !match.studioBinId) return res.status(404).json({ error: 'Ingen studioanalys genererad för denna match' });
    const manifestData = await getStudioManifestCached(match);
    const seg = (manifestData.manifest.segments || []).find(s => s.file === req.params.file);
    if (!seg || !seg.binId) return res.status(404).json({ error: 'Segment saknas' });
    const segData = await getStudioSegmentCached(seg.binId);
    if (!segData.audioBase64) return res.status(404).json({ error: 'Segmentets ljud saknas' });
    res.set('Content-Type', 'audio/mpeg');
    res.send(Buffer.from(segData.audioBase64, 'base64'));
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// ── STATUS (polling) ─────────────────────────────────
let serverStatus = { generating: false, latestMatchId: null, replayToken: null, studioMatchId: null, studioToken: null };
// Tva olika saker som forr delade latestMatchId (TODO 2026-07-27): latestMatchId = vad TV:n visar
// (andras av repris), liveMatchId = senast skapade strat (Nu-sidan). GSI/overlay/itemtips/
// auto-lankning valjer numera match PER SPELARE, se FLERA MATCHER SAMTIDIGT (resolveLiveMatch).
// Satts BARA nar en ny match skapas (LAN-strat eller pub) och vid omstart — en repris pa TV:n
// mitt i kvallen kan inte langre peka om livefunktionerna till en gammal match.
let liveMatchId = null;
// ── SJALVDIAGNOSTIK ────────────────────────────────────────────────────────
// Hela underlaget for "varfor lastes inte draften av?" i ett svar: hur manga
// capture-requests servern skickade per spelare, om overlayn svarade, vad varje
// slot fick for score, JSONBin-forbrukningen, och GSI-trafiken per spelare.
// Skyddad av samma Basic Auth som resten av sajten (allt utom /api/gsi).
// Ligger bara i minnet — nollstalls vid deploy/omstart, precis som avsett: det
// ar kvallens korning som ska granskas, inte all historik.
app.get('/api/diag', (req, res) => {
  res.json(diag.snapshot({
    // Varfor slutade servern fraga? done=true betyder att capture-flodet stangdes
    // av for matchen (fiender/items fanns redan — eller, fore 2026-08-16, att en
    // misslyckad JSONBin-lasning sag ut som en tom matchlista).
    latestMatchId: serverStatus.latestMatchId,
    liveMatchId: liveMatchId,
    gsiBindings: gsiBinding,
    gsiAliasMatch: gsiAliasMatch,
    perMatch: Object.fromEntries(Object.entries(gsiMatchState).map(([id, s]) => [id, { lastState: s.lastState, captureDone: s.capture.done, captureByAlias: s.capture.byAlias, accumSides: Object.keys(s.accum.bySide), seenUnavailable: [...s.seenUnavailable] }])),
    gsiTeamsKnown: Object.keys(gsiTeamBySteamId).length,
    binCacheKeys: Array.from(binCache.keys())
  }));
});

// Den sparade remsan som PNG — kor topbar-match.js lokalt mot den for att se
// varfor en slot inte gick att identifiera (upplosning, HUD-skal, fel utsnitt).
app.get('/api/diag/capture/:id.png', (req, res) => {
  const buf = diag.image(req.params.id);
  if (!buf) return res.status(404).json({ error: 'ingen sparad bild med det id:t' });
  res.set('Content-Type', 'image/png');
  res.send(buf);
});

// live: Playbook-match-id -> { state, clock, at } fran GSI (bara matcher med GSI-ticks senaste 3 h).
// Nu-sidan visar "Hjalteval"/"Minut 23"/"Klar" per pagaende match. Ligger i minnet (nollstalls vid omstart).
app.get('/api/status', (req, res) => {
  const live = {};
  Object.keys(gsiMatchState).forEach(id => {
    const ms = gsiMatchState[id];
    if (ms && ms.at && Date.now() - ms.at < 3 * 60 * 60 * 1000) live[id] = { state: ms.lastState, clock: ms.clock || 0, at: ms.at };
  });
  // aliasMatch: spelare -> den strat GSI kopplat spelaren till (Nu-sidans "Din match")
  res.json(Object.assign({ liveMatchId: liveMatchId, live: live, aliasMatch: gsiAliasMatch }, serverStatus));
});
app.post('/api/status/generating', (req, res) => {
  serverStatus.generating = !!req.body.generating;
  res.json(serverStatus);
});

// ── OVERLAY (in-game widget, se overlay/) ─────────────
// Generiskt innehall, en kanal per spelaralias — vad som helst kan pusha en notis hit
// (draftandringar, itemtiming osv), widgeten bryr sig bara om {id, kind, title, body}
// och vet inte vad "kind" betyder.
// alias -> { current: msg|null, servedAt: ts, queue: [msg] }. En KO per spelare
// sa att tata pushar (t.ex. itemtips + utmaningsnudge samma GSI-tick) visas
// efter varandra i stallet for att skriva over varandra i overlayn.
const overlayStates = {};
const OVERLAY_EMPTY = { id: null, kind: null, title: '', body: '', ts: 0 };
const OVERLAY_UPDATE_NOTICE = { id: 'update-needed-v2', kind: 'uppdatera overlayn', title: 'Den har overlayn ar en gammal version',
  body: 'Kor "Installera overlay" pa Trupp-sidan i Playbook igen. Nya versionen vilar nar Dota inte kor och tar bort sig sjalv efter LAN:et.', ts: 0, showMs: 30000 };
// Osynliga, tidskritiska notiser (screenshot-begaran) — dessa gar fore kon och
// levereras direkt utan att blockeras av synliga notiser.
const OVERLAY_ACTION_KINDS = new Set(['capture-request', 'capture-ban-request']);
// Hur lange varje synlig notis ligger kvar som "current" innan nasta i kon tar
// over. Nagot kortare an klientens showMs (12s, se overlay/index.html) sa notiser
// avloser varandra utan glapp.
const OVERLAY_DISPLAY_MS = 11000;
// Notiser aldre an sa har ar utspelade och serveras aldrig — se serveOverlay.
const OVERLAY_STALE_MS = 3 * 60 * 1000;

// showMs (valfri): langre visning for notiser med mycket text (t.ex. hela itemplanen).
// Aldre overlay-klienter ignorerar faltet och visar sina vanliga 12 s.
function pushOverlay(alias, kind, title, body, showMs) {
  const msg = { id: Date.now().toString() + '-' + Math.random().toString(36).slice(2, 6), kind: kind, title: title, body: body, ts: Date.now(), delivered: false };
  if (showMs) msg.showMs = showMs;
  const s = overlayStates[alias] || (overlayStates[alias] = { current: null, servedAt: 0, queue: [] });
  if (OVERLAY_ACTION_KINDS.has(kind)) diag.captureRequest(alias, kind);
  if (OVERLAY_ACTION_KINDS.has(kind)) {
    s.current = msg; // preempterar synlig notis — capture maste ske direkt
  } else {
    s.queue.push(msg);
  }
  return msg;
}

// Ger nasta notis for ett alias och avancerar kon. En synlig notis raknas som
// fardigvisad nar den legat OVERLAY_DISPLAY_MS; en action-notis nar den
// levererats en gang. Klienten pollar var 2:a sekund och dedupar pa id, sa den
// hinner fanga varje notis under dess fonster utan nagon klientandring.
function serveOverlay(alias) {
  diag.overlayPoll(alias); // enda stallet bada overlay-routerna passerar — visar vilka widgets som lever
  const s = overlayStates[alias];
  if (!s) return OVERLAY_EMPTY;
  const now = Date.now();
  // Utspelade notiser serveras aldrig. En notis som ingen hamtat ligger kvar i
  // minnet hur lange som helst (kon avancerar bara nar nagon pollar), och
  // klienten startar med lastId=null — utan det har visade en nystartad overlay
  // den senaste notisen direkt, aven om den var timmar gammal (bekraftat
  // 2026-08-09: "Kunde inte lasa av hjaltarna" dok upp innan nagon match ens
  // sokts). Samma sak gjorde att en gammal capture-request kunde utlosa en
  // screenshot av skrivbordet, som sedan raknades som en misslyckad avlasning.
  if (s.current && now - s.current.ts > OVERLAY_STALE_MS) s.current = null;
  while (s.queue.length && now - s.queue[0].ts > OVERLAY_STALE_MS) s.queue.shift();
  const c = s.current;
  const finished = !c || (OVERLAY_ACTION_KINDS.has(c.kind) ? c.delivered : (now - s.servedAt >= (c.showMs ? c.showMs - 1000 : OVERLAY_DISPLAY_MS)));
  if (finished && s.queue.length) {
    s.current = s.queue.shift();
    s.servedAt = now;
  }
  if (s.current) s.current.delivered = true;
  return s.current || OVERLAY_EMPTY;
}

// Widgeten kanner sjalv av spelarens Steam-konto (se overlay/main.js) och slar upp
// ratt alias har, sa INGEN per-spelare-config behovs langre — en och samma
// config.js/overlay-mapp funkar for alla 9 spelare.
app.get('/api/overlay/by-steamid/:accountId', async (req, res) => {
  // Try/catch kravs: alla nio overlays pollar den har routen varannan sekund, och
  // readPlayers kastar numera nar binen inte gar att lasa. Express 4 fangar inte
  // fel ur async-handlers — utan detta skulle ett JSONBin-avbrott bli en
  // unhandled rejection och slaka hela serverprocessen.
  try {
    const accountId = Number(req.params.accountId);
    const players = await readPlayers();
    const p = players.find(pl => playerAccountIds(pl).includes(accountId));
    if (!p) return res.json(OVERLAY_EMPTY);
    const out = Object.assign({}, serveOverlay(p.name), { hud: currentHud(p.name), expiresAt: await overlayExpiresAt() });
    // Overlays fran fore 2026-12-20 (utan ?v=2) pollar dygnet runt och tar aldrig bort sig sjalva.
    // De visar notisen en gang per start (klienten dedupar pa id) nar inget annat ska visas.
    if (!req.query.v && !out.id) Object.assign(out, OVERLAY_UPDATE_NOTICE);
    res.json(out);
  } catch (e) {
    console.error('[overlay/by-steamid]', e.message);
    res.json(OVERLAY_EMPTY); // overlayn visar inget och pollar vidare
  }
});

app.get('/api/overlay/:alias', (req, res) => {
  res.json(Object.assign({}, serveOverlay(req.params.alias), { hud: currentHud(req.params.alias) }));
});
app.post('/api/overlay/:alias', (req, res) => {
  res.json(pushOverlay(req.params.alias, req.body.kind || 'test', req.body.title || '', req.body.body || ''));
});

// Tar emot en topbar-screenshot fran overlay-widgeten (svar pa capture-request,
// se GSI-handlern), identifierar FIENDESIDANS fem hjaltar via template matching
// (topbar-match.js) och genererar itemtips — vagen runt att GSI aldrig exponerar
// fiendehjaltar i All Pick (bekraftat 2026-07-13).
app.post('/api/overlay-capture', async (req, res) => {
  // Varje forsok hamnar i diagnostikbufferten redan har (se diag.js) — rec muteras
  // vid varje utgang nedan, sa /api/diag visar exakt var avlasningen tog slut.
  const rec = diag.capture({ accountId: Number(req.body && req.body.accountId) || null });
  try {
    const accountId = Number(req.body.accountId);
    const image = req.body.image; // base64-PNG, bara skarmens topp-remsa
    if (!accountId || !image) { rec.outcome = 'ogiltig request (accountId/image saknas)'; return res.status(400).json({ error: 'accountId + image kravs' }); }
    const players = await readPlayers();
    const p = players.find(pl => playerAccountIds(pl).includes(accountId));
    if (!p) { rec.outcome = 'okant steam-konto'; return res.status(404).json({ error: 'okant steam-konto' }); }
    rec.alias = p.name;
    const steamid64 = (BigInt(accountId) + STEAM64_OFFSET).toString();
    const myTeam = gsiTeamBySteamId[steamid64];
    if (!myTeam) { rec.outcome = 'GSI har inte rapporterat lagsida an'; return res.status(409).json({ error: 'GSI har inte rapporterat lagsida an — kan inte veta vilken sida som ar fienden' }); }
    const enemySide = myTeam === 'radiant' ? 'dire' : 'radiant';
    rec.enemySide = enemySide;

    // Pub-strategi-session? Da lases BADA sidorna av topbaren (alla 10 hjaltar)
    // och en spelplan for den redan lasta draften genereras, istallet for
    // LAN-flodets fiende-avlasning mot latestMatchId.
    const pubSess = pubFindSessionByAlias(p.name);
    if (pubSess && !pubSess.playbookMatchId) {
      rec.mode = 'pub';
      if (pubSess.generating) { rec.outcome = 'annan capture genererade redan'; return res.json({ ok: true, pending: true }); }
      pubSess.generating = true;
      try {
        const buf = Buffer.from(image, 'base64');
        const ownResult = await identifyTopbarHeroes(buf, myTeam);
        const enemyResult = await identifyTopbarHeroes(buf, enemySide);
        rec.ok = ownResult.ok && enemyResult.ok;
        rec.slots = { egna: ownResult.slots, fiender: enemyResult.slots };
        rec.reason = ownResult.reason || enemyResult.reason;
        diag.captureImage(rec, buf);
        console.log('[PUB capture] egna ok=' + ownResult.ok, JSON.stringify(ownResult.heroes),
          '| fiender ok=' + enemyResult.ok, JSON.stringify(enemyResult.heroes));
        // Bast-per-slot over forsoken, samma maskineri som LAN-flodet (se
        // gsiCaptureAccum nedan). Utan detta maste EN enda frame traffa alla TIO
        // ikonerna samtidigt — dubbelt sa svart som LAN-vagens fem, och en enskild
        // slot fladdrar (dokumenterat 2026-07-20/07-26). Draften ar last nar vi
        // borjar fraga, sa topbaren andrar sig inte mellan forsoken, och sessionen
        // ar nycklad pa matchid+lag sa ingen annan match kan blandas in.
        pubSess.slotsOwn = mergeBestSlots(pubSess.slotsOwn, ownResult.slots);
        pubSess.slotsEnemy = mergeBestSlots(pubSess.slotsEnemy, enemyResult.slots);
        const own = evaluateSlots(pubSess.slotsOwn);
        const enemy = evaluateSlots(pubSess.slotsEnemy);
        if (own.ok && !ownResult.ok) console.log('[PUB capture] egna: full avlasning via bast-per-slot:', JSON.stringify(own.heroes));
        if (enemy.ok && !enemyResult.ok) console.log('[PUB capture] fiender: full avlasning via bast-per-slot:', JSON.stringify(enemy.heroes));
        // Till skillnad fran itemtipsen (som nojer sig med >=3/5 sakra) kravs full
        // avlasning har: spelplanen skrivs mot bada lagens kompletta sammansattning,
        // och en gissad hjalte skulle ge en tyst felaktig strategi.
        if (!own.ok || !enemy.ok) {
          if (pubSess.captureAttempts >= PUB_CAPTURE_MAX_ATTEMPTS) {
            pubSess.failed = true;
            pushOverlay(p.name, 'pub-strategi', 'Pub-strategi',
              'Kunde inte lasa av hjaltarna fran skarmen (egna ' + confidentHeroes(pubSess.slotsOwn).length
              + '/5, fiender ' + confidentHeroes(pubSess.slotsEnemy).length + '/5) — ingen strategi genererad.');
          }
          rec.outcome = 'pub: ofullstandig avlasning (egna ' + confidentHeroes(pubSess.slotsOwn).length
            + '/5, fiender ' + confidentHeroes(pubSess.slotsEnemy).length + '/5)' + (pubSess.failed ? ' — gav upp' : ' — vantar pa fler forsok');
          return res.json({ ok: false, reason: own.reason || enemy.reason, own: own.slots, enemy: enemy.slots });
        }
        const pubMatch = await createPubMatch(pubSess, own.heroes, enemy.heroes);
        await generateItemTipsForMatch(pubMatch.id, enemy.heroes);
        // Recap direkt i overlayn (strateginamn + briefing + spelarens egna
        // nyckelitems) sa spelaren far hela planen upp pa skarmen redan nu, i
        // stallet for forst nar item-paminnelserna borjar ticka in live.
        await pushPubRecap(pubMatch.id, pubSess);
        // Utmaningarna genereras sist (efter att recapen hunnit visas). Sjalva
        // overlay-pushen sker klockstyrt i GAME_IN_PROGRESS-blocket — samma
        // vag for vanlig och omvand strategi.
        generateChallengesForMatch(pubMatch.id)
          .catch(e => console.error('[PUB] Utmaningar:', e.message));
        rec.outcome = 'pub: spelplan genererad (' + pubMatch.id + ')';
        return res.json({ ok: true, pub: true, matchId: pubMatch.id, own: ownResult.heroes, enemies: enemyResult.heroes });
      } finally { pubSess.generating = false; }
    }

    // Spelarens match (se FLERA MATCHER SAMTIDIGT) — satt av spelarens senaste GSI-tick
    const capMatchId = gsiAliasMatch[p.name] || await resolveLiveMatch(p.name, null, null, null);
    if (!capMatchId) { rec.outcome = 'ingen aktiv strat for ' + p.name; return res.json({ ok: false, reason: 'ingen aktiv strategi' }); }
    const cms = gsiM(capMatchId);
    const lanBuf = Buffer.from(image, 'base64');
    const result = await identifyTopbarHeroes(lanBuf, enemySide);
    rec.mode = 'lan';
    rec.ok = result.ok;
    rec.slots = result.slots;
    rec.reason = result.reason;
    diag.captureImage(rec, lanBuf);
    console.log('[capture]', enemySide, 'ok=' + result.ok, JSON.stringify(result.heroes), result.reason || '');
    // Per-slot score/margin/runnerUp — utan detta kravdes en extra rond med
    // riktiga skarmdumpar 2026-07-20 for att forsta VARFOR ett gissat namn
    // (Visage/Puck) inte var den faktiska hjalten (Spectre, aldrig ens
    // tvaa-kandidat i finpasset). Loggas alltid, inte bara vid ok:false, sa
    // aven "lyckade" avlasningar kan granskas i efterhand.
    console.log('[capture-slots]', JSON.stringify(result.slots));

    // Bast-per-slot over flera frames OCH flera spelare: en enskild frame (skarm)
    // kan lasa 4/5 sakert och sloumpa pa den femte (t.ex. Visage/Puck 2026-07-20)
    // — en annan frame, ofta fran en ANNAN spelares skarm/upplosning, kan lasa
    // just den sloten sakert. Vi slar ihop per position (hogst score vinner) och
    // utvarderar den SAMMANSLAGNA avlasningen. Nyckel: matchId + fiendesida, sa en
    // spelare pa fel lag aldrig matar in vart eget lag i samma hink.
    const bucket = cms.accum.bySide[enemySide] || (cms.accum.bySide[enemySide] = { slots: null, since: 0 });
    // Merge ar synkron (ingen await mellan las och skriv) sa samtidiga POST:ar
    // fran flera spelare inte kan tappa varandras bidrag.
    bucket.slots = mergeBestSlots(bucket.slots, result.slots);
    const merged = evaluateSlots(bucket.slots);
    const confident = confidentHeroes(bucket.slots);
    rec.confident = confident; // efter bast-per-slot-mergen over alla spelares skarmar

    // Vilka hjaltar bygger vi itemtips mot? Hela femman om alla lastes sakert,
    // annars delträff: >=3 sakra hjaltar racker (beslut 2026-07-26 — hellre tips
    // mot de sakra an inget alls). <=2 sakra ger for tunt underlag → be om
    // manuell ifyllnad istallet.
    const heroesToUse = merged.ok ? merged.heroes : (confident.length >= 3 ? confident : null);
    if (merged.ok && !result.ok) console.log('[capture] full avlasning via bast-per-slot:', JSON.stringify(merged.heroes));

    if (!heroesToUse) {
      // Bara nar spelarens alla forsok ar slut — tidigare kom notisen efter forsta
      // misslyckade bilden (svart overgang/skymd skarm) fast nasta forsok lyckades.
      const capSt = cms.capture.byAlias[p.name];
      const outOfTries = !capSt || capSt.attempts >= GSI_CAPTURE_MAX_ATTEMPTS;
      if (outOfTries && tipsEnabled(p, 'itemTipsEnabled')) pushOverlay(p.name, 'itemtips', 'Itemtips', 'Kunde bara lasa av ' + confident.length + '/5 fiendehjaltar sakert — fyll i dem manuellt i Playbook.');
      rec.outcome = 'for fa sakra slots (' + confident.length + '/5) — bad om manuell ifyllnad';
      return res.json({ ok: false, reason: merged.reason, confident, heroes: merged.heroes, slots: merged.slots });
    }

    // Insamlingsfonster: en full 5/5-avlasning genererar direkt (inget att vinna
    // pa att vanta). En delträff (3-4/5) vantar GSI_CAPTURE_COLLECT_MS sa fler
    // spelares skarmar hinner fylla i de saknade sloten innan vi laser matchen
    // (generateItemTipsForMatch satter match.items → oaterkalleligt for matchen).
    if (!merged.ok) {
      if (!bucket.since) {
        bucket.since = Date.now();
        console.log('[capture] deltraff ' + confident.length + '/5 (' + enemySide + ') — vantar in fler skarmar ' + (GSI_CAPTURE_COLLECT_MS / 1000) + 's');
        rec.outcome = 'deltraff ' + confident.length + '/5 — insamlingsfonstret oppnat';
        return res.json({ ok: true, collecting: true, confident, slots: merged.slots });
      }
      if (Date.now() - bucket.since < GSI_CAPTURE_COLLECT_MS) {
        rec.outcome = 'deltraff ' + confident.length + '/5 — vantar in fler skarmar';
        return res.json({ ok: true, collecting: true, confident, slots: merged.slots });
      }
      console.log('[capture] deltraff ' + confident.length + '/5 (' + enemySide + '), fonster ute — genererar mot:', JSON.stringify(confident));
    }

    const partial = !merged.ok; // deltraff → nagra slots kunde inte lasas sakert
    const generated = await generateItemTipsForMatch(capMatchId, heroesToUse, partial);
    // Push ALLTID nagot har — annars ser spelaren tyst ingenting alls om
    // generateItemTipsForMatch av nagon anledning inte genererade (redan gjort,
    // ingen matchad match, saknad strategitext) trots att fienderna las av korrekt.
    if (generated || generated === null) {
      // Itemplanen ("Din itemplan") pushas till varje spelare i generateItemTipsForMatch.
      // null = en lagkamrats bild genererar redan (eller har gjort det) — ingen felnotis.
    } else {
      if (tipsEnabled(p, 'itemTipsEnabled')) pushOverlay(p.name, 'itemtips', 'Fiender identifierade', 'Fiender: ' + heroesToUse.join(', ') + '. Kunde inte generera itemtips automatiskt just nu — kolla matchen i Playbook.');
    }
    rec.outcome = (partial ? 'deltraff ' + heroesToUse.length + '/5' : 'full avlasning 5/5')
      + (generated ? ' — itemtips genererade' : ' — inga itemtips genererades');
    res.json({ ok: true, partial, heroes: heroesToUse, generated, slots: merged.slots });
  } catch (e) {
    rec.outcome = 'fel: ' + e.message;
    res.status(500).json({ error: e.message });
  }
});

// Tar emot en ban-logg-screenshot fran overlay-widgeten (svar pa
// capture-ban-request, se GSI-handlern), laser av bannade hjaltar via OCR
// (ban-log-match.js) och matar dem in i samma ban-ersattningslogik som
// Captain's Mode-flodet — vagen runt att GSI:s draft-objekt alltid ar tomt
// i All Pick (bekraftat 2026-07-13).
app.post('/api/overlay-ban-capture', async (req, res) => {
  try {
    const accountId = Number(req.body.accountId);
    const image = req.body.image; // base64-PNG, bara ban-logg-panelen
    if (!accountId || !image) return res.status(400).json({ error: 'accountId + image kravs' });
    const players = await readPlayers();
    const p = players.find(pl => playerAccountIds(pl).includes(accountId));
    if (!p) return res.status(404).json({ error: 'okant steam-konto' });
    const banMatchId = gsiAliasMatch[p.name] || await resolveLiveMatch(p.name, null, null, null);
    if (!banMatchId) return res.json({ ok: false, reason: 'ingen aktiv strategi' });
    const seen = gsiM(banMatchId).seenUnavailable;
    const detected = await readBannedHeroes(Buffer.from(image, 'base64'));
    const newlyUnavailable = detected.filter(h => !seen.has(h));
    detected.forEach(h => seen.add(h));
    console.log('[ban-capture]', banMatchId, JSON.stringify(detected), 'nya:', JSON.stringify(newlyUnavailable));
    await applyNewlyUnavailableHeroes(newlyUnavailable, banMatchId);
    res.json({ ok: true, detected, newlyUnavailable });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Tar emot matchid-observationer fran overlay-widgetens console.log-tail
// (Dota skriver "Player AccountID N connecting to MatchID M" i klartext vid
// anslutning till matchservern — kraver -condebug i Steams launch options,
// se overlay/console-tail.js). Anvands som verifiering/fallback for GSI:s
// map.matchid i pub-strategiflodet: console-raden dyker upp redan innan
// HERO_SELECTION och ar oberoende av GSI.
let consoleMatchIdByAccount = {}; // accountId (32-bit) -> { matchId, ts }
app.post('/api/overlay-console-event', async (req, res) => {
  try {
    const accountId = Number(req.body.accountId);
    const matchId = String(req.body.matchId || '');
    if (!accountId || !/^\d+$/.test(matchId)) return res.status(400).json({ error: 'accountId + matchId kravs' });
    const players = await readPlayers();
    const p = players.find(pl => playerAccountIds(pl).includes(accountId));
    if (!p) return res.status(404).json({ error: 'okant steam-konto' });
    // logAccountId ar id:t Dota sjalv skrev i loggraden — ska normalt matcha Steam-kontot
    if (req.body.logAccountId && String(req.body.logAccountId) !== String(accountId)) {
      console.log('[console-event] accountId-avvikelse: steam=' + accountId + ' logg=' + req.body.logAccountId);
    }
    consoleMatchIdByAccount[accountId] = { matchId: matchId, ts: Date.now() };
    console.log('[console-event]', p.name, 'ansluten till match', matchId);
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── PUB-STRATEGI (omvand strategigenerering: last draft → spelplan) ──────────
// For casual/ranked utanfor LAN: en spelare "armerar" sig via knappen pa sitt
// spelarkort (Hero Pool-sidan). Nar GSI sedan rapporterar en match grupperas
// alla armerade DHS-spelare i SAMMA match+lag (map.matchid + team_name) till en
// session, topbaren lases av (BADA sidorna = alla 10 hjaltar) via samma
// overlay-capture-flode som LAN-matcherna, och en spelplan genereras for den
// redan lasta draften. Ingen hemlig arketyp — briefingen kan visas direkt.
// Matchen lankas till OpenDota direkt via GSI:s matchid (ingen 45-min-heuristik).
let pubArmed = {}; // alias -> { armedAt, playbookMatchId }
let pubSessions = {}; // "dotaMatchId:team" -> session (se GSI-hooken for falten)
const PUB_ARM_TTL_MS = 2 * 60 * 60 * 1000; // armering sjalvdör efter 2h utan match
// Antal screenshot-forsok innan omvand strategi ger upp. Hojt fran 5 (2026-08-09)
// av samma skal som LAN-flodets GSI_CAPTURE_MAX_ATTEMPTS hojdes till 8: en osaker
// slot fladdrar, och nu ackumuleras forsoken bast-per-slot i stallet for att varje
// frame maste traffa allt sjalv.
const PUB_CAPTURE_MAX_ATTEMPTS = 8;

function pubPrune() {
  const now = Date.now();
  Object.keys(pubArmed).forEach(a => { if (now - pubArmed[a].armedAt > PUB_ARM_TTL_MS) delete pubArmed[a]; });
  Object.keys(pubSessions).forEach(k => { if (now - pubSessions[k].createdAt > 3 * 60 * 60 * 1000) delete pubSessions[k]; });
}
function pubFindSessionByAlias(alias) {
  return Object.values(pubSessions).find(s => s.players[alias]) || null;
}

app.post('/api/pub/arm/:alias', async (req, res) => {
  try {
    const players = await readPlayers();
    if (!players.find(p => p.name === req.params.alias)) return res.status(404).json({ error: 'Okand spelare' });
    pubArmed[req.params.alias] = { armedAt: Date.now(), playbookMatchId: null };
    // Koppla loss spelaren fran en REDAN KLAR session fran en tidigare match.
    // Annars plockar /api/pub/status upp den gamla matchens playbookMatchId via
    // pubFindSessionByAlias-fallbacken och rapporterar "ready" direkt vid ny
    // armering — knappen visade da forra matchens strategi i stallet for att
    // vanta pa den nya (bugg 2026-07-24, live-test). En PAGAENDE (ej klar)
    // session nollstalls i stallet for nytt avlasningsforsok.
    Object.values(pubSessions).forEach(s => {
      if (s.players[req.params.alias] && s.playbookMatchId) delete s.players[req.params.alias];
    });
    const sess = pubFindSessionByAlias(req.params.alias);
    // Slotarna nollas ocksa: en ny armering betyder att forra rundans avlasning
    // domdes ut, och da ska inte dess sammanslagna slots leva vidare.
    if (sess && !sess.playbookMatchId) {
      sess.captureAttempts = 0; sess.failed = false;
      sess.slotsOwn = null; sess.slotsEnemy = null;
    }
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});
app.post('/api/pub/disarm/:alias', (req, res) => {
  delete pubArmed[req.params.alias];
  res.json({ ok: true });
});
app.get('/api/pub/status', (req, res) => {
  pubPrune();
  const out = {};
  Object.keys(pubArmed).forEach(alias => {
    const sess = pubFindSessionByAlias(alias);
    const ready = pubArmed[alias].playbookMatchId || (sess && sess.playbookMatchId) || null;
    const failed = sess && !ready && (sess.failed
      || (sess.captureAttempts >= PUB_CAPTURE_MAX_ATTEMPTS && Date.now() - sess.lastCaptureReq > 60000)); // overlayn svarar inte
    out[alias] = {
      state: ready ? 'ready' : failed ? 'failed' : sess ? 'match' : 'armed',
      playbookMatchId: ready
    };
  });
  res.json(out);
});

// Bygger Playbook-matchen for en pub-session nar bada topbar-sidorna ar avlasta.
// ── LAN-RAKNING (2027-01-02) ─────────────────────────────────
// 6-7 spelare pa plats: fem kor den officiella matchen, ovriga en egen vid sidan om.
// lanCounts satts nar matchen skapas (minst 3 av vara = raknas) och kan andras for hand
// i Playbook (PUT /lan-counts). Aldre matcher saknar faltet och raknas som forut; auto-fangade
// raknas bara om nagon slar pa dem. LAN_START finns aven i index.html — hall dem lika.
const LAN_START = Date.parse('2027-01-02T05:00:00Z');
const LAN_MIN_PLAYERS = 3;
function countsForLan(m) { return m.lanCounts === true || (m.lanCounts === undefined && m.mode !== 'auto'); }
// Matchnummer inom LAN:et — TV:ns valkomstsekvens spelas pa nummer 1, sa tester och
// auto-fangade matcher fran fore LAN:et far inte ata upp det. Sidomatcher far aldrig nummer 1.
function nextGameNumber(matches, counts) {
  if (!counts) return Math.max(2, matches.length + 1);
  return matches.filter(m => countsForLan(m) && new Date(m.createdAt).getTime() >= LAN_START).length + 1;
}

async function createPubMatch(sess, ownHeroes, enemyHeroes) {
  const idToName = await studioHeroes();
  const draft = {};
  Object.keys(sess.players).forEach(alias => {
    const hid = sess.players[alias].heroId;
    if (hid && idToName[hid]) draft[alias] = idToName[hid];
  });
  const dhsList = Object.keys(draft).map(a => a + ' - ' + draft[a]).join(', ') || '(ingen identifierad an)';

  const prompt = 'Du ar en Dota 2-coach. En match ar REDAN IGANG — draften ar last och kan inte andras. '
    + 'Skriv en spelplan for hur VART lag vinner med exakt den har sammansattningen.\n\n'
    + 'VART LAG (alla 5 hjaltar): ' + ownHeroes.join(', ') + '\n'
    + 'VARA EGNA SPELARE i laget: ' + dhsList + ' — ovriga ar okanda lagkamrater (randoms).\n'
    + 'MOTSTANDARNA: ' + enemyHeroes.join(', ') + '\n\n'
    + 'Fokusera pa: win condition, laning, powerspikes/timing-fonster, teamfight-roller och vad som ska undvikas. '
    + 'Ge konkreta individuella instruktioner for VARA spelare (alias ovan); okanda lagkamrater behandlas oversiktligt utifran deras hjaltar.\n\n'
    + 'Svara EXAKT i detta format:\n'
    + 'PUBSTRAT_JSON_START\n{"name":"Kort slagkraftigt strateginamn pa svenska"}\nPUBSTRAT_JSON_END\n\n'
    + 'KAPTENSBRIEFING_START\nMax 4 meningar pa svenska, kan lasas hogt direkt i voicen.\nKAPTENSBRIEFING_END\n\n'
    + 'Darefter sjalva spelplanen i markdown med max 3 rubriker. Anvand svenska.';

  const text = await callClaude(prompt, 2500);
  let name = 'Pub-strategi';
  const nameMatch = text.match(/PUBSTRAT_JSON_START([\s\S]*?)PUBSTRAT_JSON_END/);
  if (nameMatch) { try { name = JSON.parse(nameMatch[1].trim()).name || name; } catch (e) {} }
  const briefMatch = text.match(/KAPTENSBRIEFING_START([\s\S]*?)KAPTENSBRIEFING_END/);
  const briefing = briefMatch ? briefMatch[1].trim() : '';
  const strategy = text
    .replace(/PUBSTRAT_JSON_START[\s\S]*?PUBSTRAT_JSON_END/, '')
    .replace(/KAPTENSBRIEFING_START[\s\S]*?KAPTENSBRIEFING_END/, '')
    .trim();

  const allPlayers = await readPlayers();
  const matches = await readMatches();
  const lanCounts = Object.keys(sess.players).length >= LAN_MIN_PLAYERS;
  const match = {
    id: Date.now().toString(),
    createdAt: new Date().toISOString(),
    gameNumber: nextGameNumber(matches, lanCounts),
    lanCounts: lanCounts,
    mode: 'pub',
    matchMode: 'season',
    name: name,
    briefing: briefing,
    briefingEn: '',
    captainNotes: '',
    wildcard: false,
    style: 'standard',
    archetype: null,
    players: allPlayers.filter(p => draft[p.name]),
    strategy: strategy,
    draft: draft,
    teamHeroes: ownHeroes,
    enemies: enemyHeroes,
    items: null,
    openDotaMatchId: sess.dotaMatchId
  };
  matches.unshift(match);
  await writeMatches(matches);
  sess.playbookMatchId = match.id;
  Object.keys(sess.players).forEach(a => { if (pubArmed[a]) pubArmed[a].playbookMatchId = match.id; });
  // (latestMatchId rors inte: TV:n ska inte kora en presentation for en pubmatch)
  liveMatchId = match.id;
  // Las Dota-matchen+laget till pub-matchen direkt (se FLERA MATCHER SAMTIDIGT)
  gsiBinding[sess.dotaMatchId + ':' + sess.team] = match.id;

  // Utmaningarna genereras av anroparen (overlay-capture) EFTER item-tipsen och
  // recapen, sa att recapen hinner visas i overlayn innan utmaningen pushas dit.
  console.log('[PUB] Match skapad:', match.id, name, '(OpenDota ' + sess.dotaMatchId + ')');
  return match;
}

// Skickar en kompakt recap till varje DHS-spelares overlay nar en omvand
// strategi ar klar: strateginamn, briefing och spelarens egna nyckelitems med
// senaste koptid. Ersatter den gamla "kolla Playbook"-notisen sa spelaren far
// hela planen direkt i overlayn i stallet for forst nar item-paminnelserna
// borjar ticka in live under matchen.
async function pushPubRecap(matchId, sess) {
  const matches = await readMatches();
  const match = matches.find(m => m.id === matchId);
  if (!match) return;
  Object.keys(sess.players).forEach(alias => {
    let body = match.name || 'Omvand strategi';
    if (match.briefing) body += '\n\n' + match.briefing;
    const timings = match.items ? parsePlayerItemTimings(match.items, alias) : [];
    if (timings.length) {
      body += '\n\nDina nyckelitems: ' + timings.map(t => t.item + ' (min ' + t.minute + ')').join(', ');
    }
    body += '\n\nItempaminnelser dyker upp live nar det ar dags att kopa.';
    pushOverlay(alias, 'pub-strategi', 'Omvand strategi klar', body);
  });
}

// Nedladdningsbar overlay/config.js — EN och samma fil till alla 9 spelare.
// Ingen alias behovs, widgeten kanner sjalv av vem som ar inloggad i Steam.
// Skyddad av samma Basic Auth som resten av sajten.
app.get('/api/overlay-config', async (req, res) => {
  let expiresAt = '';
  try { expiresAt = await overlayExpiresAt(); } catch (e) {}
  const content = "window.OVERLAY_CONFIG = {\n"
    + "  baseUrl: '" + (process.env.PUBLIC_URL || 'https://dhs27.up.railway.app') + "/api/overlay',\n"
    + "  alias: '', // fallback om Steam inte kunde identifieras — normalt behovs detta inte\n"
    + "  password: '" + (process.env.SITE_PASSWORD || '').replace(/'/g, "\\'") + "',\n"
    + "  pollMs: 2000,\n"
    + "  showMs: 12000,\n"
    + "  expiresAt: '" + expiresAt + "' // satts i Admin; overlayn tar bort sig sjalv efter detta datum (och senast 7 dagar efter installation)\n"
    + "};\n";
  res.set('Content-Type', 'application/javascript');
  res.set('Content-Disposition', 'attachment; filename="config.js"');
  res.send(content);
});

// ── INSTALLATION AV OVERLAYN (en fil per spelardator) ──────────────────────────
// Playbook -> "Installera overlay" laddar ner en .bat som hamtar overlay/install-overlay.ps1
// harifran och kor den: laddar ner overlayn, Node/Electron, GSI-filen, autostart, start, kontroller.
const OVERLAY_FILES = ['main.js', 'preload.js', 'index.html', 'console-tail.js', 'package.json', 'package-lock.json', 'install-overlay.ps1', 'uninstall-overlay.ps1'];

// ── OVERLAYNS UTGANGSDATUM (integritet) ────────────────────────────────────────
// Overlayn ska bara leva under LAN:et. Datumet (YYYY-MM-DD, galler till och med den
// dagen) satts i Admin, bakas in i config.js vid installation och skickas med i
// varje poll. Overlayn tar dessutom bort sig sjalv senast 7 dagar efter installation,
// oavsett vad som star har — servern kan bara korta tiden, aldrig forlanga den.
async function overlayExpiresAt() {
  const cfg = await readAppConfig();
  return (cfg && /^\d{4}-\d{2}-\d{2}$/.test(cfg.overlayExpiresAt || '')) ? cfg.overlayExpiresAt : '';
}
app.get('/api/admin/overlay', async (req, res) => {
  try { res.json({ expiresAt: await overlayExpiresAt() }); }
  catch (e) { res.status(500).json({ error: e.message }); }
});
app.put('/api/admin/overlay', async (req, res) => {
  try {
    const v = String(req.body.expiresAt || '');
    if (v && !/^\d{4}-\d{2}-\d{2}$/.test(v)) return res.status(400).json({ error: 'expiresAt maste vara YYYY-MM-DD eller tomt' });
    const cfg = await readAppConfig();
    await writeAppConfig(Object.assign({}, cfg, { overlayExpiresAt: v }));
    res.json({ expiresAt: await overlayExpiresAt() });
  } catch (e) { res.status(500).json({ error: e.message }); }
});
app.get('/api/overlay-files/:name', (req, res) => {
  if (!OVERLAY_FILES.includes(req.params.name)) return res.status(404).send('okand fil');
  res.sendFile(path.join(__dirname, 'overlay', req.params.name));
});
app.get('/api/overlay/whoami/:accountId', async (req, res) => {
  try {
    const accountId = Number(req.params.accountId);
    const p = (await readPlayers()).find(pl => playerAccountIds(pl).includes(accountId));
    res.json({ alias: p ? p.name : null });
  } catch (e) { res.status(500).json({ error: e.message }); }
});
// .bat som hamtar ett av overlay-skripten harifran och kor det (installera/avinstallera)
function overlayScriptBat(script, title, withAuthArgs) {
  const base = process.env.PUBLIC_URL || 'https://dhs27.up.railway.app';
  const passB64 = Buffer.from(process.env.SITE_PASSWORD || '', 'utf8').toString('base64');
  const ps = "[Net.ServicePointManager]::SecurityProtocol='Tls12';"
    + "$a='Basic '+[Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes('x:'+[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('" + passB64 + "'))));"
    + "$p=Join-Path $env:TEMP 'dhs-" + script + "';"
    + "Invoke-WebRequest -UseBasicParsing -Headers @{Authorization=$a} -Uri '" + base + "/api/overlay-files/" + script + "' -OutFile $p;"
    + "& $p" + (withAuthArgs ? " -Base '" + base + "' -PassB64 '" + passB64 + "'" : '');
  return '@echo off\r\ntitle ' + title + '\r\n'
    + 'powershell -NoProfile -ExecutionPolicy Bypass -Command "' + ps + '"\r\n'
    + 'echo.\r\npause\r\n';
}
app.get('/api/overlay-installer', (req, res) => {
  res.set('Content-Type', 'application/octet-stream');
  res.set('Content-Disposition', 'attachment; filename="dhs-overlay-installera.bat"');
  res.send(overlayScriptBat('install-overlay.ps1', 'DHS Playbook - installerar overlayn', true));
});
// Tar bort allt overlayn lagt pa datorn: appen, autostarten, GSI-filen, dhsoverlay://-lanken och loggarna
app.get('/api/overlay-uninstaller', (req, res) => {
  res.set('Content-Type', 'application/octet-stream');
  res.set('Content-Disposition', 'attachment; filename="dhs-overlay-avinstallera.bat"');
  res.send(overlayScriptBat('uninstall-overlay.ps1', 'DHS Playbook - tar bort overlayn', false));
});

// Nedladdningsbar Dota 2 GSI-cfg med ratt URL + token ifyllt.
app.get('/api/gsi-config', (req, res) => {
  const url = (process.env.PUBLIC_URL || 'https://dhs27.up.railway.app') + '/api/gsi';
  const content = '"DHS Playbook GSI"\n{\n'
    + '    "uri"           "' + url + '"\n'
    + '    "timeout"       "5.0"\n'
    + '    "buffer"        "0.1"\n'
    + '    "throttle"      "0.1"\n'
    + '    "heartbeat"     "30.0"\n'
    + '    "data"\n    {\n'
    + '        "provider"      "1"\n'
    + '        "map"           "1"\n'
    + '        "player"        "1"\n'
    + '        "hero"          "1"\n'
    + '        "abilities"     "1"\n'
    + '        "items"         "1"\n'
    + '        "draft"         "1"\n'
    + '    }\n'
    + '    "auth"\n    {\n'
    + '        "token"         "' + (process.env.GSI_TOKEN || '') + '"\n'
    + '    }\n'
    + '}\n';
  res.set('Content-Type', 'text/plain');
  res.set('Content-Disposition', 'attachment; filename="gamestate_integration_dhs.cfg"');
  res.send(content);
});

// Trigga studiosandning pa TV:n for en match med genererad studioanalys
app.post('/api/studio-play/:id', async (req, res) => {
  try {
    const matches = await readMatches();
    const match = matches.find(m => m.id === req.params.id);
    if (!match) return res.status(404).json({ error: 'Match not found' });
    if (!match.openDotaMatchId) return res.status(400).json({ error: 'Matchen saknar OpenDota-lank' });
    if (!match.studioBinId) return res.status(404).json({ error: 'Ingen studioanalys genererad — kor generate-studio.js forst' });
    serverStatus.studioMatchId = match.id;
    serverStatus.studioToken = Date.now().toString();
    res.json({ ok: true });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// Trigga TV-repris för en befintlig match
app.post('/api/replay/:id', async (req, res) => {
  try {
    const matches = await readMatches();
    const match = matches.find(m => m.id === req.params.id);
    if (!match) return res.status(404).json({ error: 'Not found' });
    serverStatus.generating = true;
    setTimeout(() => {
      serverStatus.latestMatchId = match.id;
      serverStatus.replayToken = Date.now().toString();
      serverStatus.generating = false;
    }, 500);
    res.json({ ok: true });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// ── PERSONLIGA UTMANINGAR ────────────────────────────
// AI genererar en utmaning per spelare, anpassad efter rollen i strategin.
// Maskinverifierbar: metric ur fast meny (OpenDota-falt), op och value —
// verifieras automatiskt mot matchdatan nar matchen ar lankad.
// Vanliga skalara metrics (heltal). Alla verifierade att finnas i en parsad OpenDota-match.
const CHALLENGE_METRICS = {
  // Kamp
  kills: 'kills', hero_kills: 'kills pa hjaltar', deaths: 'deaths (op <=)', assists: 'assists',
  // Farm & ekonomi
  last_hits: 'last hits', denies: 'denies', gold_per_min: 'GPM', xp_per_min: 'XPM',
  net_worth: 'natvarde vid MATCHENS SLUT (ungefar GPM x matchminuter — inte ett tidigt varde)', gold_spent: 'spenderat guld',
  neutral_kills: 'djungelcreeps dodade', ancient_kills: 'ancient-creeps dodade', level: 'hjaltniva',
  // Skada & objectives
  hero_damage: 'hero damage totalt', tower_damage: 'tower damage totalt', hero_healing: 'healing totalt',
  tower_kills: 'torn (sista slaget)', roshan_kills: 'roshan-kills (sallsynt, bra niva-3)', courier_kills: 'couriers dodade',
  // Vision & info (support)
  obs_placed: 'observer wards placerade', sen_placed: 'sentry wards placerade',
  purchase_ward_observer: 'observer wards kopta', purchase_ward_sentry: 'sentry wards kopta',
  dewards: 'motstandarens wards forstorda (obs+sentry)', camps_stacked: 'lager stackade', creeps_stacked: 'creeps stackade',
  // Utility & tempo
  stuns: 'stun-sekunder totalt', purchase_tpscroll: 'TP-scrolls kopta', rune_pickups: 'runor plockade',
  actions_per_min: 'APM (actions/min)', pings: 'pings (op <= for lugn, >= for shotcaller)',
  teamfight_participation: 'andel av lagets fighter i PROCENT 0-100', lane_efficiency_pct: 'lane-effektivitet i procent',
  // Overlevnad & disciplin
  life_state_dead: 'sekunder dod totalt (op <=)', buyback_count: 'buybacks anvanda (op <=)'
};
// Decimal-metrics — jamfors utan heltalsavrundning (en decimal)
const CHALLENGE_FLOAT_METRICS = { kda: 'KDA-kvot som decimal, t.ex. 4.5' };
// Timeline-metrics — kraver faltet `at` (minut). Kumulativa arrayer per minut.
const CHALLENGE_TIMELINE_METRICS = { lh_t: 'last hits vid minut `at`', gold_t: 'natvarde vid minut `at`', xp_t: 'xp vid minut `at`', dn_t: 'denies vid minut `at`' };
// Item-timing — kraver faltet `item` (nyckel ur menyn). Levels ar MINUTER, op '<=' (tidigare = svarare).
// Alla nycklar verifierade mot OpenDotas item-konstanter.
const CHALLENGE_ITEMS = {
  blink: 'Blink Dagger', black_king_bar: 'BKB', manta: 'Manta Style', radiance: 'Radiance', desolator: 'Desolator', bfury: 'Battle Fury',
  power_treads: 'Power Treads', phase_boots: 'Phase Boots', arcane_boots: 'Arcane Boots', travel_boots: 'Boots of Travel',
  hand_of_midas: 'Hand of Midas', maelstrom: 'Maelstrom', mjollnir: 'Mjollnir', diffusal_blade: 'Diffusal Blade',
  echo_sabre: 'Echo Sabre', dragon_lance: 'Dragon Lance', ultimate_scepter: 'Aghanims Scepter', aghanims_shard: 'Aghanims Shard',
  octarine_core: 'Octarine Core', assault: 'Assault Cuirass', pipe: 'Pipe of Insight', crimson_guard: 'Crimson Guard',
  guardian_greaves: 'Guardian Greaves', force_staff: 'Force Staff', glimmer_cape: 'Glimmer Cape', aeon_disk: 'Aeon Disk',
  lotus_orb: 'Lotus Orb', blade_mail: 'Blade Mail', mekansm: 'Mekansm', vladmir: "Vladmir's Offering", spirit_vessel: 'Spirit Vessel',
  orchid: 'Orchid', bloodthorn: 'Bloodthorn', nullifier: 'Nullifier', sheepstick: 'Scythe of Vyse', refresher: 'Refresher Orb',
  shivas_guard: "Shiva's Guard", heart: 'Heart of Tarrasque', satanic: 'Satanic', abyssal_blade: 'Abyssal Blade',
  butterfly: 'Butterfly', greater_crit: 'Daedalus', silver_edge: 'Silver Edge', monkey_king_bar: 'Monkey King Bar',
  skadi: 'Eye of Skadi', bloodstone: 'Bloodstone', veil_of_discord: 'Veil of Discord', solar_crest: 'Solar Crest',
  holy_locket: 'Holy Locket', rod_of_atos: 'Rod of Atos', gungir: 'Gleipnir', meteor_hammer: 'Meteor Hammer',
  cyclone: "Eul's Scepter", hurricane_pike: 'Hurricane Pike', harpoon: 'Harpoon', disperser: 'Disperser', wind_waker: 'Wind Waker'
};

// Tre trosklar per utmaning (niva 1-3, ordnade latt->svar). Aldre matcher har
// bara ett enda `value` — fall tillbaka pa det sa gammal data fortfarande funkar.
function challengeLevels(ch) {
  if (Array.isArray(ch.levels) && ch.levels.length && ch.levels.every(n => typeof n === 'number')) return ch.levels;
  if (typeof ch.value === 'number') return [ch.value];
  return [];
}

// Variation: utmaningens "typnyckel" (samma metric/item/minut = samma utmaning i praktiken)
// och kategori. Anvands for att inte ge en spelare samma sak match efter match (Blink pa Axe...).
// ── BALANSERADE LAN-UTMANINGAR (analys 2026-12-12, lanstrat-tools/analyze*.js) ─────────
// Totalvarden foljer matchlangden (korrelation: natvarde 0.69, skada 0.50, deaths 0.50) —
// en lang forlust gav latt niva 3, en kort stomp gjorde den omojlig. Per minut ar
// korrelationen ~0.1. LAN-utmaningar anvander darfor bara takt-matt, och NIVAERNA satts av
// servern fran spelarens egna 40 senaste matcher, normerade mot OpenDotas percentiler for
// hjalten de ska spela. Backtest pa 3 spelare x 7 matt (walk-forward, 400+ matcher):
// niva 1/2/3 klarades i 45/19/5 % av matcherna (mal 45/20/5), ingen cell >7 %-enheter fran malet.
// Med samma OpenDota-nivaer for alla var spridningen stor (Elsa klarade niva 1 i 32 %,
// Jockwe niva 3 i 23 %).
const CHALLENGE_RATE_METRICS = {
  hero_damage_pm: { label: 'hjälteskada per minut', base: 'hero_damage', per: 1, bench: 'hero_damage_per_min' },
  // hero_healing_pm togs bort 2026-12-12: testgenerering gav Io [7,520,873] och Abaddon [1,2,305] —
  // healing-percentilerna ar ~0 for de flesta hjaltar, sa personlig rank blir meningslos.
  last_hits_p10: { label: 'last hits per 10 min', base: 'last_hits', per: 10, bench: 'last_hits_per_min' },
  denies_p10: { label: 'denies per 10 min', base: 'denies', per: 10, bench: 'denies_per_min' },
  kills_p10: { label: 'kills per 10 min', base: 'kills', per: 10, bench: 'kills_per_min' },
  assists_p10: { label: 'assists per 10 min', base: 'assists', per: 10, bench: 'assists_per_min' },
  deaths_p10: { label: 'deaths per 10 min', base: 'deaths', per: 10, bench: 'deaths_per_min', lowerBetter: true }
};
// GPM/XPM ar redan takt-matt och har benchmarks
const CHALLENGE_CALIBRATED = Object.assign({
  gold_per_min: { label: 'GPM', per: 1, bench: 'gold_per_min' },
  xp_per_min: { label: 'XPM', per: 1, bench: 'xp_per_min' }
}, CHALLENGE_RATE_METRICS);
const CHALLENGE_CAL_WINDOW = 40;                 // senaste matcherna (bast i backtest: 30-40)
const CHALLENGE_CAL_QUANTILES = [0.43, 0.17, 0.025]; // andel av matcherna som ska klara niva 1/2/3
const CHALLENGE_CAL_FALLBACK = [0.55, 0.82, 0.97];   // percentil mot hjaltens OpenDota-data nar historik saknas
const _playerHistCache = {}; // accountId -> { at, rows }
async function playerRecentMatches(accountId) {
  const c = _playerHistCache[accountId];
  if (c && Date.now() - c.at < 6 * 60 * 60 * 1000) return c.rows;
  const F = ['hero_id', 'duration', 'game_mode', 'kills', 'deaths', 'assists', 'gold_per_min', 'xp_per_min', 'last_hits', 'denies', 'hero_damage', 'hero_healing', 'leaver_status'];
  try {
    const r = await fetch('https://api.opendota.com/api/players/' + accountId + '/matches?limit=80&' + F.map(f => 'project=' + f).join('&'));
    const rows = r.ok ? await r.json() : [];
    _playerHistCache[accountId] = { at: Date.now(), rows: Array.isArray(rows) ? rows : [] };
  } catch (e) { return (c && c.rows) || []; }
  return _playerHistCache[accountId].rows;
}
async function heroBench(heroId) {
  if (!_heroBenchCache[heroId]) {
    try {
      const r = await fetch('https://api.opendota.com/api/benchmarks?hero_id=' + heroId);
      if (r.ok) _heroBenchCache[heroId] = (await r.json()).result;
    } catch (e) {}
  }
  return _heroBenchCache[heroId] || null;
}
// Percentilrank for ett varde mot hjaltens benchmark-kurva, och omvant (linjar interpolation)
function benchRank(curve, v) {
  if (!curve || !curve.length) return null;
  if (v <= curve[0].value) return curve[0].percentile * (curve[0].value > 0 ? v / curve[0].value : 0);
  for (let i = 1; i < curve.length; i++) if (v <= curve[i].value) {
    const a = curve[i - 1], b = curve[i];
    return a.percentile + (b.percentile - a.percentile) * (v - a.value) / Math.max(b.value - a.value, 1e-9);
  }
  return 0.995;
}
function benchValueAt(curve, p) {
  if (p <= curve[0].percentile) return curve[0].value * p / curve[0].percentile;
  for (let i = 1; i < curve.length; i++) if (p <= curve[i].percentile) {
    const a = curve[i - 1], b = curve[i];
    return a.value + (b.value - a.value) * (p - a.percentile) / (b.percentile - a.percentile);
  }
  return curve[curve.length - 1].value;
}
function quantileOf(arr, p) {
  const s = arr.slice().sort((a, b) => a - b); const i = (s.length - 1) * p, lo = Math.floor(i), hi = Math.ceil(i);
  return s[lo] + (s[hi] - s[lo]) * (i - lo);
}
function rateFromRow(def, row) {
  if (!def.base) return row[def.bench === 'gold_per_min' ? 'gold_per_min' : 'xp_per_min'] || 0;
  const min = (row.duration || 0) / 60;
  return min > 0 ? (row[def.base] || 0) / min * def.per : 0;
}
function roundRate(def, v) { return def.per === 10 ? Math.round(v * 10) / 10 : Math.round(v); }
// Nivaerna for en spelare pa en hjalte i ett takt-matt. null = gick inte (okand hjalte/benchmark).
async function calibrateChallengeLevels(player, heroName, metric) {
  const def = CHALLENGE_CALIBRATED[metric];
  if (!def) return null;
  const ids = await heroNameToIdMap();
  const heroId = ids[String(heroName || '').toLowerCase()];
  if (!heroId) return null;
  const bench = await heroBench(heroId);
  const curve = bench && bench[def.bench];
  if (!curve || !curve.length) return null;
  const ranks = await playerRanks(player, def);
  const personal = ranks.length >= 15;
  const pcts = personal
    ? CHALLENGE_CAL_QUANTILES.map(q => quantileOf(ranks, def.lowerBetter ? q : 1 - q))
    : CHALLENGE_CAL_FALLBACK.map(p => def.lowerBetter ? 1 - p : p);
  const scaled = curve.map(x => ({ percentile: x.percentile, value: x.value * def.per }));
  let lv = pcts.map(p => roundRate(def, benchValueAt(scaled, Math.min(0.99, Math.max(0.01, p)))));
  // Strikt monotona nivaer (stigande, eller fallande for lagre-ar-battre)
  const step = def.per === 10 ? 0.1 : 1;
  for (let i = 1; i < 3; i++) {
    if (def.lowerBetter ? lv[i] >= lv[i - 1] : lv[i] <= lv[i - 1]) lv[i] = Math.round((lv[i - 1] + (def.lowerBetter ? -step : step)) * 10) / 10;
  }
  if (!def.lowerBetter && lv[0] <= 0) return null; // t.ex. healing pa en hjalte som inte helar
  if (def.lowerBetter && lv[2] < 0) lv[2] = 0;
  return { levels: lv, personal, sample: ranks.length };
}
// Spelarens egen niva: rank (0-1) mot respektive hjaltes benchmark i de senaste matcherna
async function playerRanks(player, def) {
  const ranks = [];
  for (const acc of (player ? playerAccountIds(player) : [])) {
    // Turbo (game_mode 23) blaser upp guld/XP — bara vanliga matcher raknas
    const rows = (await playerRecentMatches(acc)).filter(r => r.leaver_status === 0 && r.duration > 600 && r.game_mode !== 23);
    for (const r of rows) {
      if (ranks.length >= CHALLENGE_CAL_WINDOW) break;
      const b = await heroBench(r.hero_id);
      const c = b && b[def.bench];
      const rk = c && c.length ? benchRank(c.map(x => ({ percentile: x.percentile, value: x.value * def.per })), rateFromRow(def, r)) : null;
      if (rk != null) ranks.push(rk);
    }
  }
  return ranks;
}
function composeCalibratedText(flavor, c) {
  const def = CHALLENGE_CALIBRATED[c.metric];
  const head = String(flavor || '').replace(/[\s.:!,-]+$/, '').trim();
  const num = String(c.levels[0]).replace('.', ','); // svensk decimal
  const goal = (def.lowerBetter ? 'högst ' : 'minst ') + num + ' ' + def.label;
  // Slagordet kan sjalvt innehalla kolon -> skilj malet med tankstreck da
  return head ? head + (head.includes(':') ? ' — ' : ': ') + goal : goal.charAt(0).toUpperCase() + goal.slice(1);
}

// Mått som finns i OpenDotas GRUNDDATA, dvs direkt efter matchslut (verifierat 2026-12-12 mot
// oparsad match 9138671160; parsningen tog 11 min). LAN-matcher (matchMode != 'season') far bara
// dessa — det ar ~5 min mellan matcherna och utfallet ska visas innan nasta borjar.
const CHALLENGE_BASIC_METRICS = new Set(['kills', 'deaths', 'assists', 'last_hits', 'denies', 'gold_per_min', 'xp_per_min',
  'net_worth', 'gold_spent', 'level', 'hero_damage', 'tower_damage', 'hero_healing', 'kda']);
function challengeBasicOnly(match) { return !match || match.matchMode !== 'season'; }
// LAN-menyn: bara takt-matt med servern-kalibrerade nivaer (se CHALLENGE_RATE_METRICS)
function basicMetricMenu() {
  const out = {};
  Object.keys(CHALLENGE_CALIBRATED).forEach(k => { out[k] = CHALLENGE_CALIBRATED[k].label + (CHALLENGE_CALIBRATED[k].lowerBetter ? ' (op <=)' : ''); });
  return out;
}
const CHALLENGE_LAN_METRICS = new Set(Object.keys(CHALLENGE_CALIBRATED));
// LAN: satt nivaerna fran spelarens historik och bygg texten "slagord: minst X matt".
// Faller tillbaka pa AI:ns nivaer (med samma textformat) om kalibreringen inte gar.
async function finalizeLanChallenge(c, heroName, players) {
  const def = CHALLENGE_CALIBRATED[c.metric];
  if (!def) return c;
  c.op = def.lowerBetter ? '<=' : '>=';
  const player = players.find(p => p.name === c.alias);
  const cal = await calibrateChallengeLevels(player, heroName, c.metric).catch(() => null);
  if (cal) { c.levels = cal.levels; c.calibrated = cal.personal ? 'personlig (' + cal.sample + ' matcher)' : 'hjaltens OpenDota-data'; }
  else if (!(c.levels[0] > 0) && !def.lowerBetter) return null; // varken kalibrering eller rimliga AI-nivaer
  if (c.flavor === undefined) c.flavor = String(c.text || '').replace(/\d[\d.,]*/g, '').replace(/\s+/g, ' ').trim();
  c.text = composeCalibratedText(c.flavor, c);
  return c;
}
function challengeKey(c) { return c.metric + (c.item ? ':' + c.item : ''); }
const CHALLENGE_CATEGORIES = {
  kamp: ['kills', 'hero_kills', 'assists', 'kda', 'teamfight_participation', 'kills_p10', 'assists_p10'],
  farm: ['last_hits', 'denies', 'gold_per_min', 'xp_per_min', 'net_worth', 'gold_spent', 'neutral_kills', 'ancient_kills', 'level', 'lane_efficiency_pct', 'last_hits_p10', 'denies_p10'],
  skada_objectives: ['hero_damage', 'tower_damage', 'tower_kills', 'roshan_kills', 'courier_kills', 'hero_damage_pm'],
  vision_stack: ['obs_placed', 'sen_placed', 'purchase_ward_observer', 'purchase_ward_sentry', 'dewards', 'camps_stacked', 'creeps_stacked'],
  utility: ['stuns', 'hero_healing', 'purchase_tpscroll', 'rune_pickups', 'actions_per_min', 'pings', ],
  overlevnad: ['deaths', 'life_state_dead', 'buyback_count', 'deaths_p10'],
  tidig_tempo: ['lh_t', 'gold_t', 'xp_t', 'dn_t'],
  item_timing: ['item_timing']
};
function challengeCategory(metric) {
  return Object.keys(CHALLENGE_CATEGORIES).find(k => CHALLENGE_CATEGORIES[k].includes(metric)) || 'ovrigt';
}
// Spelarens senaste utmaningar (nyast forst) ur ovriga matcher: {key, cat, text, hero, level}
function recentChallengesFor(matches, alias, excludeId, n) {
  const norm = s => String(s || '').toLowerCase();
  const out = [];
  matches.filter(m => m.id !== excludeId && Array.isArray(m.challenges) && m.createdAt)
    .sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt))
    .forEach(m => {
      if (out.length >= n) return;
      const ch = m.challenges.find(c => norm(c.alias) === norm(alias));
      if (!ch) return;
      const res = Array.isArray(m.challengeResults) ? m.challengeResults.find(r => norm(r.alias) === norm(alias)) : null;
      const hero = (m.currentDraft || m.draft || {})[ch.alias];
      out.push({ key: challengeKey(ch), cat: challengeCategory(ch.metric), text: ch.text, hero: hero || '?',
        level: res && typeof res.achieved_level === 'number' ? res.achieved_level + '/' + (res.max_level || 3) : null });
    });
  return out;
}

// Ett giltigt utmaningsobjekt av nagon av de fyra typerna? (delas av generering + omgenerering)
function validChallengeShape(c) {
  if (!c || typeof c.text !== 'string' || !c.text) return false;
  if (c.op !== '>=' && c.op !== '<=') return false;
  if (!Array.isArray(c.levels) || c.levels.length !== 3 || !c.levels.every(n => typeof n === 'number')) return false;
  if (c.metric === 'item_timing') return typeof c.item === 'string' && !!CHALLENGE_ITEMS[c.item] && c.op === '<=';
  if (CHALLENGE_TIMELINE_METRICS[c.metric]) return typeof c.at === 'number' && c.at >= 2 && c.at <= 45;
  return !!CHALLENGE_METRICS[c.metric] || !!CHALLENGE_FLOAT_METRICS[c.metric] || !!CHALLENGE_RATE_METRICS[c.metric];
}

// Utmaningstexten maste stamma med det som faktiskt mats (hant 2026-12-12: "minst 160 skada
// per minut" med metric hero_damage TOTALT och nivaer 14000/21000/32000). Regeln ges till AI:n
// (CHALLENGE_TEXT_RULE) och kontrolleras har: varje tal i texten maste vara niva 1-vardet
// (eller `at`), "per minut" bara for per-minut-metrics, "%" bara for procent-metrics.
const CHALLENGE_TEXT_RULE = ' "text" MASTE stamma med det som mats: samma enhet som metric (per minut ENDAST for gold_per_min/xp_per_min/actions_per_min, procent ENDAST for teamfight_participation/lane_efficiency_pct, annars totalt for hela matchen). Namner texten ett tal ska det vara exakt niva 1-vardet (levels[0]), for timeline far aven minuten "at" namnas.';
const CHALLENGE_PER_MIN = ['gold_per_min', 'xp_per_min', 'actions_per_min'];
const CHALLENGE_PCT = ['teamfight_participation', 'lane_efficiency_pct'];
function challengeTextConsistent(c) {
  const t = String(c.text).toLowerCase().replace(/(\d)[\s ](?=\d{3}\b)/g, '$1'); // "14 000" -> "14000"
  const allowed = [Number(c.levels[0])];
  if (typeof c.at === 'number') allowed.push(c.at);
  const nums = (t.match(/\d+(?:[.,]\d+)?k?/g) || []).map(s => {
    const n = parseFloat(s.replace(',', '.'));
    return s.endsWith('k') ? n * 1000 : n;
  });
  if (nums.some(n => !allowed.some(a => Math.abs(a - n) < 1e-9))) return false;
  if (/per min|\/ ?min|i minuten|varje minut/.test(t) && !CHALLENGE_PER_MIN.includes(c.metric)) return false;
  if (/%|procent/.test(t) && !CHALLENGE_PCT.includes(c.metric)) return false;
  return true;
}
// Svenska metric-etiketter laeses ur index.html (CHALLENGE_METRIC_LABELS) — samma ord som UI:t visar
let _chLabelCache = null;
function challengeLabels() {
  if (_chLabelCache) return _chLabelCache;
  const html = fs.readFileSync(path.join(__dirname, 'public', 'index.html'), 'utf8');
  const start = html.indexOf('var CHALLENGE_METRIC_LABELS = {');
  const block = html.slice(start, html.indexOf('};', start));
  const map = {};
  for (const m of block.matchAll(/(\w+):'([^']+)'/g)) map[m[1]] = m[2];
  _chLabelCache = map;
  return map;
}
// Reservtext nar AI-texten inte stammer: byggs direkt ur metric + niva 1, kan aldrig motsaga matningen
function challengeFallbackText(c) {
  const label = challengeLabels()[c.metric] || c.metric;
  const l0 = c.levels[0];
  if (c.metric === 'item_timing') return 'Köp ' + (CHALLENGE_ITEMS[c.item] || c.item) + ' före minut ' + l0;
  if (CHALLENGE_TIMELINE_METRICS[c.metric]) return 'Minst ' + l0 + ' ' + label + ' vid minut ' + c.at;
  return (c.op === '<=' ? 'Max ' : 'Minst ') + l0 + (CHALLENGE_PCT.includes(c.metric) ? '% ' : ' ') + label;
}

// Bygg det lagrade utmaningsobjektet (behall bara typrelevanta extrafalt). value = niva 1 (bakatkompat).
function buildChallengeRecord(c) {
  let text = c.text;
  if (c.flavor === undefined && !challengeTextConsistent(c)) { // kalibrerade LAN-utmaningar har servern-byggd text
    text = challengeFallbackText(c);
    console.log('[Utmaning] Text stammde inte med matningen for ' + c.alias + ': "' + c.text + '" -> "' + text + '"');
  }
  const rec = { alias: c.alias, text: text, metric: c.metric, op: c.op, levels: c.levels, value: c.levels[0] };
  if (c.metric === 'item_timing') rec.item = c.item;
  if (CHALLENGE_TIMELINE_METRICS[c.metric]) rec.at = c.at;
  if (c.flavor !== undefined) { rec.flavor = c.flavor; rec.calibrated = c.calibrated || null; }
  if (c.format) rec.format = c.format;
  if ([1, 2, 3, 4, 5].includes(Number(c.pos))) rec.pos = Number(c.pos);
  return rec;
}

// Det jamforbara faktiska vardet ur en OpenDota-spelarrad (per utmaningstyp)
function challengeActual(ch, odRow) {
  if (CHALLENGE_RATE_METRICS[ch.metric]) return rateFromRow(CHALLENGE_RATE_METRICS[ch.metric], odRow); // takt: per min / per 10 min
  if (ch.metric === 'item_timing') {
    const t = (odRow.first_purchase_time || {})[ch.item];
    return (typeof t === 'number') ? t / 60 : Infinity; // minuter till forsta kop; Infinity = kopte aldrig
  }
  if (CHALLENGE_TIMELINE_METRICS[ch.metric]) {
    const arr = odRow[ch.metric];
    if (!Array.isArray(arr) || !arr.length) return 0;
    const idx = Math.max(0, Math.min(ch.at || 0, arr.length - 1)); // klampa om matchen tog slut fore minut `at`
    return arr[idx] || 0;
  }
  if (ch.metric === 'dewards') return (odRow.observer_kills || 0) + (odRow.sentry_kills || 0);
  if (ch.metric === 'teamfight_participation') return (odRow.teamfight_participation || 0) * 100; // procent
  return odRow[ch.metric] || 0;
}

// Kompakt malbeskrivning at studiopromtens MATCH DATA
function challengeTargetLabel(ch) {
  const levels = challengeLevels(ch);
  if (!levels.length) return ch.op + ' ' + ch.value + ' ' + ch.metric;
  if (ch.metric === 'item_timing') return (CHALLENGE_ITEMS[ch.item] || ch.item) + ' innan ' + levels.map(v => v + 'm').join(' / ');
  const suffix = CHALLENGE_TIMELINE_METRICS[ch.metric] ? (' ' + ch.metric + '@min' + ch.at) : (' ' + ch.metric);
  return levels.map((v, i) => 'L' + (i + 1) + ' ' + ch.op + v).join(' / ') + suffix;
}

function evalChallenge(ch, odRow) {
  const raw = challengeActual(ch, odRow);
  const decimal = !!CHALLENGE_FLOAT_METRICS[ch.metric] || ch.metric === 'item_timing' || (CHALLENGE_RATE_METRICS[ch.metric] && CHALLENGE_RATE_METRICS[ch.metric].per === 10);
  const actual = decimal ? (isFinite(raw) ? Math.round(raw * 10) / 10 : raw) : Math.round(raw);
  const levels = challengeLevels(ch);
  // Hogsta niva vars troskel klaras (nivaerna ar monotona latt->svar)
  let level = 0;
  for (let i = 0; i < levels.length; i++) {
    const ok = ch.op === '<=' ? actual <= levels[i] : actual >= levels[i];
    if (ok) level = i + 1;
  }
  return { actual, passed: level >= 1, level, maxLevel: levels.length };
}

// Utvardera alla utmaningar mot en OpenDota-match och skriv snapshotten pa matchen.
// Steam-ID-matchning (samma robusta metod som klientens statistik) — immun mot hjaltbyten.
// Persisteras sa Sasong-vyns utmaningsstatistik kan aggregera utan att rakna om per vy.
function applyChallengeResults(match, odMatch, players) {
  if (!Array.isArray(match.challenges) || !match.challenges.length) return;
  const odByAccount = {};
  (odMatch.players || []).forEach(p => { if (p.account_id != null) odByAccount[p.account_id] = p; });
  const rowByAlias = {};
  players.forEach(p => { const row = playerAccountIds(p).map(id => odByAccount[id]).find(Boolean); if (row) rowByAlias[p.name] = row; });
  match.challengeResults = match.challenges.map(ch => {
    const row = rowByAlias[ch.alias];
    if (!row) return { alias: ch.alias, metric: ch.metric, matched: false };
    const r = evalChallenge(ch, row);
    return { alias: ch.alias, metric: ch.metric, matched: true, actual: (isFinite(r.actual) ? r.actual : null), level: r.level, maxLevel: r.maxLevel, passed: r.passed };
  });
  match.challengeResultsParsed = !!odMatch.version; // oparsad match -> parsade-only-metrics gar inte att mata an
  match.challengeResultsAt = new Date().toISOString();
}

// ── UTMANINGSFORMAT (LAN) ────────────────────────────────────────────────────────────
// Koden valjer formatet, AI:n skriver bara slagord (samma princip som arketyperna):
// - REVANSCH: missade du forra utmaningen (niva 0) kan du fa samma matt igen som revansch,
//   med nivaer omraknade for nya hjalten. Hogst CHALLENGE_REVENGE_MAX per match, och aldrig
//   revansch pa en revansch (annars kan samma matt fastna).
// - DUELL: en per match, tva av vara spelare i samma matt. Rattvist oavsett hjalte och
//   skicklighet: vinnare = den som slar sitt EGET snitt mest (percentil mot hjaltens
//   OpenDota-kurva minus spelarens median-percentil i matchhistoriken). Paret roterar.
const CHALLENGE_REVENGE_MAX = 2;
const CHALLENGE_REVENGE_CHANCE = 0.6;
// Duellmatt per rollkombination. Bara matt som GSI skickar live (ingen skada) sa progressionen
// kan visas under matchen. Core mot support far bara matt som betyder samma sak for bada.
const DUEL_METRICS = {
  core: ['gold_per_min', 'last_hits_p10', 'kills_p10', 'xp_per_min', 'deaths_p10'],
  support: ['assists_p10', 'deaths_p10', 'xp_per_min'],
  mixed: ['deaths_p10', 'xp_per_min']
};
const DUEL_CHECKPOINTS_MIN = [12, 22, 32]; // lagesrapport i overlayn
let _heroRoleCache = null;
async function heroIsSupport(heroName) {
  if (!_heroRoleCache) {
    _heroRoleCache = {};
    try { (await (await fetch('https://api.opendota.com/api/heroes')).json()).forEach(h => { _heroRoleCache[h.localized_name.toLowerCase()] = h.roles || []; }); } catch (e) {}
  }
  const r = _heroRoleCache[String(heroName || '').toLowerCase()] || [];
  return r.includes('Support') && !r.includes('Carry');
}
// core/support ur AI:ns position (pos 4-5 = support), annars ur hjaltens OpenDota-roller
async function duelGroup(ch, heroName) {
  if (ch && ch.pos) return ch.pos >= 4 ? 'support' : 'core';
  return (await heroIsSupport(heroName)) ? 'support' : 'core';
}
function shuffled(arr) { const a = arr.slice(); for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; } return a; }
// Spelarens senaste utmaning fore denna match, med utfall: { ch, res } eller null
function lastChallengeOutcome(matches, alias, excludeId) {
  const prev = matches
    .filter(m => m.id !== excludeId && Array.isArray(m.challenges) && m.challenges.some(c => c.alias === alias))
    .sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt))[0];
  if (!prev) return null;
  const res = (prev.challengeResults || []).find(r => r.alias === alias);
  return { ch: prev.challenges.find(c => c.alias === alias), res };
}
function revengeCandidates(matches, aliases, excludeId) {
  return shuffled(aliases.filter(a => {
    const o = lastChallengeOutcome(matches, a, excludeId);
    return o && o.res && o.res.matched && o.res.level === 0 && o.ch && CHALLENGE_CALIBRATED[o.ch.metric]
      && o.ch.format !== 'revansch' && Math.random() < CHALLENGE_REVENGE_CHANCE;
  })).slice(0, CHALLENGE_REVENGE_MAX);
}
async function buildRevengeChallenge(matches, alias, heroName, players, excludeId) {
  const o = lastChallengeOutcome(matches, alias, excludeId);
  const flavor = 'Revansch' + (o.ch.flavor ? ' — ' + o.ch.flavor : '');
  const c = await finalizeLanChallenge({ alias, text: '', flavor, metric: o.ch.metric, levels: [0, 0, 0] }, heroName, players);
  if (c) c.format = 'revansch';
  return c;
}
// ── DUELLER FOR ALLA (2026-12-13) ─────────────────────────────────────────────────────
// Alla spelare i matchen paras ihop. Blir nagon over (udda antal) far hen en SKUGGDUELL:
// mot sin egen normala niva (vinner om hen slar den). Bada mats mot egen median-percentil
// pa hjaltens kurva, sa en vanlig duell ar ~50/50 och en skuggduell ocksa ~50 % -> alla
// har samma chans till duellpoang (poangen raknas utanfor appen, se Nu-sidans poangunderlag).
// Lagras som match.duels = [{a, b|null, shadow, metric, kind, base, target, text}] och
// match.duelResults (samma ordning). Aldre matcher har match.duel/duelResult (en duell).
function matchDuels(m) { return Array.isArray(m && m.duels) ? m.duels : (m && m.duel ? [m.duel] : []); }
function matchDuelResults(m) { return Array.isArray(m && m.duelResults) ? m.duelResults : (m && m.duelResult ? [m.duelResult] : []); }
const fmtDuel = v => String(v).replace('.', ',');
// Eget mal = spelarens median-percentil, oversatt till hjalten hen spelar (konkret siffra)
async function duelSide(al, def, draft, players, ids) {
  const ranks = await playerRanks(players.find(p => p.name === al), def).catch(() => []);
  const base = ranks.length >= 15 ? Math.round(quantileOf(ranks, 0.5) * 1000) / 1000 : 0.5;
  const bench = await heroBench(ids[String(draft[al] || '').toLowerCase()]);
  const curve = bench && bench[def.bench];
  const target = curve ? roundRate(def, benchValueAt(curve.map(x => ({ percentile: x.percentile, value: x.value * def.per })), base)) : null;
  return { base, target };
}
// Alla satt att para ihop en jamn lista (n <= 8 -> max 105 satt)
function allPairings(list) {
  if (!list.length) return [[]];
  const [first, ...rest] = list, out = [];
  rest.forEach((p, i) => {
    const remaining = rest.slice(0, i).concat(rest.slice(i + 1));
    allPairings(remaining).forEach(sub => out.push([[first, p]].concat(sub)));
  });
  return out;
}
// Duelltexten (samma for nya dueller och nar en spelare byter hjalte i draften)
function duelText(d, draft) {
  const def = CHALLENGE_CALIBRATED[d.metric];
  if (d.shadow) {
    const a = d.a, tg = d.target && d.target[a];
    const norm = tg != null ? fmtDuel(tg) + ' ' + def.label + (draft[a] ? ' på ' + draft[a] : '') : 'din normala nivå';
    return 'Skuggduell i ' + def.label + ': ' + a + ' mot sin egen skugga. '
      + (def.lowerBetter ? 'Håll dig under din normala nivå för att vinna' : 'Slå din normala nivå för att vinna')
      + ' (normalt ' + norm + ').';
  }
  const norms = [d.a, d.b].filter(al => d.target && d.target[al] != null).map(al => al + ' ' + fmtDuel(d.target[al]) + (draft[al] ? ' på ' + draft[al] : ''));
  return 'Duell i ' + def.label + ': ' + d.a + ' mot ' + d.b + '. '
    + (def.lowerBetter ? 'Vem hamnar längst under sin egen normala nivå?' : 'Vem överträffar sin egen normala nivå mest?')
    + (norms.length === 2 ? ' Normalt gör ' + norms.join(' och ') + '.' : '');
}
// Spelaren bytte hjalte i draften: rakna om spelarens normala niva i sina dueller for den nya hjalten
// (egen percentil `base` ar oberoende av hjalten, bara `target` och texten andras)
async function updateDuelsForHero(matchId, alias) {
  try {
    const matches = await readMatches();
    const match = matches.find(m => m.id === matchId);
    if (!match || !Array.isArray(match.duels) || !match.duels.some(d => d.a === alias || d.b === alias)) return;
    const draft = match.currentDraft || match.draft || {};
    const players = await readPlayers();
    const ids = await heroNameToIdMap();
    for (const d of match.duels) {
      if (d.a !== alias && d.b !== alias) continue;
      const s = await duelSide(alias, CHALLENGE_CALIBRATED[d.metric], draft, players, ids);
      d.base = Object.assign({}, d.base, { [alias]: s.base });
      d.target = Object.assign({}, d.target, { [alias]: s.target });
      d.text = duelText(d, draft);
      console.log('[Duell] uppdaterad for', alias, '(' + draft[alias] + '):', d.text);
    }
    await writeMatches(matches);
  } catch (e) { console.error('[Duell] kunde inte uppdatera for', alias, e.message); }
}
async function buildDuels(matches, match, aliases, players, challenges) {
  if (!aliases.length) return [];
  const draft = match.currentDraft || match.draft || {};
  const group = {};
  for (const a of aliases) group[a] = await duelGroup(challenges.find(c => c.alias === a), draft[a]);
  const past = matches.filter(m => m.id !== match.id && matchDuels(m).length).sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
  // Hur manga matcher sedan paret mottes / spelaren hade skuggduell (aldrig = 1e9)
  const pairAge = (a, b) => { const k = [a, b].sort().join('|'); const i = past.findIndex(m => matchDuels(m).some(d => d.b && [d.a, d.b].sort().join('|') === k)); return i === -1 ? 1e9 : i; };
  const shadowAge = a => { const i = past.findIndex(m => matchDuels(m).some(d => d.shadow && d.a === a)); return i === -1 ? 1e9 : i; };
  // Skugga: den som hade skuggduell for langst sedan (slumpvis vid lika)
  let pool = shuffled(aliases), shadowAlias = null;
  if (pool.length % 2 === 1) {
    const best = Math.max(...pool.map(shadowAge));
    shadowAlias = pool.find(a => shadowAge(a) === best);
    pool = pool.filter(a => a !== shadowAlias);
  }
  // Parning: maximera det "farskaste" paret (minsta pairAge), sedan summan, sedan samma roll
  let pairs = [];
  if (pool.length) {
    const score = pr => [Math.min(...pr.map(p => pairAge(p[0], p[1]))), pr.reduce((s, p) => s + Math.min(pairAge(p[0], p[1]), 1000), 0), pr.filter(p => group[p[0]] === group[p[1]]).length];
    const better = (x, y) => { for (let i = 0; i < x.length; i++) { if (x[i] !== y[i]) return x[i] > y[i]; } return false; };
    let bestP = null, bestS = null;
    shuffled(allPairings(pool)).forEach(pr => { const s = score(pr); if (!bestP || better(s, bestS)) { bestP = pr; bestS = s; } });
    pairs = bestP.map(p => shuffled(p));
  }
  // Matt: inte nagon av spelarnas egna utmaningsmatt, inte deras senaste duellmatt, och helst olika mellan duellerna
  const lastDuelMetric = a => { const m = past.find(m => matchDuels(m).some(d => d.a === a || d.b === a)); const d = m && matchDuels(m).find(d => d.a === a || d.b === a); return d ? d.metric : null; };
  const used = [];
  const pickMetric = (who, kind) => {
    const opts = DUEL_METRICS[kind];
    const own = challenges.filter(c => who.includes(c.alias)).map(c => c.metric);
    const last = who.map(lastDuelMetric);
    // Olika matt inom matchen gar fore att undvika forra duellens matt (tva deaths-dueller samma match = enformigt)
    const tiers = [opts.filter(m => !own.includes(m) && !last.includes(m) && !used.includes(m)), opts.filter(m => !own.includes(m) && !used.includes(m)), opts.filter(m => !used.includes(m)), opts.filter(m => !own.includes(m) && !last.includes(m)), opts];
    const metric = shuffled(tiers.find(t => t.length))[0];
    used.push(metric);
    return metric;
  };
  const ids = await heroNameToIdMap();
  const duels = [];
  for (const [a, b] of pairs) {
    const kind = group[a] === group[b] ? group[a] : 'mixed';
    const metric = pickMetric([a, b], kind);
    const def = CHALLENGE_CALIBRATED[metric];
    const sa = await duelSide(a, def, draft, players, ids), sb = await duelSide(b, def, draft, players, ids);
    const base = { [a]: sa.base, [b]: sb.base }, target = { [a]: sa.target, [b]: sb.target };
    const d = { a, b, shadow: false, metric, kind, base, target };
    d.text = duelText(d, draft);
    duels.push(d);
  }
  if (shadowAlias) {
    const a = shadowAlias, kind = group[a];
    const metric = pickMetric([a], kind);
    const def = CHALLENGE_CALIBRATED[metric];
    const sa = await duelSide(a, def, draft, players, ids);
    const d = { a, b: null, shadow: true, metric, kind, base: { [a]: sa.base }, target: { [a]: sa.target } };
    d.text = duelText(d, draft);
    duels.push(d);
  }
  return duels;
}
// Andel av slutmatchens takt som en spelare brukar ha vid minut t (median, 44 analyserade
// matcher for DHS-spelarna x 10 spelare, matt 2026-12-13 med lanstrat-tools/growth-curve.js).
// XPM/GPM/LH stiger under matchen, sa en tidig lagesrapport mot en slutmatchsniva blir orattvis.
// assists_p10 saknar tidslinje i OpenDota — kills-kurvan anvands som narmevarde.
const DUEL_GROWTH = {
  xp_per_min: [[8, 0.43], [10, 0.45], [12, 0.48], [14, 0.51], [16, 0.56], [18, 0.6], [20, 0.63], [22, 0.68], [24, 0.72], [26, 0.76], [28, 0.77], [30, 0.83], [32, 0.83], [34, 0.85], [36, 0.87], [40, 0.89]],
  gold_per_min: [[8, 0.56], [10, 0.58], [12, 0.63], [14, 0.66], [16, 0.69], [18, 0.72], [20, 0.75], [22, 0.79], [24, 0.82], [26, 0.84], [28, 0.86], [30, 0.88], [32, 0.88], [34, 0.9], [36, 0.91], [40, 0.93]],
  last_hits_p10: [[8, 0.56], [10, 0.59], [12, 0.64], [14, 0.69], [16, 0.73], [18, 0.79], [20, 0.85], [22, 0.89], [24, 0.92], [26, 0.94], [28, 0.95], [30, 0.96], [32, 0.97], [34, 0.97], [36, 0.97], [40, 0.98]],
  kills_p10: [[8, 0.53], [10, 0.66], [12, 0.76], [14, 0.83], [16, 0.84], [18, 0.9], [20, 0.96], [22, 1], [24, 0.98], [26, 0.98], [28, 0.98], [30, 0.99], [32, 0.98], [34, 1.01], [36, 1.04], [40, 1.02]],
  deaths_p10: [[8, 0.52], [10, 0.62], [12, 0.72], [14, 0.8], [16, 0.82], [18, 0.85], [20, 0.9], [22, 0.89], [24, 0.92], [26, 0.92], [28, 0.94], [30, 0.94], [32, 0.93], [34, 0.95], [36, 0.97], [40, 0.97]]
};
function duelGrowthAt(metric, min) {
  const c = DUEL_GROWTH[metric === 'assists_p10' ? 'kills_p10' : metric];
  if (!c || !c.length) return 1;
  if (min <= c[0][0]) return c[0][1];
  for (let i = 1; i < c.length; i++) if (min <= c[i][0]) {
    const [t0, r0] = c[i - 1], [t1, r1] = c[i];
    return r0 + (r1 - r0) * (min - t0) / (t1 - t0);
  }
  return c[c.length - 1][1];
}
// En sida i duellen ur rad-varden (OpenDota-rad eller GSI-varden i samma format).
// growth < 1 = pagaende match: takten raknas upp till vantad slutmatchstakt innan jamforelsen.
async function duelSideScore(d, alias, heroId, row, growth) {
  const def = CHALLENGE_CALIBRATED[d.metric];
  const bench = await heroBench(heroId);
  const curve = bench && bench[def.bench];
  if (!curve) return null;
  const v = rateFromRow(def, row);
  const g = growth > 0 ? growth : 1;
  const rk = benchRank(curve.map(x => ({ percentile: x.percentile, value: x.value * def.per })), v / g);
  return { actual: roundRate(def, v), score: Math.round((def.lowerBetter ? d.base[alias] - rk : rk - d.base[alias]) * 100), growth: g };
}
// Lage i en duell fran en spelares GSI-varden
async function duelScoreLive(d, alias, s) {
  if (!s || !(s.clock > 120)) return null;
  const row = { duration: s.clock, kills: s.kills, deaths: s.deaths, assists: s.assists, last_hits: s.last_hits, denies: s.denies, gold_per_min: s.gpm, xp_per_min: s.xpm };
  return duelSideScore(d, alias, s.heroId, row, duelGrowthAt(d.metric, s.clock / 60));
}
// Vinnare: vanlig duell = storst score (|diff| < 1 = oavgjort). Skugga: score > 0 = slog sin normala niva.
function duelWinner(d, side) {
  if (d.shadow) return side[d.a].score > 0 ? d.a : null;
  const diff = side[d.a].score - side[d.b].score;
  return Math.abs(diff) < 1 ? null : (diff > 0 ? d.a : d.b);
}
// Utvardera alla dueller mot OpenDota-matchen. score = percentil i matchen (mot hjaltens kurva) minus egen median.
async function applyDuelResult(match, odMatch, players) {
  const duels = matchDuels(match);
  if (!duels.length) return;
  const odByAccount = {};
  (odMatch.players || []).forEach(p => { if (p.account_id != null) odByAccount[p.account_id] = p; });
  const results = [];
  for (const d of duels) {
    const side = {};
    let ok = true;
    for (const al of [d.a, d.b].filter(Boolean)) {
      const pl = players.find(p => p.name === al);
      const row = pl && playerAccountIds(pl).map(id => odByAccount[id]).find(Boolean);
      const sc = row ? await duelSideScore(d, al, row.hero_id, row) : null;
      if (!sc) { ok = false; break; }
      side[al] = sc;
    }
    results.push(ok ? Object.assign({ matched: true, shadow: !!d.shadow, winner: duelWinner(d, side) }, side) : { matched: false, shadow: !!d.shadow });
  }
  if (Array.isArray(match.duels)) match.duelResults = results;
  else match.duelResult = results[0];
}
function pushDuelOutcome(match, players, notified) {
  const duels = matchDuels(match), results = matchDuelResults(match);
  duels.forEach((d, i) => {
    const r = results[i], key = 'duel' + i;
    if (!r || !r.matched || notified.has(key)) return;
    notified.add(key);
    const def = CHALLENGE_CALIBRATED[d.metric];
    const line = al => al + ': ' + fmtDuel(r[al].actual) + ' ' + def.label + (d.target && d.target[al] != null ? ' (normalt ' + fmtDuel(d.target[al]) + ')' : '');
    const head = d.shadow ? (r.winner ? d.a + ' slog sin skugga!' : 'Skuggan vann den här gången.') : (r.winner ? r.winner + ' vinner duellen!' : 'Oavgjort!');
    const body = head + '\n' + [d.a, d.b].filter(Boolean).map(line).join('\n');
    [d.a, d.b].filter(Boolean).forEach(al => {
      if (!tipsEnabled(players.find(pl => pl.name === al), 'challengeTipsEnabled')) return;
      pushOverlay(al, 'challenge-result', d.shadow ? 'Skuggduell' : 'Duell', body, 20000);
    });
  });
}

// Be OpenDota parsa matchen (fire-and-forget) sa parsade-only-falt (wards, stuns, timeline, item-kop) blir tillgangliga.
function requestOpenDotaParse(openDotaMatchId) {
  fetch('https://api.opendota.com/api/request/' + openDotaMatchId, { method: 'POST' })
    .then(() => console.log('[OD] Parse-begaran skickad for match ' + openDotaMatchId))
    .catch(e => console.error('[OD] Parse-begaran misslyckades for ' + openDotaMatchId + ':', e.message));
}

// AI-anropet kan falla pa ett enstaka fel — da stod hela laget utan utmaningar (2027-01-02). Upp till 3 forsok.
async function generateChallengesWithRetry(matchId) {
  for (let i = 1; i <= 3; i++) {
    try { return await generateChallengesForMatch(matchId); }
    catch (e) { console.error('[Utmaning] Forsok ' + i + ' av 3 misslyckades for ' + matchId + ': ' + e.message); }
    if (i < 3) await new Promise(r => setTimeout(r, 8000));
  }
}
// Vid start: fyll i farska strater som saknar utmaningar (misslyckat anrop eller omstart mitt i genereringen)
setTimeout(async () => {
  try {
    const todo = (await readMatches()).filter(m => m.mode !== 'auto' && Date.now() - new Date(m.createdAt).getTime() < 60 * 60 * 1000
      && !(m.challenges && m.challenges.length) && !m.openDotaMatchId && !m.pendingOpenDotaId && Object.keys(m.draft || {}).length);
    for (const m of todo) { console.log('[Utmaning] Fyller i saknade utmaningar for ' + m.id); await generateChallengesWithRetry(m.id); }
  } catch (e) { console.error('[Utmaning] Ifyllnad vid start:', e.message); }
}, 5000);

async function generateChallengesForMatch(matchId) {
  const matches = await readMatches();
  const match = matches.find(m => m.id === matchId);
  if (!match || (match.challenges && match.challenges.length)) return;
  const draft = match.currentDraft || match.draft || {};
  const aliases = Object.keys(draft);
  if (!aliases.length) return;

  // Variation: varje spelares senaste utmaningar + kategorier hen inte haft pa lange
  const history = {};
  aliases.forEach(a => { history[a] = recentChallengesFor(matches, a, matchId, 5); });
  const forbidden = {};
  aliases.forEach(a => { forbidden[a] = history[a].slice(0, 3).map(h => h.key); });
  const basicOnly = challengeBasicOnly(match);
  const catOk = c => !basicOnly || CHALLENGE_CATEGORIES[c].some(m => CHALLENGE_LAN_METRICS.has(m));
  const historyTxt = aliases.map(a => {
    const h = history[a];
    const usedCats = h.slice(0, 4).map(x => x.cat);
    const fresh = Object.keys(CHALLENGE_CATEGORIES).filter(c => !usedCats.includes(c) && catOk(c));
    return a + ' (spelar ' + draft[a] + '): ' + (h.length
      ? 'senaste: ' + h.map(x => '[' + x.key + ' pa ' + x.hero + (x.level ? ', klarade niva ' + x.level : '') + '] "' + x.text + '"').join('; ')
        + ' | FORBJUDET nu: ' + forbidden[a].join(', ') + ' | frascha kategorier: ' + fresh.join(', ')
      : 'inga tidigare utmaningar');
  }).join('\n');

  const benchTxt = await challengeBenchmarkBlock(aliases.map(a => [a, draft[a]]));
  const prompt = 'Du ar utmaningsgeneratorn for en Dota 2-LAN-kvall. Laget har fatt en hemlig strategi och varje spelare en roll. '
    + 'Skapa EN personlig utmaning per spelare, anpassad efter spelarens hjalte och roll i strategin. '
    + 'Utmaningen ska vara matbar via OpenDota-statistik och REALISTISK for rollen: en support ska fa ward/assist/stun-utmaningar, '
    + 'en carry farm/damage-utmaningar, en offlane tanka/disrupta.'
    + '\n\nVarje utmaning har TRE nivaer — en brant, ICKE-LINJAR svarighetstrappa (hoppen mellan nivaerna ska OKA, inte vara jamnt fordelade):'
    + '\n- Niva 1: redan ganska svar (klart over genomsnittet for rollen, aldrig gratis).'
    + '\n- Niva 2: svar.'
    + '\n- Niva 3: nastan omojlig — en exceptionell insats som bara hander valdigt sallan.'
    + '\n\nKALIBRERING (viktigt): trosklarna maste vara realistiska for DENNA SPECIFIKA matchplan, inte en generisk 40-45-minutersmatch. Om STRATEGI nedan har ett vinstvillkor som sager matchen ska vara avgjord tidigt (t.ex. fore minut 25-30), sank alla kumulativa mal (last hits, assists, kills, wards, skada) i motsvarande grad — anta ALDRIG en lang match om planen sager annat. Matcha ocksa farm-/CS-/skademal mot hjaltens FAKTISKA roll i strategin: en utility- eller nuke-hjalte (t.ex. en gank-/roam-mid) ska inte fa samma CS-krav som en ren farm-carry.'
    + '\n\nAVSLOJA ALDRIG lagets hemliga strategi, arketyp eller spelstil i utmaningstexten — texten visas for spelaren FORE matchen. Handla bara om spelarens egen prestation (t.ex. "Farma hart och sakert" ar okej, "Kor deathball-planen" ar INTE okej).'
    + (basicOnly
      ? '\n\nLAN-REGEL: BARA metrics ur menyn nedan (takt per minut / per 10 min — rattvist oavsett matchlangd). NIVAERNA RAKNAR SERVERN UT fran spelarens egen historik: satt "levels" till [0,0,0]. "text" = BARA ett kort, kul slagord UTAN siffror och utan kolon (max 6 ord) — servern lagger till malet. VARIERA mellan spelarna:'
      : '\n\nDu kan valja EN av FYRA utmaningstyper per spelare — VARIERA typerna mellan spelarna, gor det inte enformigt:')
    + '\n1) VANLIG metric — {"metric":"nyckel","op":">="/"<=","levels":[n1,n2,n3]}. Menyer: ' + JSON.stringify(basicOnly ? basicMetricMenu() : CHALLENGE_METRICS)
    + (basicOnly ? '' : '\n2) DECIMAL-metric (samma form, decimaltal tillatna): ' + JSON.stringify(CHALLENGE_FLOAT_METRICS))
    + (basicOnly ? '' : '\n3) TIMELINE vid en viss minut — lagg till "at" (minut): {"metric":"<timeline-nyckel>","at":<minut>,"op":">=","levels":[n1,n2,n3]}. Valj den minut som passar hjaltens och rollens tempo (allt fran tidig lane till mid game), inte en standardminut. Menyer: ' + JSON.stringify(CHALLENGE_TIMELINE_METRICS)
    + '\n4) ITEM-TIMING — kop ett hjaltviktigt item fore en viss minut: {"metric":"item_timing","item":"nyckel","op":"<=","levels":[m1,m2,m3]} (levels ar MINUTER, MASTE falla eftersom tidigare=svarare). Valj ett item som verkligen ar ett powerspike for just den hjalten. Item-meny: ' + JSON.stringify(CHALLENGE_ITEMS))
    + '\n\nop-regler: ">=" (minst) for det mesta, "<=" for deaths/buybacks/life_state_dead/pings-lugn OCH alltid for item_timing.'
    + '\n"levels" ordnas alltid niva 1 -> niva 3. For op ">=" ska vardena STIGA (niva 3 hogst); for op "<=" ska de SJUNKA (niva 3 lagst).'
    + '\n\nVARIATION (viktigt — samma utmaning varje match ar trakigt): spelarna spelar ofta samma hjalte. Ge ALDRIG en spelare en metric/item som star under FORBJUDET nu. '
    + 'Valj helst ur spelarens frascha kategorier. Det finns manga satt att utmana samma hjalte — hela menyn ar tillganglig, inte bara hjaltens mest uppenbara item eller stat. '
    + 'Gor varje utmaning till ett litet personligt uppdrag som kanns kul att jaga: konkret, lite kaxig, garna med hjaltens kansla eller en nick till spelarens forra utmaning (siffror bara enligt regeln nedan).'
    + '\nHISTORIK PER SPELARE:\n' + historyTxt + benchTxt
    + '\n\nDRAFT (spelare -> hjalte): ' + JSON.stringify(draft)
    + '\nSTRATEGI (roller och plan): ' + (match.currentStrategy || match.strategy || '').slice(0, 1500)
    + '\n\nSvara ENDAST med JSON, ingen markdown. "text" = kort slagkraftig utmaningstext pa svenska, max 12 ord.' + CHALLENGE_TEXT_RULE
    + '\n"pos" = spelarens position 1-5 enligt STRATEGIN (1 carry, 2 mid, 3 offlane, 4 roamer/soft support, 5 hard support).'
    + '\n{"challenges":[{"alias":"exakt spelarnamn ur draften","pos":1,"text":"...","metric":"...","op":">=","levels":[n1,n2,n3]}]}';

  const text = (await callClaude(prompt, 1500)).replace(/```json|```/g, '').trim();
  const jsonStart = text.indexOf('{');
  const jsonEnd = text.lastIndexOf('}');
  if (jsonStart === -1 || jsonEnd === -1) throw new Error('Ogiltigt utmaningssvar fran AI');
  const parsed = JSON.parse(text.slice(jsonStart, jsonEnd + 1));

  // LAN: nivaerna satts av servern — AI:n hoppar ibland over levels/op, fyll i sa utmaningen inte kastas
  if (basicOnly) (parsed.challenges || []).forEach(c => {
    if (!c || !CHALLENGE_CALIBRATED[c.metric]) return;
    if (!Array.isArray(c.levels) || c.levels.length !== 3) c.levels = [0, 0, 0];
    c.op = CHALLENGE_CALIBRATED[c.metric].lowerBetter ? '<=' : '>=';
  });
  let valid = (parsed.challenges || []).filter(c => c && aliases.includes(c.alias) && validChallengeShape(c));
  const droppedAliases = aliases.filter(a => !(parsed.challenges || []).some(c => c && c.alias === a));
  const invalidCh = (parsed.challenges || []).filter(c => !(c && aliases.includes(c.alias) && validChallengeShape(c)));
  if (droppedAliases.length || invalidCh.length) console.log('[Utmaning] Saknas i AI-svaret: ' + droppedAliases.join(', ') + ' | ogiltiga: ' + JSON.stringify(invalidCh).slice(0, 400));
  if (!valid.length) throw new Error('Inga giltiga utmaningar i AI-svaret');

  // Upprepning trots forbudet -> ETT kort omforsok for just de spelarna; misslyckas det behalls originalet
  const breaksRule = c => forbidden[c.alias].includes(challengeKey(c)) || (basicOnly && !CHALLENGE_LAN_METRICS.has(c.metric));
  const repeats = valid.filter(breaksRule);
  if (repeats.length) {
    console.log('[Utmaning] Upprepning/utanfor LAN-menyn, gor om: ' + repeats.map(c => c.alias + ' ' + challengeKey(c)).join(', '));
    try {
      const fixPrompt = prompt + '\n\nDitt forra svar gav dessa spelare en FORBJUDEN utmaning (upprepning' + (basicOnly ? ' eller ett matt utanfor LAN-menyn' : '') + '): '
        + repeats.map(c => c.alias + ' (' + challengeKey(c) + ', forbjudet: ' + forbidden[c.alias].join(', ') + ')').join('; ')
        + '. Svara med samma JSON-format men BARA for dessa spelare, med en annan metric/item.';
      const t2 = (await callClaude(fixPrompt, 800)).replace(/```json|```/g, '').trim();
      const p2 = JSON.parse(t2.slice(t2.indexOf('{'), t2.lastIndexOf('}') + 1));
      (p2.challenges || []).forEach(c => {
        if (!c || !validChallengeShape(c) || !repeats.some(r => r.alias === c.alias) || breaksRule(c)) return;
        valid = valid.map(v => v.alias === c.alias ? c : v);
      });
    } catch (e) { console.log('[Utmaning] Omforsok misslyckades: ' + e.message); }
  }

  // LAN: servern satter nivaerna fran spelarens egen historik och bygger texten
  let duels = [];
  if (basicOnly) {
    const players = await readPlayers();
    valid = (await Promise.all(valid.map(async c => {
      const fin = await finalizeLanChallenge(Object.assign({}, c), draft[c.alias], players).catch(() => null);
      if (fin) return fin;
      // Gick inte att kalibrera -> forsta takt-matt spelaren inte haft nyligen (slagordet behalls)
      for (const m of ['gold_per_min', 'xp_per_min', 'assists_p10', 'last_hits_p10', 'kills_p10']) {
        if (forbidden[c.alias].includes(m)) continue;
        const alt = await finalizeLanChallenge(Object.assign({}, c, { metric: m, levels: [0, 0, 0] }), draft[c.alias], players).catch(() => null);
        if (alt) { console.log('[Utmaning] ' + c.alias + ': ' + c.metric + ' gick inte att kalibrera, tar ' + m); return alt; }
      }
      return null;
    }))).filter(Boolean);
    // Garanti: varje spelare i draften far en utmaning (testgenerering 2026-12-12 tappade en spelare
    // tva ganger). Saknas nagon byggs en av servern: forsta takt-matt hen inte haft nyligen.
    for (const a of aliases) {
      if (valid.some(c => c.alias === a)) continue;
      for (const m of ['gold_per_min', 'xp_per_min', 'assists_p10', 'last_hits_p10', 'kills_p10', 'hero_damage_pm']) {
        if (forbidden[a].includes(m)) continue;
        const alt = await finalizeLanChallenge({ alias: a, text: '', metric: m, levels: [0, 0, 0] }, draft[a], players).catch(() => null);
        if (alt) { valid.push(alt); console.log('[Utmaning] ' + a + ' saknades i AI-svaret — servern satte ' + m); break; }
      }
    }
    if (!valid.length) throw new Error('Inga utmaningar kunde kalibreras');

    // REVANSCH: ersatt AI:ns utmaning for de som missade forra gangen (koden valjer, se UTMANINGSFORMAT)
    for (const a of revengeCandidates(matches, aliases, matchId)) {
      const rv = await buildRevengeChallenge(matches, a, draft[a], players, matchId).catch(() => null);
      if (rv) { valid = valid.filter(c => c.alias !== a).concat([rv]); console.log('[Utmaning] Revansch for ' + a + ': ' + rv.text); }
    }
    // DUELLER: alla spelare, udda antal -> en skuggduell (se DUELLER FOR ALLA)
    try { duels = await buildDuels(matches, match, aliases, players, valid); duels.forEach(d => console.log('[Utmaning] ' + d.text)); }
    catch (e) { console.error('[Utmaning] Dueller misslyckades:', e.message); }
  }

  // Las om binen — annan skrivning kan ha hunnit fore under AI-anropet
  const fresh = await readMatches();
  const freshMatch = fresh.find(m => m.id === matchId);
  if (!freshMatch) return;
  freshMatch.challenges = valid.map(buildChallengeRecord);
  if (duels.length) freshMatch.duels = duels;
  await writeMatches(fresh);
  console.log('Utmaningar genererade for match ' + matchId + ' (' + valid.length + ' st)');
}

// Omgenererar EN spelares personliga utmaning nar deras hjalte byts ut mitt
// i draften (ban-ersattning) — annars kan en utmaning som antog den gamla
// hjaltens formaga ("25 sek stun med Berserker's Call") bli omojlig eller
// missvisande om spelaren aldrig fick spela den hjalten. Pushas till just
// den spelarens overlay, samma monster som draft-ban-notisen.
// reason: 'ban' (planerad hjalte bannad/tagen, ersattare vald av servern), 'reserv' (spelaren
// tog sin planerade reserv) eller 'eget' (spelaren valde nagot utanfor planen). I alla fall
// galler: sa fa utmaningar som mojligt ska andras — AI:n far svara {"keep":true} om den
// nuvarande utmaningen fortfarande passar den nya hjalten.
async function regenerateChallengeForAlias(matchId, alias, newHero, reason) {
  try {
    const matches = await readMatches();
    const match = matches.find(m => m.id === matchId);
    if (!match || !Array.isArray(match.challenges) || !match.challenges.some(c => c.alias === alias)) return;
    const oldCh = match.challenges.find(c => c.alias === alias);
    const oldChTxt = JSON.stringify({ text: oldCh.text, metric: oldCh.metric, op: oldCh.op, levels: oldCh.levels, at: oldCh.at, item: oldCh.item });

    const why = reason === 'reserv'
      ? 'Spelaren tog sin PLANERADE RESERVHJALTE, vald for att fylla samma roll i planen. '
      : reason === 'eget'
        ? 'Spelaren valde SJALV en hjalte utanfor planen (varken forstaval eller reserv). Rollen kan ha andrats: bedom rollen utifran vad hjalten faktiskt brukar spela, inte enbart rollen strategin gav. '
        : 'Spelarens planerade hjalte bannades/togs och ersattes. ';
    const benchTxt = await challengeBenchmarkBlock([[alias, newHero]]);
    const basicOnly = challengeBasicOnly(match);
    const prompt = 'Du ar utmaningsgeneratorn for en Dota 2-LAN-kvall. En spelares hjalte har just bytts mitt i draften. ' + why + '\n\n'
      + 'HUVUDREGEL: sa FA utmaningar som mojligt ska andras — spelaren har redan sett sin utmaning. '
      + 'NUVARANDE UTMANING: ' + oldChTxt + '\n'
      + 'Om den fortfarande ar rimlig, matbar och realistiskt kalibrerad for den NYA hjalten och dess roll (samma metric, item och nivaer fungerar), svara ENDAST {"keep":true}. '
      + 'Skapa en ny ENDAST om den tydligt inte passar (t.ex. ward-mal for en hjalte som nu farmar som carry, item-timing pa ett item hjalten aldrig kopar, CS-krav pa en ren support).\n\n'
      + 'Om du skapar en ny: EN personlig utmaning for just den har spelaren, anpassad efter NYA hjalten och rollen. '
      + 'Matbar via OpenDota-statistik, realistisk for rollen.\n\n'
      + 'Utmaningen har TRE nivaer — en brant, ICKE-LINJAR svarighetstrappa (hoppen mellan nivaerna ska OKA): '
      + 'niva 1 = redan ganska svar (aldrig gratis), niva 2 = svar, niva 3 = nastan omojlig (en exceptionell insats som sallan hander).\n\n'
      + 'KALIBRERING (viktigt): trosklarna maste vara realistiska for DENNA SPECIFIKA matchplan, inte en generisk 40-45-minutersmatch. Om STRATEGI nedan har ett vinstvillkor som sager matchen ska vara avgjord tidigt, sank alla kumulativa mal i motsvarande grad. Matcha farm-/CS-/skademal mot hjaltens FAKTISKA roll — en utility-/nuke-hjalte ska inte fa samma CS-krav som en ren farm-carry.\n\n'
      + 'AVSLOJA ALDRIG lagets hemliga strategi, arketyp eller spelstil i utmaningstexten — texten visas for spelaren FORE matchen.\n\n'
      + (basicOnly ? 'LAN-REGEL: BARA metrics ur menyn nedan (takt, rattvist oavsett matchlangd). NIVAERNA RAKNAR SERVERN UT (satt levels [0,0,0]); "text" = kort slagord UTAN siffror, max 6 ord. Behall ({"keep":true}) bara om nuvarande metric finns i menyn och passar den nya hjalten — servern raknar om nivaerna for den nya hjalten. Vid behall: skicka ALLTID med ett nytt slagord for den NYA hjalten, {"keep":true,"flavor":"..."} (utan siffror, max 6 ord, namn eller smeknamn ska syfta pa den nya hjalten, aldrig den gamla). ' : 'Valj EN av FYRA typer som passar den nya hjalten:')
      + '\n1) VANLIG metric — {"metric":"nyckel","op":">="/"<=","levels":[n1,n2,n3]}. Menyer: ' + JSON.stringify(basicOnly ? basicMetricMenu() : CHALLENGE_METRICS)
      + (basicOnly ? '' : '\n2) DECIMAL-metric: ' + JSON.stringify(CHALLENGE_FLOAT_METRICS))
      + (basicOnly ? '' : '\n3) TIMELINE vid minut "at": {"metric":"<timeline-nyckel>","at":<minut>,"op":">=","levels":[n1,n2,n3]}. Menyer: ' + JSON.stringify(CHALLENGE_TIMELINE_METRICS)
      + '\n4) ITEM-TIMING (kop fore minut): {"metric":"item_timing","item":"nyckel","op":"<=","levels":[m1,m2,m3]} (minuter, fallande) — powerspike-item for hjalten. Item-meny: ' + JSON.stringify(CHALLENGE_ITEMS))
      + '\nop-regler: "<=" for deaths/buybacks/life_state_dead OCH alltid for item_timing, annars ">=".'
      + '\n"levels" ordnas niva 1 -> niva 3. For op ">=" ska vardena STIGA; for op "<=" ska de SJUNKA.'
      + benchTxt
      + '\n\nSPELARE: ' + alias + '\nNY HJALTE: ' + newHero
      + '\nSTRATEGI (roller och plan): ' + (match.currentStrategy || match.strategy || '').slice(0, 1500)
      + '\n\nSvara ENDAST med JSON, ingen markdown. Antingen {"keep":true}, eller en ny utmaning dar "text" = kort slagkraftig svenska, max 12 ord.' + CHALLENGE_TEXT_RULE
      + '\n{"text":"...","metric":"...","op":">=","levels":[n1,n2,n3]}';

    const text = (await callClaude(prompt, 500)).replace(/```json|```/g, '').trim();
    const jsonStart = text.indexOf('{');
    const jsonEnd = text.lastIndexOf('}');
    if (jsonStart === -1 || jsonEnd === -1) return;
    const parsed = JSON.parse(text.slice(jsonStart, jsonEnd + 1));
    let lanPlayers = null, noticeTitle = 'Ny utmaning';
    if (parsed.keep === true) {
      // Samma matt, men nivaerna galler den gamla hjalten — rakna om for den nya (LAN)
      if (!(basicOnly && CHALLENGE_CALIBRATED[oldCh.metric])) { console.log('[GSI] Utmaning behalls for', alias, '(' + newHero + ', ' + (reason || 'ban') + '):', oldCh.text); return; }
      lanPlayers = await readPlayers();
      const newFlavor = typeof parsed.flavor === 'string' && parsed.flavor.trim() ? parsed.flavor.trim().replace(/\d+([.,]\d+)?/g, '').trim() : null;
      const kept = await finalizeLanChallenge(Object.assign({}, oldCh, { flavor: newFlavor || (oldCh.flavor !== undefined ? oldCh.flavor : '') }), newHero, lanPlayers);
      if (!kept || (JSON.stringify(kept.levels) === JSON.stringify(oldCh.levels) && kept.text === oldCh.text)) { console.log('[GSI] Utmaning behalls oforandrad for', alias); return; }
      Object.keys(parsed).forEach(k => delete parsed[k]);
      Object.assign(parsed, kept);
      noticeTitle = 'Utmaning anpassad till ' + newHero;
      delete parsed.alias;
      console.log('[GSI] Utmaning behalls for', alias, 'med nya nivaer for', newHero, JSON.stringify(kept.levels));
    }
    if (basicOnly && CHALLENGE_CALIBRATED[parsed.metric] && parsed.flavor === undefined) {
      parsed.op = CHALLENGE_CALIBRATED[parsed.metric].lowerBetter ? '<=' : '>=';
      if (!Array.isArray(parsed.levels)) parsed.levels = [0, 0, 0];
      lanPlayers = lanPlayers || await readPlayers();
      const fin = await finalizeLanChallenge(Object.assign({ alias: alias }, parsed), newHero, lanPlayers);
      if (!fin) { console.log('[GSI] Kunde inte kalibrera ny utmaning for', alias, '— behaller den gamla'); return; }
      delete fin.alias; Object.assign(parsed, fin);
    }
    if (!validChallengeShape(parsed)) return;
    if (basicOnly && !CHALLENGE_LAN_METRICS.has(parsed.metric)) { console.log('[GSI] Omgenererad utmaning utanfor LAN-menyn for', alias, '(' + parsed.metric + ') — behaller den gamla'); return; }

    // Las om binen — annan skrivning kan ha hunnit fore under AI-anropet
    const fresh = await readMatches();
    const freshMatch = fresh.find(m => m.id === matchId);
    if (!freshMatch || !Array.isArray(freshMatch.challenges)) return;
    const idx = freshMatch.challenges.findIndex(c => c.alias === alias);
    if (idx === -1) return;
    freshMatch.challenges[idx] = buildChallengeRecord(Object.assign({ alias: alias }, parsed));
    await writeMatches(fresh);
    const prefPlayers = await readPlayers();
    const prefPlayer = prefPlayers.find(pl => pl.name === alias);
    if (tipsEnabled(prefPlayer, 'challengeTipsEnabled')) pushOverlay(alias, 'challenge-update', noticeTitle, parsed.text);
    console.log('[GSI] Utmaning omgenererad for', alias, '(' + newHero + '):', parsed.text);
  } catch (e) { console.error('[GSI] Kunde inte omgenerera utmaning for', alias, e.message); }
}

// ── SASONGSLEDARTAVLA (vardag) ────────────────────────────
// Separat fran LAN-tavlingen: bara matcher med matchMode==='season' rakas in.
// Poang persisteras aldrig — allt beraknas on-the-fly vid varje /api/leaderboard-anrop
// mot scoring-config.json, sa vikterna kan andras fritt utan migrering.
function inSeasonWindow(match, season) {
  const t = new Date(match.createdAt).getTime();
  return t >= new Date(season.from).getTime() && t <= new Date(season.to + 'T23:59:59').getTime();
}

// Rollneutral generisk poanglista — korsjamfor ALDRIG mot motstandarlaget, bara
// mot de DHS-spelare som var med i just den matchen (vi vet inget om fiendens niva).
function evalUniversalChallenges(dhsRows, odMatch, config) {
  const u = config.universal || {};
  const out = [];
  const teamKills = {};
  (odMatch.players || []).forEach(p => {
    const side = p.player_slot < 128;
    teamKills[side] = (teamKills[side] || 0) + (p.kills || 0);
  });

  let topAssists = null;
  dhsRows.forEach(({ alias, row }) => {
    const mk = row.multi_kills || {};
    if ((mk['4'] || 0) > 0 || (mk['5'] || 0) > 0) out.push({ alias, points: u.multiKillPoints || 0 });

    const isRadiant = row.player_slot < 128;
    if ((row.buyback_count || 0) > 0 && odMatch.radiant_win === isRadiant) {
      out.push({ alias, points: u.buybackWinPoints || 0 });
    }
    if (typeof u.stunSecondsThreshold === 'number' && (row.stuns || 0) >= u.stunSecondsThreshold) {
      out.push({ alias, points: u.stunPoints || 0 });
    }
    const sideKills = teamKills[isRadiant] || 0;
    if (sideKills > 0 && typeof u.killShareThreshold === 'number') {
      const share = ((row.kills || 0) + (row.assists || 0)) / sideKills;
      if (share >= u.killShareThreshold) out.push({ alias, points: u.killSharePoints || 0 });
    }
    if (typeof u.obsPlacedThreshold === 'number' && (row.obs_placed || 0) >= u.obsPlacedThreshold) {
      out.push({ alias, points: u.wardPoints || 0 });
    }
    if (!topAssists || (row.assists || 0) > topAssists.assists) {
      topAssists = { alias, assists: row.assists || 0 };
    }
  });
  if (topAssists && dhsRows.length >= 2) out.push({ alias: topAssists.alias, points: u.mostAssistsPoints || 0 });
  return out;
}

async function computeSeasonLeaderboard(seasonId) {
  const appConfig = await readAppConfig();
  const seasons = appConfig.seasons && appConfig.seasons.length ? appConfig.seasons : DEFAULT_CONFIG.seasons;
  const season = seasons.find(s => s.id === seasonId) || seasons[seasons.length - 1];
  const config = appConfig.scoring || DEFAULT_CONFIG.scoring;
  const players = await readPlayers();
  const accountToAlias = {};
  players.forEach(p => playerAccountIds(p).forEach(id => { accountToAlias[id] = p.name; }));

  const matches = (await readMatches()).filter(m =>
    m.matchMode === 'season' && !m.hiddenFromLeague && inSeasonWindow(m, season)
  );

  const scores = {};
  function ensure(alias) {
    const key = seasonAlias(alias);
    if (!scores[key]) scores[key] = { alias: key, points: 0, matches: 0 };
    return scores[key];
  }
  function award(alias, points) {
    if (!points) return;
    ensure(alias).points += points;
  }

  const odCache = {};
  const durationsByDay = {};

  for (const match of matches) {
    const roster = (match.players || []).map(p => p.name).filter(Boolean);
    roster.forEach(alias => { ensure(alias).matches += 1; });

    if (!match.openDotaMatchId) continue;
    let odMatch = odCache[match.openDotaMatchId];
    if (odMatch === undefined) {
      odMatch = null;
      try {
        const res = await fetch('https://api.opendota.com/api/matches/' + match.openDotaMatchId);
        if (res.ok) odMatch = await res.json();
      } catch (e) { console.error('[leaderboard] kunde inte hamta match', match.openDotaMatchId, e.message); }
      odCache[match.openDotaMatchId] = odMatch;
    }
    if (!odMatch || !Array.isArray(odMatch.players)) continue;

    const dhsRows = odMatch.players
      .map(row => ({ row, alias: accountToAlias[row.account_id] }))
      .filter(x => x.alias);
    if (!dhsRows.length) continue;

    if (Array.isArray(match.challengeResults)) {
      match.challengeResults.forEach(r => {
        if (r.matched && r.level > 0) award(r.alias, (config.challengeLevelPoints || {})[String(r.level)] || 0);
      });
    }

    evalUniversalChallenges(dhsRows, odMatch, config).forEach(a => award(a.alias, a.points));

    const radiantRows = dhsRows.filter(x => x.row.player_slot < 128);
    const direRows = dhsRows.filter(x => x.row.player_slot >= 128);
    const majority = radiantRows.length >= direRows.length ? radiantRows : direRows;
    if (majority.length >= 3 && odMatch.radiant_win === (majority === radiantRows)) {
      const share = (config.teamWinPoints || 0) / majority.length;
      majority.forEach(x => award(x.alias, share));
    }

    if (typeof odMatch.duration === 'number') {
      const day = String(match.createdAt).slice(0, 10);
      if (!durationsByDay[day]) durationsByDay[day] = [];
      durationsByDay[day].push({ duration: odMatch.duration, roster });
    }
  }

  Object.keys(durationsByDay).forEach(day => {
    const list = durationsByDay[day];
    const longest = list.reduce((a, b) => (b.duration > a.duration ? b : a), list[0]);
    longest.roster.forEach(alias => award(alias, (config.universal || {}).longestMatchPoints || 0));
  });

  return {
    season: { id: season.id, label: season.label, from: season.from, to: season.to },
    standings: Object.values(scores).sort((a, b) => b.points - a.points)
  };
}

// ── AUTOMATISK NATTLIG OPENDOTA-SCAN ────────────────────────
// Serverprocessen kor redan kontinuerligt pa Railway — ett setInterval racker,
// ingen extern cron-infrastruktur. Fangar vardagsmatcher aven om ingen i laget
// kommer ihag att armera/generera en strategi i appen.
let lastAutoScanDate = null;
async function scanForMissedMatches() {
  const today = new Date().toISOString().slice(0, 10);
  if (lastAutoScanDate === today) return;
  lastAutoScanDate = today;
  try {
    const players = await readPlayers();
    const accountToAlias = {};
    players.forEach(p => playerAccountIds(p).forEach(id => { accountToAlias[id] = p.name; }));
    const accountIds = Object.keys(accountToAlias).map(Number);
    if (!accountIds.length) return;

    const knownOdIds = new Set((await readMatches()).filter(m => m.openDotaMatchId).map(m => String(m.openDotaMatchId)));
    const candidateIds = new Set();
    for (const accountId of accountIds) {
      try {
        const res = await fetch(`https://api.opendota.com/api/players/${accountId}/matches?date=2`);
        if (!res.ok) continue;
        const recent = await res.json();
        recent.forEach(rm => { if (!knownOdIds.has(String(rm.match_id))) candidateIds.add(rm.match_id); });
      } catch (e) { console.error('[auto-scan] kunde inte hamta matcher for', accountId, e.message); }
    }
    if (!candidateIds.size) return;

    let added = 0;
    for (const matchId of candidateIds) {
      try {
        const res = await fetch(`https://api.opendota.com/api/matches/${matchId}`);
        if (!res.ok) continue;
        const odMatch = await res.json();
        const matchedAliases = new Set();
        (odMatch.players || []).forEach(p => { const alias = accountToAlias[p.account_id]; if (alias) matchedAliases.add(alias); });
        if (matchedAliases.size < 3) continue; // minst 3 DHS-spelare i EN OCH SAMMA match

        const current = await readMatches();
        if (current.some(m => String(m.openDotaMatchId) === String(matchId))) continue;
        const rosterAliases = Array.from(matchedAliases);
        const match = {
          id: Date.now().toString() + '_' + matchId,
          createdAt: new Date((odMatch.start_time || Date.now() / 1000) * 1000).toISOString(),
          gameNumber: current.length + 1,
          mode: 'auto',
          matchMode: 'season',
          name: 'Auto-fangad match',
          briefing: '', briefingEn: '', captainNotes: '',
          wildcard: false, style: 'standard', archetype: null,
          players: players.filter(p => rosterAliases.includes(p.name)),
          strategy: '', draft: null,
          enemies: [], items: null,
          openDotaMatchId: String(matchId)
        };
        current.unshift(match);
        await writeMatches(current);
        added++;
        console.log('[auto-scan] Ny ligamatch upptackt:', matchId, '(' + rosterAliases.join(', ') + ')');
      } catch (e) { console.error('[auto-scan] kunde inte behandla match', matchId, e.message); }
    }
    if (added) console.log('[auto-scan] ' + added + ' ny(a) ligamatch(er) tillagda');
  } catch (e) { console.error('[auto-scan] fel:', e.message); }
}
// ── PARSNINGSBEVAKNING ──────────────────────────────────────
// Var 3:e minut: lankade matcher som annu inte ar parsade (senaste 3 dygnen) kollas mot
// OpenDota. Nar parsningen ar klar raknas utmaningar/dueller om och odParsed satts, sa
// "Vantar pa parsning" byts till "Parsning klar" utan att nagon behover oppna matchen.
// Aldre lankade matcher utan actualHeroes fylls i (bara hjaltarna, inget raknas om).
let parseWatchBusy = false, parseWatchTick = 0;
async function watchOpenDotaParses() {
  if (parseWatchBusy) return;
  parseWatchBusy = true; parseWatchTick++;
  try {
    const recentCut = Date.now() - 3 * 24 * 3600 * 1000;
    const all = await readMatches();
    // Vantande lankningar forst: matchslut sags via GSI men OpenDota hade inte matchen an
    const pendCut = Date.now() - 6 * 3600 * 1000;
    const pending = all.filter(m => m.pendingOpenDotaId && !m.openDotaMatchId && new Date(m.createdAt).getTime() > pendCut).slice(0, 3);
    if (pending.length) {
      const pPlayers = await readPlayers();
      for (const pm of pending) {
        const od = await fetchOpenDotaMatch(pm.pendingOpenDotaId);
        if (!od) continue;
        const fresh = await readMatches();
        const match = fresh.find(x => x.id === pm.id);
        if (!match || match.openDotaMatchId) continue;
        const sr = await linkMatchToOpenDota(match, od, match.pendingOpenDotaId, pPlayers);
        if (!sr) { delete match.pendingOpenDotaId; await writeMatches(fresh); continue; }
        delete match.pendingOpenDotaId;
        await writeMatches(fresh);
        console.log('[parse-watch] vantande match ' + match.id + ' lankad till ' + match.openDotaMatchId);
        const notified = new Set();
        pushChallengeOutcomes(match, pPlayers, notified);
        pushDuelOutcome(match, pPlayers, notified);
        if (!od.version) requestOpenDotaParse(match.openDotaMatchId);
      }
    }
    // Spelare som inte hittades vid lankningen (OpenDota saknar ibland konto-id:n de forsta minuterna, 2026-12-19)
    const missCut = Date.now() - 6 * 3600 * 1000;
    const hasMissing = m => new Date(m.createdAt).getTime() > missCut && (m.challengeResults || []).some(r => !r.matched);
    const todo = all.filter(m => m.openDotaMatchId && (
      (!m.odParsed && !m.challengeResultsParsed && new Date(m.createdAt).getTime() > recentCut) || !m.actualHeroes || hasMissing(m)
    )).slice(0, 4);
    if (!todo.length) return;
    const players = await readPlayers();
    const updates = {};
    for (const m of todo) {
      try {
        const r = await fetch('https://api.opendota.com/api/matches/' + m.openDotaMatchId);
        if (r.status === 404) { updates[m.id] = { missing: true }; continue; }
        if (!r.ok) continue;
        const od = await r.json();
        const recent = new Date(m.createdAt).getTime() > recentCut;
        const wasParsed = !!(m.odParsed || m.challengeResultsParsed);
        const acc = new Set((od.players || []).map(x => x.account_id).filter(x => x != null));
        const nowFound = hasMissing(m) && (m.challengeResults || []).some(r => !r.matched && playerAccountIds(players.find(p => p.name === r.alias) || {}).some(id => acc.has(id)));
        updates[m.id] = { od, rerun: (recent && !wasParsed && !!od.version) || nowFound, nowFound };
        if (recent && !od.version && parseWatchTick % 10 === 1) requestOpenDotaParse(m.openDotaMatchId);
      } catch (e) { console.error('[parse-watch]', m.openDotaMatchId, e.message); }
    }
    if (!Object.keys(updates).length) return;
    const matches = await readMatches(); // farsk lasning precis fore skrivning
    for (const id of Object.keys(updates)) {
      const match = matches.find(x => x.id === id);
      if (!match) continue;
      if (updates[id].missing) { match.actualHeroes = match.actualHeroes || {}; continue; }
      const { od, rerun } = updates[id];
      if (rerun) {
        const before = new Set((match.challengeResults || []).filter(r => r.matched).map(r => r.alias));
        const duelsBefore = new Set((match.duelResults || []).map((r, i) => r && r.matched ? 'duel' + i : null).filter(Boolean));
        await syncActualHeroes(match, od, players).catch(e => console.error('[parse-watch] hjaltar:', e.message));
        if (Array.isArray(match.challenges) && match.challenges.length) applyChallengeResults(match, od, players);
        if (Array.isArray(match.duels) && match.duels.length) await applyDuelResult(match, od, players).catch(e => console.error('[parse-watch] duell:', e.message));
        console.log('[parse-watch] match ' + match.openDotaMatchId + (updates[id].nowFound ? ' — saknade spelare hittade' : ' parsad') + ' — resultat omraknade');
        if (updates[id].nowFound) {
          // Notis bara till dem som inte fick nagot forut (duellerna avgors forst nu om nagon saknades)
          pushChallengeOutcomes(match, players, before);
          pushDuelOutcome(match, players, duelsBefore);
        }
      } else {
        await recordActualHeroes(match, od, players).catch(() => {});
      }
    }
    await writeMatches(matches);
  } catch (e) { console.error('[parse-watch] fel:', e.message); }
  finally { parseWatchBusy = false; }
}
setInterval(() => { watchOpenDotaParses(); }, 3 * 60 * 1000);
setTimeout(() => { watchOpenDotaParses(); }, 60 * 1000);

setInterval(() => {
  if (new Date().getHours() === 3) scanForMissedMatches().catch(e => console.error('[auto-scan]', e.message));
}, 30 * 60 * 1000);

app.get('/api/seasons', async (req, res) => {
  try {
    const appConfig = await readAppConfig();
    res.json(appConfig.seasons && appConfig.seasons.length ? appConfig.seasons : DEFAULT_CONFIG.seasons);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.get('/api/leaderboard', async (req, res) => {
  try { res.json(await computeSeasonLeaderboard(req.query.season)); }
  catch (e) { res.status(500).json({ error: e.message }); }
});

app.get('/api/admin/config', async (req, res) => {
  try { res.json(await readAppConfig()); }
  catch (e) { res.status(500).json({ error: e.message }); }
});

app.put('/api/admin/config', async (req, res) => {
  try {
    if (!Array.isArray(req.body.seasons) || !req.body.scoring) return res.status(400).json({ error: 'seasons och scoring kravs' });
    const cur = await readAppConfig();
    await writeAppConfig(Object.assign({}, cur, { seasons: req.body.seasons, scoring: req.body.scoring }));
    res.json(await readAppConfig());
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.put('/api/matches/:id/hidden-from-league', async (req, res) => {
  try {
    const matches = await readMatches();
    const match = matches.find(m => m.id === req.params.id);
    if (!match) return res.status(404).json({ error: 'Not found' });
    match.hiddenFromLeague = !!req.body.hiddenFromLeague;
    await writeMatches(matches);
    res.json(match);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// MATCHES
app.get('/api/matches', async (req, res) => {
  try { res.json(await readMatches()); }
  catch(e) { res.status(500).json({ error: e.message }); }
});

// Sasongskontext for hype-announcern (draft-oberoende lag-narrativ) — index.html bakar in text-faltet i strategipromten
app.get('/api/season-context', async (req, res) => {
  try { res.json(buildPreMatchSeasonContext(await readMatches())); }
  catch(e) { res.status(500).json({ error: e.message }); }
});

app.post('/api/matches', async (req, res) => {
  const { players, strategy, briefing, briefingEn, captainNotes, draft, name, wildcard, style, archetype, hype, hypeSpoken, hypeTagline, fightCard } = req.body;
  try {
    const matches = await readMatches();
    const lanCounts = (players || []).length >= LAN_MIN_PLAYERS;
    const gameNumber = nextGameNumber(matches, lanCounts);
    const match = {
      id: req.body.id || Date.now().toString(),
      createdAt: new Date().toISOString(),
      gameNumber: gameNumber,
      lanCounts: lanCounts,
      excludeFromMemory: !lanCounts,
      matchMode: req.body.matchMode === 'season' ? 'season' : 'lan',
      name: name || '',
      briefing: briefing || '',
      briefingEn: briefingEn || '',
      hype: hype || '',
      hypeSpoken: hypeSpoken || '',
      hypeTagline: hypeTagline || '',
      hypeAngle: req.body.hypeAngle || null, // announcerns vinkel — index.html undviker samma vinkel tre matcher i rad
      archetypeForced: req.body.archetypeForced === true, // arketypen tvingades fram (eftersatt) — index.html tillater hogst en per 5 matcher
      keyPlayer: req.body.keyPlayer || null, // kvallens nyckelspelare i strategin — roteras i index.html
      fightCard: fightCard || null,
      captainNotes: captainNotes || '',
      wildcard: !!wildcard,
      style: style || 'standard',
      archetype: archetype || null,
      players,
      strategy,
      draft,
      enemies: [],
      items: null
    };
    // RESERV: reservhjalte per spelare ({ALIAS: hjalte}), validerad i index.html
    if (RESERV_ENABLED && req.body.backups && typeof req.body.backups === 'object') match.backups = req.body.backups;
    // Positioner 1-5 per spelare (validerade i index.html)
    if (req.body.positions && typeof req.body.positions === 'object') match.positions = req.body.positions;
    matches.unshift(match);
    await writeMatches(matches);
    serverStatus.latestMatchId = match.id;
    liveMatchId = match.id;
    // Generera announcer-ljud i bakgrunden — klart innan TV:n når hype-skärmen
    const spokenText = match.hypeSpoken || match.hype;
    if (spokenText) generateHypeAudio(match.id, spokenText).catch(e => console.error('Hype TTS:', e.message));
    // Generera personliga utmaningar i bakgrunden — klart innan TV:n nar utmaningsskarmen
    generateChallengesWithRetry(match.id);
    res.json(match);
  } catch(e) { res.status(500).json({ error: e.message }); }
});

app.get('/api/matches/:id', async (req, res) => {
  try {
    const matches = await readMatches();
    const match = matches.find(m => m.id === req.params.id);
    if (!match) return res.status(404).json({ error: 'Not found' });
    res.json(match);
  } catch(e) { res.status(500).json({ error: e.message }); }
});

app.put('/api/matches/:id/enemies', async (req, res) => {
  try {
    const matches = await readMatches();
    const match = matches.find(m => m.id === req.params.id);
    if (!match) return res.status(404).json({ error: 'Not found' });
    match.enemies = req.body.enemies || [];
    await writeMatches(matches);
    res.json(match);
  } catch(e) { res.status(500).json({ error: e.message }); }
});

app.put('/api/matches/:id/items', async (req, res) => {
  try {
    const matches = await readMatches();
    const match = matches.find(m => m.id === req.params.id);
    if (!match) return res.status(404).json({ error: 'Not found' });
    match.items = req.body.items;
    await writeMatches(matches);
    res.json(match);
  } catch(e) { res.status(500).json({ error: e.message }); }
});

app.put('/api/matches/:id/banned', async (req, res) => {
  try {
    const matches = await readMatches();
    const match = matches.find(m => m.id === req.params.id);
    if(!match) return res.status(404).json({ error: 'Not found' });
    match.banned = req.body.banned || [];
    await writeMatches(matches);
    res.json(match);
  } catch(e) { res.status(500).json({ error: e.message }); }
});

app.put('/api/matches/:id/strategy', async (req, res) => {
  try {
    const matches = await readMatches();
    const match = matches.find(m => m.id === req.params.id);
    if(!match) return res.status(404).json({ error: 'Not found' });
    match.currentStrategy = req.body.strategy;
    if(req.body.draft) match.currentDraft = req.body.draft;
    await writeMatches(matches);
    res.json(match);
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// ── Automatisk OpenDota-lankning (ersatter det manuella steget att kora
// link-matches.js lokalt och sjalv klistra in openDotaMatchId i JSONBin —
// den vagen fanns aldrig nagot skrivsteg, bara en dry-run-rapport, se TODO.md).
// Atervander exakt samma poangsattningslogik (spelarmatch + hjaltematch via
// currentDraft/draft) som link-matches.js, men hittar KANDIDATER sjalv via
// OpenDotas /players/:id/matches istallet for att krava en fardig lista med
// match-id:n som indata.
const LINK_TIME_WINDOW_MS = 45 * 60 * 1000; // matchen ska ha startat inom 45 min efter att strategin skapades

function scoreOpenDotaMatch(odMatch, accountToAlias, heroIds) {
  const matchedPlayers = [];
  for (const p of odMatch.players) {
    const alias = accountToAlias[p.account_id];
    if (alias) matchedPlayers.push({ alias, hero_id: p.hero_id, isRadiant: p.player_slot < 128 });
  }
  if (!matchedPlayers.length) return null;
  const radiantCount = matchedPlayers.filter(p => p.isRadiant).length;
  const ourSideIsRadiant = radiantCount >= matchedPlayers.length / 2;
  const ourResult = ourSideIsRadiant === odMatch.radiant_win ? 'win' : 'loss';
  let playerScore = 0, heroScore = 0;
  for (const mp of matchedPlayers) {
    if (heroIds[mp.alias] != null) {
      playerScore++;
      if (heroIds[mp.alias] === mp.hero_id) heroScore++;
    }
  }
  const confidence = matchedPlayers.length >= 3 ? 'HÖG' : matchedPlayers.length === 2 ? 'MEDEL' : 'LÅG';
  return { matchedPlayers, ourResult, playerScore, heroScore, total: playerScore + heroScore, confidence };
}

async function findOpenDotaCandidates(match) {
  const players = await readPlayers();
  const accountToAlias = {};
  players.forEach(p => playerAccountIds(p).forEach(id => { accountToAlias[id] = p.name; }));

  const draft = match.currentDraft || match.draft || {};
  const rosterAliases = (match.players || []).map(p => p.name).filter(Boolean);
  const rosterSteamIds = players
    .filter(p => rosterAliases.includes(p.name))
    .flatMap(p => playerAccountIds(p));
  if (!rosterSteamIds.length) return { candidates: [], reason: 'Ingen spelare i matchen har Steam-ID satt pa Hero Pool-sidan.' };

  const heroNameToId = await heroNameToIdMap();
  const heroIds = {};
  for (const [alias, heroName] of Object.entries(draft)) {
    const id = heroNameToId[String(heroName).toLowerCase()];
    if (id != null) heroIds[alias] = id;
  }

  const createdMs = new Date(match.createdAt).getTime();
  const daysBack = Math.min(30, Math.max(1, Math.ceil((Date.now() - createdMs) / 86400000) + 1));

  const candidateIds = new Set();
  for (const accountId of rosterSteamIds) {
    try {
      const res = await fetch(`https://api.opendota.com/api/players/${accountId}/matches?date=${daysBack}`);
      if (!res.ok) continue;
      const recent = await res.json();
      recent.forEach(rm => {
        const startMs = rm.start_time * 1000;
        if (startMs - createdMs >= 0 && startMs - createdMs <= LINK_TIME_WINDOW_MS) candidateIds.add(rm.match_id);
      });
    } catch (e) { console.error('[opendota-link] kunde inte hamta matcher for', accountId, e.message); }
  }
  if (!candidateIds.size) return { candidates: [], reason: 'Inga OpenDota-matcher hittades inom 45 minuter efter att strategin skapades.' };

  const scored = [];
  for (const matchId of candidateIds) {
    try {
      const res = await fetch(`https://api.opendota.com/api/matches/${matchId}`);
      if (!res.ok) continue;
      const odMatch = await res.json();
      const result = scoreOpenDotaMatch(odMatch, accountToAlias, heroIds);
      if (result) scored.push(Object.assign({ matchId, startMs: odMatch.start_time * 1000 }, result));
    } catch (e) { console.error('[opendota-link] kunde inte hamta match', matchId, e.message); }
  }
  scored.sort((a, b) => b.total - a.total);
  const decisive = scored.length > 0 && (scored.length === 1 || scored[0].total > scored[1].total);
  return { candidates: scored, decisive };
}

app.get('/api/matches/:id/opendota-candidates', async (req, res) => {
  try {
    const matches = await readMatches();
    const match = matches.find(m => m.id === req.params.id);
    if (!match) return res.status(404).json({ error: 'Not found' });
    const result = await findOpenDotaCandidates(match);
    res.json(result);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Lankar en Playbook-match till en OpenDota-match: resultat + utmaningsutfall (muterar match,
// anroparen skriver). null = ingen kand spelare i OpenDota-matchen (fel match-id).
// Delas av knappen (PUT link-opendota) och den automatiska lankningen vid matchslut.
async function linkMatchToOpenDota(match, odMatch, openDotaMatchId, players) {
  const accountToAlias = {};
  players.forEach(p => playerAccountIds(p).forEach(id => { accountToAlias[id] = p.name; }));
  const draft = match.currentDraft || match.draft || {};
  const heroNameToId = await heroNameToIdMap();
  const heroIds = {};
  for (const [alias, heroName] of Object.entries(draft)) {
    const id = heroNameToId[String(heroName).toLowerCase()];
    if (id != null) heroIds[alias] = id;
  }
  const scoreResult = scoreOpenDotaMatch(odMatch, accountToAlias, heroIds);
  if (!scoreResult) return null;
  match.openDotaMatchId = String(openDotaMatchId);
  match.matchResult = scoreResult.ourResult;
  match.matchConfidence = scoreResult.confidence;
  await syncActualHeroes(match, odMatch, players).catch(e => console.error('[Lankning] faktiska hjaltar:', e.message));
  // Utvardera + persistera utmaningsutfallet direkt (best-effort med den data vi har)
  applyChallengeResults(match, odMatch, players);
  await applyDuelResult(match, odMatch, players).catch(e => console.error('[Duell] utvardering:', e.message));
  return scoreResult;
}

// Spelare som tog en annan hjalte an planen utan att servern fick veta det (ingen GSI, t.ex.
// en spelare utan appen): OpenDota visar den faktiska hjalten. Uppdatera draften och rakna om
// utmaningens nivaer (samma matt och slagord) och duellens normala niva for den faktiska
// hjalten INNAN utfallet raknas — annars bedoms t.ex. en Luna mot en Abaddons nivaer.
// Idempotent: redan uppdaterade spelare (via GSI eller tidigare korning) hoppas over.
// Faktiska hjaltar per spelare enligt OpenDota (for resultatsidor) + om matchen ar parsad.
async function recordActualHeroes(match, odMatch, players) {
  const names = await studioHeroes();
  const odByAccount = {};
  (odMatch.players || []).forEach(p => { if (p.account_id != null) odByAccount[p.account_id] = p; });
  const aliases = new Set((match.players || []).map(p => p.name).concat(Object.keys(match.currentDraft || match.draft || {})));
  const actual = {};
  aliases.forEach(alias => {
    const row = playerAccountIds(players.find(p => p.name === alias) || {}).map(id => odByAccount[id]).find(Boolean);
    if (row && names[row.hero_id]) actual[alias] = names[row.hero_id];
  });
  match.actualHeroes = actual; // tomt objekt = kollat, inga publika profiler
  match.odParsed = !!odMatch.version;
}

async function syncActualHeroes(match, odMatch, players) {
  await recordActualHeroes(match, odMatch, players).catch(e => console.error('[Lankning] actualHeroes:', e.message));
  const draft = match.currentDraft || match.draft || {};
  if (!Object.keys(draft).length) return;
  const names = await studioHeroes();
  const odByAccount = {};
  (odMatch.players || []).forEach(p => { if (p.account_id != null) odByAccount[p.account_id] = p; });
  const changed = [];
  for (const alias of Object.keys(draft)) {
    const row = playerAccountIds(players.find(p => p.name === alias) || {}).map(id => odByAccount[id]).find(Boolean);
    const actual = row && names[row.hero_id];
    if (!actual || studioNormHero(actual) === studioNormHero(draft[alias])) continue;
    changed.push({ alias, from: draft[alias], to: actual });
  }
  if (!changed.length) return;
  match.currentDraft = Object.assign({}, draft);
  changed.forEach(c => { match.currentDraft[c.alias] = c.to; });
  match.currentStrategy = (match.currentStrategy || match.strategy || '')
    + '\n\n---\n### Faktiska hjältar enligt OpenDota\n' + changed.map(c => '**' + c.alias + ': ' + c.from + ' → ' + c.to + '**').join('\n');
  for (const c of changed) {
    const ch = Array.isArray(match.challenges) && match.challenges.find(x => x.alias === c.alias);
    if (ch && ch.flavor !== undefined && CHALLENGE_CALIBRATED[ch.metric]) {
      const fin = await finalizeLanChallenge(Object.assign({}, ch), c.to, players).catch(() => null);
      if (fin && Array.isArray(fin.levels)) {
        ch.plannedLevels = ch.plannedLevels || ch.levels;
        Object.assign(ch, { levels: fin.levels, value: fin.levels[0], text: fin.text, calibrated: fin.calibrated || ch.calibrated, recalibratedFor: c.to });
      }
    }
    console.log('[Lankning] ' + c.alias + ' spelade ' + c.to + ' (planen: ' + c.from + ') — utmaning/duell omraknade');
  }
  if (Array.isArray(match.duels) && match.duels.length) {
    const ids = await heroNameToIdMap();
    for (const d of match.duels) {
      const who = changed.filter(c => c.alias === d.a || c.alias === d.b);
      if (!who.length) continue;
      for (const c of who) {
        const s = await duelSide(c.alias, CHALLENGE_CALIBRATED[d.metric], match.currentDraft, players, ids);
        d.target = Object.assign({}, d.target, { [c.alias]: s.target });
      }
      d.text = duelText(d, match.currentDraft);
    }
  }
}

// ── AUTOMATISK LANKNING VID MATCHSLUT (LAN: ~5 min mellan matcher) ─────────
// Nar GSI rapporterar POST_GAME for en spelare i den aktuella planen hamtas matchen
// fran OpenDota (grunddata fanns 18 s efter slut, uppmatt 2026-12-12), lankas, och
// varje spelare far sitt utmaningsutfall i overlayn. Sedan vantar vi in OpenDotas
// parsning (wards, stuns, item-tider, timeline) och raknar om + visar resten.
// Ingen knapp behovs; knappen finns kvar som reserv. Kors en gang per match+id.
const autoLinkStarted = new Set();
const AUTO_LINK_BASIC_TRIES = 40;      // x15 s = 10 min
const AUTO_LINK_PARSE_TRIES = 45;      // x2 min = 90 min
function scheduleAutoLink(matchId, odId, steamid64) {
  const key = matchId + '|' + odId;
  if (autoLinkStarted.has(key)) return;
  autoLinkStarted.add(key);
  autoLinkMatch(matchId, odId, steamid64).catch(e => console.error('[auto-lank] fel:', e.message));
}
async function fetchOpenDotaMatch(odId) {
  try {
    const r = await fetch('https://api.opendota.com/api/matches/' + odId);
    if (!r.ok) return null;
    const j = await r.json();
    return j && Array.isArray(j.players) && j.players.length ? j : null;
  } catch (e) { return null; }
}
function pushChallengeOutcomes(match, players, notified) {
  (match.challengeResults || []).forEach(r => {
    if (!r.matched || r.actual == null || notified.has(r.alias)) return;
    const ch = (match.challenges || []).find(c => c.alias === r.alias);
    if (!ch) return;
    notified.add(r.alias);
    if (!tipsEnabled(players.find(pl => pl.name === r.alias), 'challengeTipsEnabled')) return;
    const verdict = r.level >= 1 ? 'Klarad: niva ' + r.level + ' av ' + r.maxLevel + '!' : 'Inte klarad den har gangen.';
    pushOverlay(r.alias, 'challenge-result', 'Din utmaning', ch.text + '\n' + verdict + ' Du fick ' + fmtDuel(r.actual) + '.', 20000);
  });
}
async function autoLinkMatch(matchId, odId, steamid64) {
  const sleepMs = ms => new Promise(r => setTimeout(r, ms));
  const alias = await findAliasBySteamId64(steamid64);
  let matches = await readMatches();
  let match = matches.find(m => m.id === matchId);
  if (!match || !alias) return;
  if (Date.now() - new Date(match.createdAt).getTime() > 4 * 60 * 60 * 1000) { console.log('[auto-lank] Hoppar over — match ' + matchId + ' ar aldre an 4 h'); return; }
  if (!(alias in (match.currentDraft || match.draft || {}))) { console.log('[auto-lank] Hoppar over — ' + alias + ' finns inte i planen for ' + matchId); return; }
  if (match.openDotaMatchId && String(match.openDotaMatchId) !== String(odId)) { console.log('[auto-lank] Hoppar over — ' + matchId + ' ar redan lankad till ' + match.openDotaMatchId); return; }
  if (!match.openDotaMatchId && match.pendingOpenDotaId && String(match.pendingOpenDotaId) !== String(odId)) { console.log('[auto-lank] Hoppar over — ' + matchId + ' vantar redan pa ' + match.pendingOpenDotaId); return; }
  console.log('[auto-lank] Matchslut for ' + matchId + ' (OpenDota ' + odId + ') via ' + alias + ' — hamtar');
  if (!match.openDotaMatchId && String(match.pendingOpenDotaId || '') !== String(odId)) {
    match.pendingOpenDotaId = String(odId); // parsningsbevakningen lankar den om OpenDota ar sen (eller servern startas om)
    await writeMatches(matches).catch(e => console.error('[auto-lank] kunde inte spara vantande id:', e.message));
  }

  let od = null;
  for (let i = 0; i < AUTO_LINK_BASIC_TRIES + 35 && !od; i++) { od = await fetchOpenDotaMatch(odId); if (!od) await sleepMs(i < AUTO_LINK_BASIC_TRIES ? 15000 : 60000); }
  if (!od) { console.log('[auto-lank] Gav upp — OpenDota hade inte ' + odId + ' efter 45 min (parsningsbevakningen forsoker vidare)'); return; }

  const players = await readPlayers();
  const notified = new Set();
  matches = await readMatches();
  match = matches.find(m => m.id === matchId);
  if (!match) return;
  if (!match.openDotaMatchId) {
    const sr = await linkMatchToOpenDota(match, od, odId, players);
    if (!sr) { console.log('[auto-lank] Ingen kand spelare i OpenDota-matchen ' + odId + ' — lankar inte'); return; }
  } else {
    await syncActualHeroes(match, od, players).catch(e => console.error('[Lankning] faktiska hjaltar:', e.message));
    applyChallengeResults(match, od, players); // t.ex. pub-matcher som redan bar sitt id
    await applyDuelResult(match, od, players).catch(e => console.error('[Duell] utvardering:', e.message));
  }
  await writeMatches(matches);
  console.log('[auto-lank] ' + matchId + ' lankad till ' + odId + ' (' + (match.matchResult || '?') + ', parsad: ' + !!od.version + ')');
  pushChallengeOutcomes(match, players, notified);
  pushDuelOutcome(match, players, notified);
  if (od.version) return;

  requestOpenDotaParse(odId);
  for (let i = 0; i < AUTO_LINK_PARSE_TRIES; i++) {
    await sleepMs(120000);
    const od2 = await fetchOpenDotaMatch(odId);
    if (!od2 || !od2.version) continue;
    matches = await readMatches();
    match = matches.find(m => m.id === matchId);
    if (!match) return;
    applyChallengeResults(match, od2, players);
    await writeMatches(matches);
    console.log('[auto-lank] ' + matchId + ' parsad — utmaningsutfall uppdaterade');
    pushChallengeOutcomes(match, players, notified);
    return;
  }
  console.log('[auto-lank] ' + odId + ' blev inte parsad inom 90 min');
}

app.put('/api/matches/:id/link-opendota', async (req, res) => {
  try {
    const openDotaMatchId = String(req.body.openDotaMatchId || '');
    if (!openDotaMatchId) return res.status(400).json({ error: 'openDotaMatchId kravs' });
    const matches = await readMatches();
    const match = matches.find(m => m.id === req.params.id);
    if (!match) return res.status(404).json({ error: 'Not found' });

    const odRes = await fetch(`https://api.opendota.com/api/matches/${openDotaMatchId}`);
    if (!odRes.ok) return res.status(400).json({ error: 'Kunde inte hamta matchen fran OpenDota (HTTP ' + odRes.status + ')' });
    const odMatch = await odRes.json();

    const players = await readPlayers();
    const scoreResult = await linkMatchToOpenDota(match, odMatch, openDotaMatchId, players);
    if (!scoreResult) return res.status(400).json({ error: 'Ingen kand spelare hittades i den har OpenDota-matchen — troligen fel match-id.' });
    await writeMatches(matches);
    // Be OpenDota parsa sa parsade-only-metrics blir tillgangliga; klienten uppdaterar snapshotten nar parsningen ar klar
    requestOpenDotaParse(openDotaMatchId);
    res.json(match);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Rakna om + persistera utmaningsutfallet mot farsk OpenDota-data (anropas av klienten nar en
// tidigare oparsad match nu blivit parsad, sa den sparade snapshotten kommer ikapp). Idempotent.
app.post('/api/matches/:id/refresh-challenges', async (req, res) => {
  try {
    const matches = await readMatches();
    const match = matches.find(m => m.id === req.params.id);
    if (!match) return res.status(404).json({ error: 'Not found' });
    if (!match.openDotaMatchId) return res.status(400).json({ error: 'Matchen ar inte lankad' });
    if (!Array.isArray(match.challenges) || !match.challenges.length) return res.json({ updated: false, reason: 'inga utmaningar' });
    const odRes = await fetch('https://api.opendota.com/api/matches/' + match.openDotaMatchId);
    if (!odRes.ok) return res.status(400).json({ error: 'OpenDota HTTP ' + odRes.status });
    const odMatch = await odRes.json();
    const players = await readPlayers();
    await syncActualHeroes(match, odMatch, players).catch(e => console.error('[Lankning] faktiska hjaltar:', e.message));
    applyChallengeResults(match, odMatch, players);
    await applyDuelResult(match, odMatch, players).catch(e => console.error('[Duell] utvardering:', e.message));
    await writeMatches(matches);
    // Fortfarande oparsad? Nudga en parse-begaran (tacker pub-matcher som lankas via GSI utan att ga via link-opendota)
    if (!odMatch.version) requestOpenDotaParse(match.openDotaMatchId);
    res.json({ updated: true, parsed: !!match.challengeResultsParsed, results: match.challengeResults });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.put('/api/matches/:id/result', async (req, res) => {
  try {
    const matches = await readMatches();
    const match = matches.find(m => m.id === req.params.id);
    if (!match) return res.status(404).json({ error: 'Not found' });
    match.result = req.body.result || null;
    await writeMatches(matches);
    res.json(match);
  } catch(e) { res.status(500).json({ error: e.message }); }
});

app.put('/api/matches/:id/archetype', async (req, res) => {
  try {
    const matches = await readMatches();
    const match = matches.find(m => m.id === req.params.id);
    if (!match) return res.status(404).json({ error: 'Not found' });
    match.archetype = req.body.archetype || null;
    match.archetypeGuessed = !!req.body.guessed;
    await writeMatches(matches);
    res.json(match);
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// Raknas matchen i LAN-statistiken? Halls aven utanfor AI:ns sasongsminne nar den inte gor det.
app.put('/api/matches/:id/lan-counts', async (req, res) => {
  try {
    const matches = await readMatches();
    const match = matches.find(m => m.id === req.params.id);
    if (!match) return res.status(404).json({ error: 'Not found' });
    match.lanCounts = !!req.body.lanCounts;
    match.excludeFromMemory = !match.lanCounts;
    await writeMatches(matches);
    res.json(match);
  } catch(e) { res.status(500).json({ error: e.message }); }
});

app.put('/api/matches/:id/memory', async (req, res) => {
  try {
    const matches = await readMatches();
    const match = matches.find(m => m.id === req.params.id);
    if (!match) return res.status(404).json({ error: 'Not found' });
    match.excludeFromMemory = !!req.body.excludeFromMemory;
    await writeMatches(matches);
    res.json(match);
  } catch(e) { res.status(500).json({ error: e.message }); }
});

app.delete('/api/matches', async (req, res) => {
  try { await writeMatches([]); res.json({ ok: true }); }
  catch(e) { res.status(500).json({ error: e.message }); }
});

app.delete('/api/matches/:id', async (req, res) => {
  try {
    const matches = (await readMatches()).filter(m => m.id !== req.params.id);
    await writeMatches(matches);
    res.json({ ok: true });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// AI
async function callClaude(prompt, maxTokens = 1500) {
  const apiKey = process.env.ANTHROPIC_API_KEY;
  if (!apiKey) throw new Error('ANTHROPIC_API_KEY not set');
  const response = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-api-key': apiKey, 'anthropic-version': '2023-06-01' },
    body: JSON.stringify({ model: 'claude-sonnet-5-5', max_tokens: maxTokens, thinking: { type: 'between_tools' }, output_config: { effort: 'medium' }, messages: [{ role: 'user', content: prompt }] })
  });
  const data = await response.json();
  if (data.error) throw new Error(data.error.message);
  return data.content.map(c => c.text || '').join('');
}

app.post('/api/strategy', async (req, res) => {
  try { res.json({ text: await callClaude(req.body.prompt, req.body.maxTokens||2500) }); }
  catch(e) { res.status(500).json({ error: e.message }); }
});

app.post('/api/items', async (req, res) => {
  try { res.json({ text: await callClaude(req.body.prompt, 2000) }); }
  catch(e) { res.status(500).json({ error: e.message }); }
});

// Hittar spelarens egen sektion i itemtips-texten (rubrik "## Alias") och plockar ut
// varje "**Item** - ... (senast minut X)"-rad darunder.
// Hela itemplanen for en spelare: itemnamnen i ordning + "Prioritet:"-raden.
function playerItemPlan(itemsText, alias) {
  const out = { items: [], prio: '' };
  if (!itemsText) return out;
  const section = itemsText.split(/^##\s+/m).slice(1).find(s => s.split('\n')[0].trim().toLowerCase() === alias.toLowerCase());
  if (!section) return out;
  const re = /^\s*\*\*([^*]+)\*\*/gm;
  let m;
  while ((m = re.exec(section))) out.items.push(m[1].trim());
  const pm = section.match(/^\s*Prioritet:\s*(.+)$/mi);
  if (pm) out.prio = pm[1].trim().split(/(?<=[.!?])\s+/)[0].slice(0, 160);
  return out;
}
// ── ITEMTIDER RAKNAS AV SERVERN, inte AI:n ───────────────────────────────────────────
// AI:ns "senast minut" var proffstempo (testmatch 2026-12-12: Pipe 16 -> kopt 21, BKB 24 -> 39).
// Nu: minut = (summa av planens items hittills + ITEM_OVERHEAD) / (forvantad GPM x ITEM_EARLY_FACTOR).
// Forvantad GPM = spelarens egen median-niva (40 senaste matcherna) pa hjaltens GPM-kurva.
// Kalibrerat mot samma match (gold_t): ~2500-3700 guld gick till boots/sma items fore planens
// forsta item, och tjanat guld vid minut t var ~0.88 x slut-GPM x t.
const ITEM_OVERHEAD = 2500;
const ITEM_EARLY_FACTOR = 0.88;
let _itemConstCache = null;
async function itemConstants() {
  if (_itemConstCache) return _itemConstCache;
  const r = await fetch('https://api.opendota.com/api/constants/items');
  if (!r.ok) throw new Error('items ' + r.status);
  const raw = await r.json();
  const byName = {};
  Object.keys(raw).forEach(k => { if (raw[k] && raw[k].dname) byName[raw[k].dname.toLowerCase()] = { key: k, cost: raw[k].cost || 0, components: raw[k].components || [] }; });
  _itemConstCache = { byName, raw };
  return _itemConstCache;
}
async function expectedGpm(player, heroName) {
  const ids = await heroNameToIdMap();
  const bench = await heroBench(ids[String(heroName || '').toLowerCase()]);
  const curve = bench && bench.gold_per_min;
  if (!curve || !curve.length) return null;
  const ranks = await playerRanks(player, CHALLENGE_CALIBRATED.gold_per_min);
  return benchValueAt(curve, ranks.length >= 15 ? Math.min(0.95, Math.max(0.05, quantileOf(ranks, 0.5))) : 0.5);
}
// Skriver om "(senast minut X)" i varje spelares sektion med beraknade minuter.
// Faller tillbaka pa AI:ns minut for rader som inte kan raknas (okant item/hjalte).
async function retimeItemTips(itemsText, draft, players) {
  if (!itemsText) return itemsText;
  const consts = await itemConstants();
  const parts = itemsText.split(/^(?=##\s+)/m);
  const out = [];
  for (const part of parts) {
    const head = part.match(/^##\s+(.+)$/m);
    const alias = head && Object.keys(draft || {}).find(a => a.toLowerCase() === head[1].trim().toLowerCase());
    const gpm = alias ? await expectedGpm(players.find(p => p.name === alias), draft[alias]).catch(() => null) : null;
    if (!gpm) { out.push(part); continue; }
    let cum = 0, last = 0;
    const seen = [];
    const fixed = part.replace(/\*\*([^*]+)\*\*([^\n]*?)\(senast minut (\d+)\)/g, (all, name, mid, aiMin) => {
      // "Vanguard → Crimson Guard" -> slutitemet; "Phase Boots eller Boots of Travel" -> billigaste
      // alternativet; "Eul's Scepter" -> "Eul's Scepter of Divinity" (prefix nar exakt namn saknas)
      const find = n => { n = n.trim().toLowerCase().replace(/[.:]+$/, ''); if (!n) return null;
        if (consts.byName[n]) return consts.byName[n];
        const k = Object.keys(consts.byName).find(x => x.startsWith(n + ' ') || x.startsWith(n + "'")); return k ? consts.byName[k] : null; };
      const finalPart = name.split(/\s*(?:→|->|=>)\s*/).pop();
      const it = finalPart.split(/\s*\/\s*|\s+eller\s+|\s+or\s+/i).map(find).filter(x => x && x.cost).sort((x, y) => x.cost - y.cost)[0];
      let minute;
      if (it && it.cost) {
        // Uppgradering av ett tidigare item i planen (t.ex. Vanguard -> Crimson): dra av det redan kopta
        const owned = seen.filter(s => it.components.includes(s.key)).reduce((a, s) => a + s.cost, 0);
        cum += Math.max(it.cost - owned, 0);
        seen.push(it);
        minute = Math.round((cum + ITEM_OVERHEAD) / (gpm * ITEM_EARLY_FACTOR));
      } else minute = parseInt(aiMin, 10);
      minute = Math.max(minute, last + 1);
      last = minute;
      return '**' + name + '**' + mid + '(senast minut ' + minute + ')';
    });
    out.push(fixed);
  }
  return out.join('');
}
function parsePlayerItemTimings(itemsText, alias) {
  if (!itemsText) return [];
  const sections = itemsText.split(/^##\s+/m).slice(1);
  for (const section of sections) {
    const firstLine = section.split('\n')[0].trim();
    if (firstLine.toLowerCase() === alias.toLowerCase()) {
      const timings = [];
      // [^\n]*? (icke-girigt, valfri text pa raden) i stallet for [^\n(]* sa att
      // en motivering som sjalv innehaller parenteser inte tyst faller bort ur
      // parsningen — anta aldrig att AI-texten alltid ar perfekt formaterad.
      const re = /\*\*([^*]+)\*\*([^\n]*?)\(senast minut (\d+)\)/gi;
      let m;
      while ((m = re.exec(section))) {
        timings.push({ item: m[1].trim(), minute: parseInt(m[3], 10), why: m[2].replace(/^[\s\-–—:]+/, '').trim() });
      }
      return timings;
    }
  }
  return [];
}
function ownedItemKeys(gsiItems) {
  const owned = new Set();
  Object.keys(gsiItems || {}).forEach(slot => {
    const it = gsiItems[slot];
    if (it && it.name && it.name !== 'empty') owned.add(String(it.name).replace(/^item_/, ''));
  });
  return owned;
}
// NASTA ITEM VID DOD (2027-01-02): planen visas i borjan och gloms sedan — nar spelaren ar dod finns tid att lasa.
// Hogst var tredje minut per spelare. Hoppar over det som redan ar inbyggt i ett storre item, grundskor nar
// spelaren har andra skor, och billiga lane-item som ar mer an 10 min forsenade (oftast salda).
const DEATH_TIP_MS = 3 * 60 * 1000;
const BASE_BOOTS = ['power_treads', 'phase_boots', 'arcane_boots', 'tranquil_boots'];
const ALL_BOOTS = BASE_BOOTS.concat(['travel_boots', 'travel_boots_2', 'guardian_greaves', 'boots_of_bearing']);
function nextPlanItem(timings, ownedKeys, clockSeconds, nameMap, rawItems) {
  const have = new Set();
  const add = k => { if (!k || have.has(k)) return; have.add(k); ((rawItems[k] || {}).components || []).forEach(add); };
  ownedKeys.forEach(add);
  return timings.find(t => {
    const key = nameMap[t.item.toLowerCase()];
    if (!key || have.has(key)) return false;
    if (BASE_BOOTS.includes(key) && ALL_BOOTS.some(b => ownedKeys.has(b))) return false;
    const cost = (rawItems[key] || {}).cost;
    return !(cost && cost < 1000 && clockSeconds / 60 > t.minute + 10);
  }) || null;
}
// Paminnelsen ska komma i FORVAG, inte pa sjalva deadline-minuten — spelaren
// behover marginal for att hinna spara guld och kopa itemet innan "senast minut
// X". Fyrar darfor ITEM_REMINDER_LEAD_MIN minuter fore den utsatta minuten.
const ITEM_REMINDER_LEAD_MIN = 4;
function dueReminders(timings, ownedKeys, clockSeconds, nameMap, remindedSet, matchId, alias) {
  const clockMinutes = clockSeconds / 60;
  const due = [];
  timings.forEach(t => {
    const key = nameMap[t.item.toLowerCase()];
    if (!key) return; // okant itemnamn i OpenDota-mappningen, hoppa over tyst
    const dedupKey = matchId + '|' + alias + '|' + t.item;
    if (remindedSet.has(dedupKey)) return;
    if (ownedKeys.has(key)) return; // redan kopt
    if (clockMinutes < t.minute - ITEM_REMINDER_LEAD_MIN) return; // inte dags an (fyrar 4 min fore deadline)
    due.push(t);
    remindedSet.add(dedupKey);
  });
  return due;
}

// Genererar itemtips for en match mot kanda fiendehjaltar och sparar dem.
// Delas av CM-flodet (STRATEGY_TIME med draft-data) och All Pick-flodet
// (/api/overlay-capture, dar fienderna lases fran en topbar-screenshot).
// Lasning mot dubbelgenerering per match (tva samtidiga matcher far generera parallellt)
// Behaller bara "## alias"-sektioner for vara egna spelare. Hande 2026-12-17:
// AI:n skrev aven itemtips for fiendehjaltarna (## Wraith King osv).
function keepOwnItemSections(text, draft) {
  const own = new Set(Object.keys(draft || {}).map(a => a.toLowerCase()));
  if (!text || !own.size) return text;
  const parts = String(text).split(/^(?=## )/m);
  const kept = parts.filter(s => !/^## /.test(s) || own.has(s.slice(3).split('\n')[0].trim().toLowerCase()));
  if (kept.length !== parts.length) console.log('[GSI] Itemtips: tog bort ' + (parts.length - kept.length) + ' sektion(er) for icke-spelare');
  return kept.join('').trim();
}

async function generateItemTipsForMatch(matchId, enemyHeroes, partial = false) {
  if (!matchId) return false;
  if (gsiM(matchId).itemsGenerating) return null; // null = redan pagaende/gjort, inget fel
  gsiM(matchId).itemsGenerating = true;
  try {
    const matches = await readMatches();
    const match = matches.find(m => m.id === matchId);
    if (!match) return false;
    if (match.items) return null; // redan genererat (t.ex. fran en lagkamrats bild)
    if (!(match.currentStrategy || match.strategy || '').trim()) {
      // Sant hant 2026-07-18: en match sparad utan fardig strategitext (AI-svaret
      // klipptes av innan strategidelen, se TODO.md) gav ett forvirrat AI-svar
      // nar itemtips genererades mot en tom prompt-sektion. Hoppa over istallet
      // for att skicka ett garanterat daligt anrop OCH permanent lasa match.items
      // (som annars aldrig kan genereras om) med skrapsvaret.
      console.log('[GSI] Hoppar over itemtips-generering for match', match.id, '— saknar strategitext');
      return false;
    }

    const prompt = 'Du ar en Dota 2 item-expert. Vi har precis genererat en draft-strategi och ska nu mota dessa motstandare.\n\n'
      + 'VAR DRAFT-STRATEGI:\n' + (match.currentStrategy || match.strategy || '') + '\n\n'
      + 'MOTSTANDARNA SPELAR:\n' + enemyHeroes.join(', ') + '\n'
      + (partial ? 'OBS: Bara ' + enemyHeroes.length + ' av 5 fiendehjaltar kunde lasas av. Resten ar OKANDA. Dra ALDRIG slutsatser om vad fiendelaget SAKNAR (skriv aldrig t.ex. "de har ingen silence" eller "ingen magisk burst") — ge bara tips som haller aven om de okanda hjaltarna visar sig vara vad som helst.\n' : '')
      + '\n'
      + 'VARA SPELARE (skriv en rubrik for VAR OCH EN av dessa och INGA andra — aldrig rubriker for motstandarnas hjaltar): '
      + Object.entries(match.currentDraft || match.draft || {}).map(([a, h]) => a + ' (' + h + ')').join(', ') + '\n'
      + 'Ge konkreta itemtips per spelare i vart lag. Fokusera pa 3-5 nyckelitems per spelare som ar extra viktiga MOT just dessa motstandare.\n\n'
      + 'FORMAT: For varje spelare, skriv en rubrik pa egen rad exakt som "## [SPELARNAMN]" (spelarens alias rakt av, inget annat pa den raden), sedan hjaltens namn pa egen rad, sedan varje item pa egen rad som "**Itemnamn** - kort motivering (senast minut X)" dar X ar en REALISTISK match-minut for en vanlig pub-match pa var niva (inte proffstempo) — tank pa att supports och offlaners far mindre farm an en carry. Minuten visas inte for spelaren, den styr bara nar en paminnelse kommer. Avsluta varje spelare med en "Prioritet:"-rad. Ingen markdown-tabell, inga | tecken. Anvand svenska. Var specifik.';

    match.enemies = enemyHeroes;
    match.items = keepOwnItemSections(await callClaude(prompt, 2000), match.currentDraft || match.draft || {});
    try { match.items = await retimeItemTips(match.items, match.currentDraft || match.draft || {}, await readPlayers()); }
    catch (e) { console.error('[GSI] Kunde inte rakna om itemtider (behaller AI:ns):', e.message); }
    await writeMatches(matches);
    // Hela planen till varje spelare direkt — paminnelserna under matchen ar bara komplement
    try {
      const planPlayers = await readPlayers();
      Object.keys(match.currentDraft || match.draft || {}).forEach(alias => {
        const plan = playerItemPlan(match.items, alias);
        if (!plan.items.length || !tipsEnabled(planPlayers.find(x => x.name === alias), 'itemTipsEnabled')) return;
        pushOverlay(alias, 'itemtips', 'Din itemplan',
          'Mot ' + enemyHeroes.join(', ') + (partial ? ' (alla fiender kunde inte lasas av)' : '') + ':\n'
          + plan.items.join(' → ') + (plan.prio ? '\n' + plan.prio : ''), 30000);
      });
    } catch (e) { console.error('[GSI] Itemplan-notis fel:', e.message); }
    // Nollstall reminder-cachen sa itemtips genererade MITT I en match plockas
    // upp av paminnelselogiken (annars ligger en tom parsning kvar for aliaset)
    gsiM(matchId).itemTimings = {};
    console.log('[GSI] Itemtips auto-genererade for match', match.id);
    return true;
  } finally { gsiM(matchId).itemsGenerating = false; }
}

// Dota GSI-endpoint: auto-genererar itemtips, foreslar ersattare live under draften,
// och paminner varje spelare individuellt om sina egna itemtips i realtid under matchen.
// .cfg-filen i Dota 2:s gamestate_integration-mapp pekar hit med matchande auth-token.
// OVERIFIERAT MOT LIVE-PAYLOAD (kan inte testas pa denna dator, se TODO.md) — loggar radata
// sa faltnamnen kan bekraftas nasta gang nagon spelar en pubmatch.
// ── FLERA MATCHER SAMTIDIGT (2026-12-13) ─────────────────────────────────────────
// Forr fanns EN aktiv match (liveMatchId) som allt i GSI-flodet siktade pa. Pa LAN:et kan
// tva gang spela samtidigt (eller en strat for nasta gang goras medan en match pagar), sa
// varje spelare kopplas nu till SIN match: den senaste strategin (< 4 h) dar spelaren
// finns i draften. Fran STRATEGY_TIME (hjaltarna lasta) lases kopplingen till Dota-matchen
// + laget, sa en strat som skapas for nasta gang inte kan kapa en pagaende match — och
// tva av vara gang som mots i samma Dota-match (olika lag) halls isar.
// Allt tillstand nedan ar nycklat per Playbook-match i stallet for globalt.
const GSI_LOCK_STATES = /STRATEGY_TIME|TEAM_SHOWCASE|WAIT_FOR_MAP_TO_LOAD|PRE_GAME|GAME_IN_PROGRESS|POST_GAME/;
const gsiBinding = {};   // dotaMatchId:lag -> Playbook-match-id (last fran STRATEGY_TIME)
const gsiAliasMatch = {}; // alias -> senast upplosta Playbook-match-id (for capture-endpoints utan GSI-data)
function matchIncludesAlias(m, alias) { return alias in (m.currentDraft || m.draft || {}); }
async function resolveLiveMatch(alias, dotaMatchId, team, state) {
  if (!alias) return null;
  const key = (dotaMatchId && dotaMatchId !== '0' && team) ? dotaMatchId + ':' + team : null;
  if (key && gsiBinding[key]) { gsiAliasMatch[alias] = gsiBinding[key]; return gsiBinding[key]; }
  const now = Date.now();
  const cand = (await readMatches())
    .filter(m => m.createdAt && m.mode !== 'auto' && now - new Date(m.createdAt).getTime() < 4 * 60 * 60 * 1000 && matchIncludesAlias(m, alias))
    .sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt))[0];
  // Redan lankad till en ANNAN Dota-match -> spelaren spelar nagot utan strat nu
  // (pendingOpenDotaId: fardigspelad men OpenDota ar sen — annars kapas straten nar nagon tittar pa en annan match, 2027-01-02)
  const candOd = cand && (cand.openDotaMatchId || cand.pendingOpenDotaId);
  if (!cand || (candOd && dotaMatchId && dotaMatchId !== '0' && String(candOd) !== String(dotaMatchId))) return null;
  if (key && GSI_LOCK_STATES.test(state || '')) {
    gsiBinding[key] = cand.id;
    console.log('[GSI] Dota-match ' + key + ' kopplad till ' + cand.id + ' (' + (cand.name || '') + ') via ' + alias);
  }
  gsiAliasMatch[alias] = cand.id;
  return cand.id;
}
const gsiMatchState = {}; // Playbook-match-id -> per-match-tillstand (se gsiM)
function gsiM(matchId) {
  return gsiMatchState[matchId] || (gsiMatchState[matchId] = {
    lastState: null,
    seenUnavailable: new Set(), // bannade/tagna hjaltar sedan hjaltevalet borjade
    banLastReq: 0,
    capture: { done: false, byAlias: {} },
    accum: { bySide: {} },
    pregameAt: 0,
    itemTimings: {}, // alias -> parsade item-timings
    deathTipAt: {}, // alias -> nar nasta item senast visades
    reservPushed: {},
    itemsGenerating: false
  });
}
let gsiLastItemCheck = {}; // alias -> timestamp, throttlar JSONBin-lasningar under matchen

// ── MATCHENS PRISER (GSI, 2026-12-13) ───────────────────────────────────────────────
// Samlas in fran varje spelares egen GSI under GAME_IN_PROGRESS (bara spelare med GSI
// igang raknas). Faltet i payloaden verifierat mot riktig GSI-dump 2026-12-12 (hero.xpos/
// ypos/alive/health_percent/stunned/hexed/silenced, player.gold/commands_issued/
// gold_from_hero_kills/gold_from_creep_kills). Ligger i minnet tills matchen tar slut
// (en omstart mitt i en match nollstaller den matchens priser). Vid POST_GAME vantar
// vi in alla spelares sista tick, sparar match.gsiAwards och pushar priserna till overlayn.
const gsiAwardStats = {}; // Playbook-match-id -> alias -> rakneverk
const gsiAwardsDone = new Set();
const MAP_WIDTH_UNITS = 16000; // ungefarlig kartbredd i Dota-enheter (for "kartbredder")
function trackAwardStats(matchId, alias, body) {
  const h = body.hero || {}, p = body.player || {}, clock = (body.map && body.map.clock_time) || 0;
  const all = gsiAwardStats[matchId] || (gsiAwardStats[matchId] = {});
  const s = all[alias] || (all[alias] = { dist: 0, enemySide: 0, alive: 0, dead: 0, disabled: 0, nearDeath: 0, low: false,
    maxGold: 0, heroGold: 0, creepGold: 0, commands: 0, clock: 0, lastClock: null, lastX: null, lastY: null });
  const dt = s.lastClock == null ? 0 : Math.max(0, Math.min(5, clock - s.lastClock)); // klockan star still vid paus
  s.lastClock = clock; s.clock = Math.max(s.clock, clock);
  if (h.alive === false) { s.dead += dt; s.low = false; s.lastX = null; }
  else if (h.alive === true) {
    s.alive += dt;
    if (typeof h.xpos === 'number' && typeof h.ypos === 'number') {
      // Hopp > 1500 enheter mellan tva tick = TP/respawn, inte springande
      if (s.lastX != null) { const d = Math.hypot(h.xpos - s.lastX, h.ypos - s.lastY); if (d <= 1500) s.dist += d; }
      s.lastX = h.xpos; s.lastY = h.ypos;
      const enemyHalf = p.team_name === 'radiant' ? (h.xpos + h.ypos > 0) : (h.xpos + h.ypos < 0); // Radiant-basen nere till vanster
      if (enemyHalf) s.enemySide += dt;
    }
    if (h.stunned || h.hexed || h.silenced) s.disabled += dt;
    if (typeof h.health_percent === 'number') {
      if (h.health_percent > 0 && h.health_percent < 10) s.low = true;
      else if (s.low && h.health_percent >= 30) { s.nearDeath++; s.low = false; } // overlevde (dor man nollstalls low ovan)
    }
  }
  if (typeof p.gold === 'number') s.maxGold = Math.max(s.maxGold, p.gold);
  if (typeof p.gold_from_hero_kills === 'number') s.heroGold = p.gold_from_hero_kills;
  if (typeof p.gold_from_creep_kills === 'number') s.creepGold = p.gold_from_creep_kills;
  if (typeof p.commands_issued === 'number') s.commands = p.commands_issued;
}
const fmtNum = v => String(v).replace('.', ',');
const fmtMinSec = v => Math.floor(v / 60) + ' min ' + Math.round(v % 60) + ' s';
const GSI_AWARDS = [
  { id: 'resa', title: 'Resemästaren', val: s => s.dist / MAP_WIDTH_UNITS, min: 0.5, fmt: v => fmtNum(v.toFixed(1)) + ' kartbredder sprungna' },
  { id: 'fiendeland', title: 'Fiendeland', val: s => s.alive > 60 ? s.enemySide / s.alive : 0, min: 0.01, fmt: v => Math.round(v * 100) + ' % av tiden på fiendens halva' },
  { id: 'naradoden', title: 'Nära döden', val: s => s.nearDeath, min: 1, fmt: v => v + (v === 1 ? ' gång' : ' gånger') + ' under 10 % HP — och överlevde' },
  { id: 'spoket', title: 'Spöket', val: s => s.dead, min: 1, fmt: v => fmtMinSec(v) + ' som död' },
  { id: 'fastlast', title: 'Mest fastlåst', val: s => s.disabled, min: 1, fmt: v => Math.round(v) + ' s stunnad, hexad eller tystad' },
  { id: 'snalvarg', title: 'Snålvarg', val: s => s.maxGold, min: 1, fmt: v => v + ' guld på fickan som mest — köp något!' },
  { id: 'jagaren', title: 'Jägaren', val: s => (s.heroGold + s.creepGold) ? s.heroGold / (s.heroGold + s.creepGold) : 0, min: 0.01, fmt: v => Math.round(v * 100) + ' % av guldet från hjältekills' },
  { id: 'klick', title: 'Klickmaskinen', val: s => s.clock > 120 ? s.commands / (s.clock / 60) : 0, min: 1, fmt: v => Math.round(v) + ' kommandon per minut' }
];
function computeGsiAwards(statsByAlias) {
  const aliases = Object.keys(statsByAlias || {});
  const awards = [];
  GSI_AWARDS.forEach(a => {
    let best = null;
    aliases.forEach(al => { const v = a.val(statsByAlias[al]); if (v >= a.min && (!best || v > best.v)) best = { alias: al, v }; });
    if (best) awards.push({ id: a.id, title: a.title, alias: best.alias, value: Math.round(best.v * 1000) / 1000, text: a.fmt(best.v) });
  });
  return awards;
}
// Kors en gang per match, ~45 s efter forsta POST_GAME sa alla spelares sista tick hunnit in
async function finalizeGsiAwards(matchId) {
  if (gsiAwardsDone.has(matchId)) return;
  gsiAwardsDone.add(matchId);
  await new Promise(r => setTimeout(r, 45000));
  const stats = gsiAwardStats[matchId];
  if (!stats || !Object.keys(stats).length) return;
  const awards = computeGsiAwards(stats);
  const summary = {};
  Object.entries(stats).forEach(([al, s]) => { summary[al] = { dist: Math.round(s.dist), enemySide: Math.round(s.enemySide), alive: Math.round(s.alive),
    dead: Math.round(s.dead), disabled: Math.round(s.disabled), nearDeath: s.nearDeath, maxGold: s.maxGold, heroGold: s.heroGold, creepGold: s.creepGold, commands: s.commands, clock: s.clock }; });
  const matches = await readMatches();
  const match = matches.find(m => m.id === matchId);
  if (!match) return;
  match.gsiAwards = { awards, stats: summary, players: Object.keys(stats), at: new Date().toISOString() };
  await writeMatches(matches);
  delete gsiAwardStats[matchId];
  console.log('[Priser] ' + matchId + ': ' + awards.map(a => a.title + ' ' + a.alias).join(', '));
  if (!awards.length) return;
  const txt = awards.map(a => a.title + ': ' + a.alias + ' (' + a.text + ')').join('\n');
  const players = await readPlayers();
  // Overlay-notisen avstangd 2026-12-19 (Oskar: ingen nytta an). Priserna sparas fortfarande pa matchen.
  const AWARDS_NOTICE = false;
  if (AWARDS_NOTICE) Object.keys(stats).forEach(al => { if (tipsEnabled(players.find(x => x.name === al), 'challengeTipsEnabled')) pushOverlay(al, 'awards', 'Matchens priser', txt, 30000); });
}
let gsiRemindedItems = new Set(); // matchId|alias|itemnamn
let gsiRemindedChallenges = new Set(); // matchId|alias|start resp. matchId|alias|15min
let gsiDuelStats = {}; // alias -> senaste GSI-varden {heroId, clock, kills, ...,at} for duellens lagesrapporter
let gsiDuelReported = new Set(); // matchId|checkpoint
// LIVE-HUD (2026-12-19): en liten rad i overlayn med utmaningens och duellens lage, hela matchen.
// Raknas i GSI-handlern (max var 5:e s per spelare) och skickas med varje overlay-poll.
let gsiHud = {}; // alias -> { at, matchId, ch, duel }
let gsiSeenAt = {}; // alias -> senaste GSI-anrop (Dota igang)
const HUD_MIN_INTERVAL_MS = 5000, HUD_STALE_MS = 60000;
function hudRow(s) {
  return { duration: s.clock, kills: s.kills, deaths: s.deaths, assists: s.assists, last_hits: s.last_hits, denies: s.denies, gold_per_min: s.gpm, xp_per_min: s.xpm };
}
async function updateHud(alias, match) {
  const s = gsiDuelStats[alias];
  const prev = gsiHud[alias];
  if (!s || !match) return;
  if (prev && prev.matchId === match.id && Date.now() - prev.at < HUD_MIN_INTERVAL_MS) return;
  const hud = { at: Date.now(), matchId: match.id, min: Math.floor((s.clock || 0) / 60), ch: null, duel: null };
  // Utmaningen: vantat slutvarde i nuvarande takt (tillvaxtkurvan) mot nasta niva
  const ch = Array.isArray(match.challenges) && match.challenges.find(c => c.alias === alias);
  const def = ch && CHALLENGE_CALIBRATED[ch.metric];
  if (ch && def && (def.base ? ['kills', 'deaths', 'assists', 'last_hits', 'denies'].includes(def.base) : true) && Array.isArray(ch.levels) && ch.levels.length) {
    if (s.clock > 180) {
      const v = rateFromRow(def, hudRow(s));
      const g = s.clock >= 300 ? duelGrowthAt(ch.metric, s.clock / 60) : 1;
      const proj = roundRate(def, v / (g > 0 ? g : 1));
      const low = ch.op === '<=' || def.lowerBetter;
      let level = 0;
      ch.levels.forEach((lv, i) => { if (low ? proj <= lv : proj >= lv) level = i + 1; });
      const next = level >= ch.levels.length ? null : ch.levels[level];
      hud.ch = { v: fmtDuel(proj), target: next == null ? '✓' : (low ? '≤' : '') + fmtDuel(next), level, max: ch.levels.length, low, n: proj };
    } else hud.ch = { v: '–', target: ((ch.op === '<=' || def.lowerBetter) ? '≤' : '') + fmtDuel(ch.levels[0]), level: 0, max: ch.levels.length, low: ch.op === '<=' || !!def.lowerBetter };
  } else if (ch) hud.ch = { later: true }; // matt som GSI inte ser (t.ex. hjalteskada) — avgors efter matchen
  // Duellen: score = procentenheter over den egna normala nivan (samma som lagesrapporterna)
  const d = matchDuels(match).find(x => x.a === alias || x.b === alias);
  if (d && s.clock > 180) {
    const fresh = x => x && Date.now() - x.at < 90000;
    const me = await duelScoreLive(d, alias, s).catch(() => null);
    if (me) {
      if (d.shadow || !d.b) hud.duel = { shadow: true, me: me.score };
      else {
        const other = d.a === alias ? d.b : d.a;
        const os = fresh(gsiDuelStats[other]) ? await duelScoreLive(d, other, gsiDuelStats[other]).catch(() => null) : null;
        hud.duel = { other, me: me.score, them: os ? os.score : null };
      }
    }
  } else if (d) hud.duel = { other: d.shadow || !d.b ? null : (d.a === alias ? d.b : d.a), shadow: !!(d.shadow || !d.b), me: null, them: null };
  gsiHud[alias] = hud;
  recordLiveSample(alias, match, hud, s);
}
function currentHud(alias) {
  const h = gsiHud[alias];
  if (h && Date.now() - h.at < HUD_STALE_MS) return h;
  // Dota igang (GSI har 30 s heartbeat) men ingen pagaende match: bara pricken, sa man ser att allt lever
  return gsiSeenAt[alias] && Date.now() - gsiSeenAt[alias] < 75000 ? { idle: true } : null;
}
// ── LIVESIDAN /live (2026-12-30) ─────────────────────────────────────────────────────
// For den som inte spelar: stallning, dueller och utmaningar medan matchen pagar. Bygger pa
// samma GSI-ticks och samma berakningar som overlayns live-rad (updateHud/duelScoreLive).
// Bara minne: en omstart mitt i matchen tappar kurvorna, aktuella varden ar tillbaka vid nasta tick.
// GSI visar bara vara egna spelare — om motstandarna finns bara lagets kills (map.radiant_score/dire_score).
const gsiLive = {}; // Playbook-match-id -> { mid, team, at, clock, state, us, them, kills, players, duels }
const LIVE_SAMPLE_S = 30; // en punkt per halv matchminut i duellkurvorna
function trackLive(matchId, alias, dotaMid, team, body) {
  const map = body.map || {}, p = body.player || {}, h = body.hero || {}, now = Date.now();
  if (team !== 'radiant' && team !== 'dire') return;
  let L = gsiLive[matchId];
  const mid = dotaMid && dotaMid !== '0' ? dotaMid : null;
  if (L && mid && L.mid && mid !== L.mid) {
    if (now - L.at < 60000) return; // nagon spelar en annan Dota-match — lat inte den blandas in
    L = null; // omstart av matchen med samma strat
  }
  if (!L) {
    Object.keys(gsiLive).forEach(id => { if (now - gsiLive[id].at > 6 * 60 * 60 * 1000) delete gsiLive[id]; });
    L = gsiLive[matchId] = { mid, team, clock: 0, us: null, them: null, kills: [], players: {}, duels: {} };
  }
  if (mid) L.mid = mid;
  L.at = now; L.team = team; L.state = map.game_state || null; L.paused = !!map.paused;
  L.clock = map.clock_time || 0;
  if (map.win_team === 'radiant' || map.win_team === 'dire') L.winTeam = map.win_team;
  const us = map[team + '_score'], them = map[(team === 'radiant' ? 'dire' : 'radiant') + '_score'];
  if (typeof us === 'number' && typeof them === 'number' && (L.us == null || us + them > L.us + L.them)) {
    L.us = us; L.them = them;
    L.kills.push([Math.max(0, L.clock), us, them]);
  }
  if (!h.id || h.id < 0) return;
  const items = [];
  for (let i = 0; i < 6; i++) {
    const n = body.items && body.items['slot' + i] && body.items['slot' + i].name;
    if (n && n !== 'empty' && !/^item_recipe/.test(n)) items.push(n.replace(/^item_/, ''));
  }
  L.players[alias] = { at: now, heroId: h.id, heroName: h.name || null, clock: L.clock, kills: p.kills || 0, deaths: p.deaths || 0, assists: p.assists || 0,
    last_hits: p.last_hits || 0, denies: p.denies || 0, gpm: p.gpm || 0, xpm: p.xpm || 0,
    level: h.level || 0, alive: h.alive !== false, respawn: h.respawn_seconds || 0, hp: typeof h.health_percent === 'number' ? h.health_percent : null, items };
}
// Anropas av updateHud (var 5:e s per spelare): sparar projektionen och duellkurvan
function recordLiveSample(alias, match, hud, s) {
  const L = gsiLive[match.id];
  const P = L && L.players[alias];
  if (!P || Math.abs(P.clock - s.clock) > 30) return; // ticken kom fran en annan Dota-match (se trackLive)
  L.lastCh = L.lastCh || {};
  if (hud.ch) L.lastCh[alias] = hud.ch;
  matchDuels(match).forEach((d, i) => {
    if (d.a !== alias || !hud.duel || hud.duel.me == null || (!hud.duel.shadow && hud.duel.them == null)) return;
    const arr = L.duels[i] || (L.duels[i] = []);
    if (arr.length && s.clock - arr[arr.length - 1][0] < LIVE_SAMPLE_S) return;
    arr.push([s.clock, hud.duel.me, hud.duel.shadow ? null : hud.duel.them]);
  });
}
// ── KILL STREAKS TILL CASTERN (laneight, 2027-01-01) ─────────────────────────────────
// GSI visar bara den egna spelarens kill_streak. Castern kors pa EN dator, sa den hamtar
// allas harifran. Bara truppens spelare kommer med (alias via Steam-konto). Ingen strat kravs.
// Bara minne. Id:t ar tidsbaserat sa att det fortsatter oka aven efter en omstart.
const gsiStreak = {}; // alias -> senast sedda kill_streak
let streakEvents = [], streakLastId = 0; // { id, alias, matchId, streak, rose, clock }
// Vilken Dota-match varje spelare ar i just nu, sa castern for en match inte hors i en annan
const gsiDotaMatch = {}; // alias -> { id, at }
function dotaMatchOf(alias) {
  const g = gsiDotaMatch[alias];
  return g && Date.now() - g.at < 75000 ? g.id : '';
}
function trackStreak(alias, body) {
  const matchId = body.map && body.map.matchid && String(body.map.matchid) !== '0' ? String(body.map.matchid) : '';
  gsiDotaMatch[alias] = { id: matchId, at: Date.now() };
  const now = body.player && body.player.kill_streak;
  if (typeof now !== 'number' || !body.map || body.map.game_state !== 'DOTA_GAMERULES_STATE_GAME_IN_PROGRESS') return;
  const prev = gsiStreak[alias];
  gsiStreak[alias] = now;
  if (prev === undefined || now <= prev) return; // forsta tecknet efter omstart raknas inte som nya kills
  streakLastId = Math.max(streakLastId + 1, Date.now());
  streakEvents.push({ id: streakLastId, alias, matchId, streak: now, rose: now - prev, clock: body.map.clock_time || 0 });
  if (streakEvents.length > 50) streakEvents.shift();
}
app.get('/api/streaks', (req, res) => {
  const after = Number(req.query.after) || 0;
  res.json({ lastId: streakLastId, events: streakEvents.filter(e => e.id > after),
    players: Object.keys(gsiSeenAt).filter(a => Date.now() - gsiSeenAt[a] < 75000),
    listeners: casterListeners.size,
    casterLog: Object.fromEntries(Object.entries(casterLogs).map(([id, l]) => [id, l.length])) });
});
// ── CASTERN I HORLURARNA (/lyssna) ───────────────────────────────────────────────────
// Castern laddar upp varje ljud, lyssnarna far ett id via SSE och hamtar det. Bara minne, de
// senaste ljuden. Inget laddas upp nar ingen lyssnar (listeners ovan).
const casterListeners = new Set();
const casterAudio = new Map(); // id -> mp3
let casterAudioId = 0;
app.get('/api/caster-stream', (req, res) => {
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', 'X-Accel-Buffering': 'no' });
  res.write(':\n\n');
  res.casterAlias = String(req.query.me || ''); // "Jag ar" fran Nu-sidan, tomt = hor allt
  casterListeners.add(res);
  const beat = setInterval(() => res.write(':\n\n'), 20000); // haller anslutningen oppen genom proxyn
  res.on('close', () => { clearInterval(beat); casterListeners.delete(res); });
});
app.post('/api/caster-audio', express.raw({ type: 'audio/mpeg', limit: '2mb' }), (req, res) => {
  if (!Buffer.isBuffer(req.body) || !req.body.length) return res.status(400).json({ error: 'audio/mpeg kravs' });
  casterAudioId = Math.max(casterAudioId + 1, Date.now());
  casterAudio.set(String(casterAudioId), req.body);
  if (casterAudio.size > 12) casterAudio.delete(casterAudio.keys().next().value);
  // Den som sjalv spelar en annan Dota-match ska inte hora den har castern
  const match = String(req.query.match || '');
  for (const l of casterListeners) {
    const own = dotaMatchOf(l.casterAlias);
    if (match && own && own !== match) continue;
    l.write('data: {"id":"' + casterAudioId + '"}\n\n');
  }
  res.json({ listeners: casterListeners.size });
});
app.get('/api/caster-audio/:id', (req, res) => {
  const mp3 = casterAudio.get(req.params.id);
  if (!mp3) return res.status(404).end();
  res.set('Cache-Control', 'no-store').type('audio/mpeg').send(mp3);
});

// Vad castern sagt, per Dota-match. Bara minne: castern ser i casterLog ovan vad som saknas
// (t.ex. efter en omstart) och skickar da om hela matchen fran sin egen fil.
const casterLogs = {}; // dotaMatchId -> rader, se caster-recap.js
app.post('/api/caster-log', (req, res) => {
  const id = String(req.body.matchId || ''), entries = cleanCasterLog(req.body.entries);
  if (!/^\d{5,15}$/.test(id) || !entries) return res.status(400).json({ error: 'matchId och entries kravs' });
  casterLogs[id] = entries;
  const ids = Object.keys(casterLogs).sort((a, b) => a - b); // Dotas matchid okar, sa aldst forst
  ids.slice(0, -15).forEach(old => delete casterLogs[old]);
  res.json({ ok: true, count: entries.length });
});
app.get('/api/caster-log/:odId', (req, res) => res.json(casterLogs[req.params.odId] || []));

app.get('/api/live', async (req, res) => {
  try {
    const now = Date.now(), all = await readMatches();
    // Stabil ordning (nyaste strat forst) sa sidan inte hoppar mellan tva samtidiga matcher
    const live = all.filter(m => gsiLive[m.id] && now - gsiLive[m.id].at < 3 * 60 * 60 * 1000)
      .sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
    const match = all.find(m => m.id === req.query.id) || live.find(m => now - gsiLive[m.id].at < 5 * 60 * 1000)
      || all.find(m => m.id === liveMatchId) || live[0] || null;
    const out = { now, matches: live.map(m => ({ id: m.id, name: m.name || 'Strat', players: Object.keys(m.currentDraft || m.draft || {}) })), match: null };
    if (!match) return res.json(out);
    const L = gsiLive[match.id] || null, draft = match.currentDraft || match.draft || {};
    const slugByName = {};
    Object.entries(await heroInternalNameMap().catch(() => ({}))).forEach(([k, v]) => { slugByName[v.toLowerCase()] = k; });
    const players = Object.keys(draft).map(al => {
      const s = L && L.players[al];
      const ch = (match.challenges || []).find(c => c.alias === al), def = ch && CHALLENGE_CALIBRATED[ch.metric];
      const internal = (s && s.heroName) || slugByName[String(draft[al] || '').toLowerCase()] || '';
      return { alias: al, hero: draft[al], slug: internal.replace('npc_dota_hero_', '') || null, pos: (match.positions && match.positions[al]) || null, live: s || null,
        challenge: ch ? { text: ch.text, label: def ? def.label : null, low: ch.op === '<=' || !!(def && def.lowerBetter), levels: challengeLevels(ch),
          now: (L && L.lastCh && L.lastCh[al]) || null, value: s && def && s.clock > 180 ? roundRate(def, rateFromRow(def, hudRow(s))) : null,
          result: (match.challengeResults || []).find(r => r.alias === al && r.matched) || null } : null };
    }).sort((a, b) => (a.pos || 9) - (b.pos || 9));
    const results = matchDuelResults(match);
    const duels = await Promise.all(matchDuels(match).map(async (d, i) => {
      const def = CHALLENGE_CALIBRATED[d.metric] || {}, who = [d.a, d.b].filter(Boolean), side = {};
      for (const al of who) {
        const sc = L && L.players[al] ? await duelScoreLive(d, al, L.players[al]).catch(() => null) : null;
        if (sc) side[al] = { actual: sc.actual, score: sc.score, normal: d.target && d.target[al] != null ? roundRate(def, d.target[al] * sc.growth) : null };
      }
      const r = results[i];
      return { a: d.a, b: d.b || null, shadow: !!d.shadow, label: def.label || d.metric, low: !!def.lowerBetter, side,
        ready: who.every(al => side[al]), leader: who.every(al => side[al]) ? duelWinner(d, side) : null,
        result: r && r.matched ? r : null, history: (L && L.duels[i]) || [] };
    }));
    out.match = { id: match.id, name: match.name || 'Strat', gameNumber: match.gameNumber || null, result: match.matchResult || match.result || null,
      live: L ? { mid: L.mid || null, at: L.at, state: L.state, paused: L.paused, clock: L.clock, team: L.team, us: L.us, them: L.them, kills: L.kills, won: L.winTeam ? L.winTeam === L.team : null } : null, players, duels };
    res.json(out);
  } catch (e) { res.status(500).json({ error: e.message }); }
});
let gsiTeamBySteamId = {}; // steamid64 -> 'radiant'|'dire', satt av varje GSI-payload; /api/overlay-capture behover veta vilken sida som ar fienden
// capture-request-flodet (All Pick). done galler hela matchen; per spelare
// (byAlias) egen throttle+attempts sa ALLA vara spelare i matchen tillfragas
// parallellt, inte bara en (2026-07-27) — olika skarmar/upplosningar tacker
// varandras osakra slots via bast-per-slot-mergen.
// Bast-per-slot ackumulerat over flera capture-frames, per fiendesida
// (bySide[side] = { slots, since }). Sida-nyckeln hindrar att en spelare pa fel
// lag (blandad scrim) matar in VART lag som "fiender" i samma hink.
const GSI_CAPTURE_MAX_ATTEMPTS = 8; // per spelare; hojt fran 3 (2026-07-26): en osaker slot fladdrade och gav upp for tidigt
// Forsta bilden i PRE_GAME var svart (overgang fran lagpresentationen, 2026-12-12) —
// vanta GSI_CAPTURE_PREGAME_DELAY_MS in i PRE_GAME innan forsta begaran, och fraga
// sedan var GSI_CAPTURE_RETRY_MS (skymd skarm o.d. loser sig ofta pa sekunder).
const GSI_CAPTURE_PREGAME_DELAY_MS = 6000;
const GSI_CAPTURE_RETRY_MS = 12000;
const GSI_CAPTURE_COLLECT_MS = 8000; // deltraff (3-4/5) vantar sa har lange pa fler skarmar innan den genererar; full 5/5 genererar direkt
// RESERV: reservhjalte per spelare (TODO.md). Satt false for att stanga av helt —
// allt som hor till funktionen ar markerat med RESERV (har, index.html och tv.html).
const RESERV_ENABLED = true;
let reservFollowQueue = Promise.resolve();
const reservActualSeen = {}; // matchId:steamid -> senast sedda faktiska hjalte (bara minne, billig spärr per GSI-tick)

// RESERV: GSI:s hero.name ("npc_dota_hero_axe") -> appens hjaltenamn (HEROES i index.html).
// Verifierat 2026-12-12: alla 127 appnamn matchar OpenDotas localized_name normaliserat;
// hjaltar som saknas i appen (t.ex. Bex & Bogg) far OpenDota-namnet.
async function gsiHeroToAppName(internalName) {
  const od = (await heroInternalNameMap())[internalName];
  if (!od) return null;
  const appName = Object.values(appHeroIdToName()).find(n => studioNormHero(n) === studioNormHero(od));
  return appName || od;
}

// RESERV: spelaren valde nagot annat an planen -> folj verkligheten. currentDraft
// uppdateras, en rad appendas till currentStrategy (strategy rors aldrig) och
// spelarens utmaning omgenereras for den nya hjalten.
async function followActualPick(steamid64, actualHero, matchId) {
  const alias = await findAliasBySteamId64(steamid64);
  if (!alias || !matchId) return;
  const matches = await readMatches();
  const match = matches.find(m => m.id === matchId);
  if (!match || match.openDotaMatchId) return;
  // Extra sakerhet: rör bara en farsk match
  if (Date.now() - new Date(match.createdAt).getTime() > 3 * 60 * 60 * 1000) return;
  const planned = match.currentDraft || match.draft || {};
  if (!(alias in planned) || studioNormHero(planned[alias]) === studioNormHero(actualHero)) return;

  const oldHero = planned[alias];
  const isBackup = !!(match.backups && studioNormHero(match.backups[alias]) === studioNormHero(actualHero));
  match.currentDraft = Object.assign({}, planned, { [alias]: actualHero });
  match.currentStrategy = (match.currentStrategy || match.strategy || '')
    + '\n\n---\n### Draftändring under draften\n**' + alias + ': ' + oldHero + ' → ' + actualHero + '**'
    + (isBackup ? ' (planerad reserv)' : ' (eget val, inte i planen)');
  await writeMatches(matches);
  console.log('[RESERV] ' + alias + ' valde ' + actualHero + ' i stallet for ' + oldHero + (isBackup ? ' (reserv)' : ''));
  regenerateChallengeForAlias(match.id, alias, actualHero, isBackup ? 'reserv' : 'eget')
    .catch(e => console.error('[RESERV] Utmaning-regen fel:', e.message))
    .then(() => updateDuelsForHero(match.id, alias));
}

// Ersatt bannlysta/tagna hjaltar for de spelare som paverkas. Delad av bade
// CM-draftflodet (GSI:s draft-objekt, se nedan) och All Pick-ban-OCR:n
// (POST /api/overlay-ban-capture) — bada matar bara in en lista med NYA
// otillgangliga hjaltnamn, gsiSeenUnavailable ar redan uppdaterad av
// anroparen innan detta anrops.
async function applyNewlyUnavailableHeroes(newlyUnavailable, matchId) {
  if (newlyUnavailable.length === 0 || !matchId) return;
  const seenUnavailable = gsiM(matchId).seenUnavailable;
  const matches = await readMatches();
  const match = matches.find(m => m.id === matchId);
  const plannedDraft = match ? (match.currentDraft || match.draft || {}) : {};
  const affected = Object.keys(plannedDraft).filter(alias => newlyUnavailable.includes(plannedDraft[alias]));
  if (!match || affected.length === 0) return;

  const appIdToName = appHeroIdToName();
  const takenThisBatch = new Set(); // undvik att foresla samma ersattare till tva spelare i samma omgang
  const pools = {};
  affected.forEach(alias => {
    const p = (match.players || []).find(pl => pl.name === alias);
    pools[alias] = ((p && p.heroes) || []).map(id => appIdToName[id]).filter(Boolean)
      .filter(h => !seenUnavailable.has(h));
  });

  const bannedList = affected.map(alias => plannedDraft[alias] + ' (' + alias + ')').join(', ');
  const poolList = affected.map(alias => alias + ': ' + (pools[alias].join(', ') || 'Tom pool - valj basta alternativ')).join('\n');

  const replacePrompt = 'Du ar en Dota 2 draft-expert. Ersatt bannlysta/tagna hjaltar sa snabbt som mojligt.\n\n'
    + 'STRATEGI (valj hjaltar som passar denna win condition och spelstil): ' + (match.currentStrategy || match.strategy || '').substring(0, 800) + '\n\n'
    + 'ERSATT: ' + bannedList + '\n'
    + 'POOLER: ' + poolList + '\n'
    + 'EJ VALBARA: ' + [...seenUnavailable].join(', ') + '\n'
    // RESERV: planerad reserv ar forstahandsvalet om den fortfarande ar valbar
    + (RESERV_ENABLED && match.backups ? 'PLANERADE RESERVER (valj dessa i forsta hand om de inte ar EJ VALBARA): ' + affected.filter(a => match.backups[a]).map(a => a + ': ' + match.backups[a]).join(', ') + '\n' : '')
    + '\n'
    + 'Svara ENDAST med ersattningarna, en rad per spelare:\n'
    + '**[SPELARNAMN]: [NY HJALTE]** — en mening om varfor och hur hjalten fyller samma roll i planen.\n'
    + 'Skriv INGET annat — ingen omskriven strategi, ingen inledning.\n\n'
    + 'Anvand svenska.';

  const replaceText = await callClaude(replacePrompt, 500);
  const newDraft = Object.assign({}, plannedDraft);
  const overlayLines = [];
  const swapped = []; // {alias, newHero} — for utmaningsomgenerering efter skrivningen

  affected.forEach(alias => {
    const oldHero = plannedDraft[alias];
    const escaped = alias.replace(/[.*+?^${}()|\[\]\\]/g, '\\$&');
    const regex = new RegExp(escaped + '[^\\n]*?:\\s*([A-Za-z\\- ]+)', 'i');
    const m2 = replaceText.match(regex);
    let newHero = m2 ? m2[1].trim().replace(/\*+/g, '').split(' - ')[0].split('(')[0].trim() : null;

    // Sakerhetsnat: lita aldrig blint pa AI-svaret — om det foreslar nagot
    // som ar bannat/taget/redan valt at nagon annan i denna omgang, fall
    // tillbaka pa forsta lediga hjalte i spelarens egen pool istallet.
    const available = pools[alias].filter(h => !takenThisBatch.has(h));
    if (!newHero || seenUnavailable.has(newHero) || takenThisBatch.has(newHero)) {
      newHero = available[0] || null;
    }
    if (newHero) {
      takenThisBatch.add(newHero);
      newDraft[alias] = newHero;
      const line = oldHero + ' bannad → ' + newHero;
      overlayLines.push(line + ' (' + alias + ')');
      pushOverlay(alias, 'draft-ban', 'Draftändring', line); // varje spelare ser bara sin egen ersattning
      swapped.push({ alias, newHero });
    }
  });

  match.currentStrategy = (match.currentStrategy || match.strategy || '')
    + '\n\n---\n### Draftändring efter bans (' + bannedList + ')\n' + replaceText;
  match.currentDraft = newDraft;
  match.banned = Array.from(new Set((match.banned || []).concat(affected.map(a => plannedDraft[a]))));
  await writeMatches(matches);

  console.log('[GSI] Auto-ersatte:', overlayLines.join(' | '));

  // Utmaningarna omgenereras EFTER att draften sparats (sa prompten ser den
  // uppdaterade currentStrategy/currentDraft), och blockerar inte svaret —
  // samma fire-and-forget-monster som generateChallengesForMatch anvander
  // nar matchen sparas forsta gangen.
  swapped.forEach(({ alias, newHero }) => {
    regenerateChallengeForAlias(match.id, alias, newHero, 'ban')
      .catch(e => console.error('[GSI] Utmaning-regen fel:', e.message))
      .then(() => updateDuelsForHero(match.id, alias));
  });
}

app.post('/api/gsi', async (req, res) => {
  res.sendStatus(200); // svara direkt, GSI vantar inte pa oss
  try {
    const body = req.body || {};
    if (!process.env.GSI_TOKEN || !body.auth || body.auth.token !== process.env.GSI_TOKEN) return;

    const state = body.map && body.map.game_state;
    const myTeam = body.player && body.player.team_name; // 'radiant' | 'dire'
    const dotaMid = body.map && body.map.matchid ? String(body.map.matchid) : null;
    const gAlias = body.player && body.player.steamid ? await findAliasBySteamId64(body.player.steamid) : null;
    // Den har spelarens match (se FLERA MATCHER SAMTIDIGT) — ersatter globala liveMatchId nedan
    const liveId = await resolveLiveMatch(gAlias, dotaMid, myTeam, state);
    const ms = liveId ? gsiM(liveId) : null;

    // Per match: ny HERO_SELECTION nollstaller listan over bannade/tagna hjaltar
    let justEnteredStrategyTime = false;
    if (ms) {
      if (state === 'DOTA_GAMERULES_STATE_HERO_SELECTION' && ms.lastState !== state) ms.seenUnavailable = new Set();
      justEnteredStrategyTime = state === 'DOTA_GAMERULES_STATE_STRATEGY_TIME' && ms.lastState !== state;
      ms.lastState = state;
      // Nu-sidan: lage per match (se /api/status live)
      ms.clock = (body.map && body.map.clock_time) || 0;
      ms.at = Date.now();
      if (gAlias) trackLive(liveId, gAlias, dotaMid, myTeam, body); // livesidan /live
    }

    diag.gsi(body.player && body.player.steamid, state, body.map && body.map.matchid);
    if (gAlias) trackStreak(gAlias, body);
    if (gAlias) gsiSeenAt[gAlias] = Date.now(); // live-raden: Dota ar igang -> visa prick aven utan match

    // Matchslut -> lanka automatiskt och visa utmaningsutfallen (se autoLinkMatch)
    if (state === 'DOTA_GAMERULES_STATE_POST_GAME' && dotaMid && dotaMid !== '0'
        && body.player && body.player.steamid && liveId) {
      scheduleAutoLink(liveId, dotaMid, body.player.steamid);
    }
    // Matchens priser: rakna varje tick under matchen, dela ut efter matchslut
    if (state === 'DOTA_GAMERULES_STATE_GAME_IN_PROGRESS' && liveId && gAlias) trackAwardStats(liveId, gAlias, body);
    if (state === 'DOTA_GAMERULES_STATE_POST_GAME' && liveId && gsiAwardStats[liveId]) {
      finalizeGsiAwards(liveId).catch(e => console.error('[Priser] fel:', e.message));
    }

    const draft = body.draft;
    if (!myTeam) return;
    if (body.player.steamid) gsiTeamBySteamId[body.player.steamid] = myTeam;

    // ── Pub-strategi (omvand strategigenerering): armerade spelare utanfor LAN.
    // Grupperar armerade DHS-spelare per matchid+lag (tva DHS-gang kan hamna pa
    // varsin sida i samma pubmatch), samlar deras egna hjaltar fran GSI:s
    // hero-block, och ber om en topbar-screenshot nar matchen startat — bada
    // sidorna lases av i /api/overlay-capture och spelplan genereras dar. ──
    if (Object.keys(pubArmed).length && body.player.steamid) {
      // Matchid: GSI:s map.matchid i forsta hand; console.log-tailens
      // observation (POST /api/overlay-console-event) som fallback om
      // GSI-faltet saknas/ar "0". Avvikelse mellan kallorna loggas —
      // verifieringsdata for TODO-punkten om map.matchid:s palitlighet.
      const gsiMid = (body.map && body.map.matchid && String(body.map.matchid) !== '0') ? String(body.map.matchid) : null;
      const conEntry = consoleMatchIdByAccount[steam64ToAccountId(body.player.steamid)];
      const conMid = (conEntry && Date.now() - conEntry.ts < 2 * 60 * 60 * 1000) ? conEntry.matchId : null;
      if (gsiMid && conMid && gsiMid !== conMid) console.log('[PUB] matchid-avvikelse: GSI=' + gsiMid + ' console.log=' + conMid + ' — GSI anvands');
      const pubMid = gsiMid || conMid;
      if (pubMid) {
      pubPrune();
      const pubStates = ['DOTA_GAMERULES_STATE_HERO_SELECTION', 'DOTA_GAMERULES_STATE_STRATEGY_TIME',
        'DOTA_GAMERULES_STATE_TEAM_SHOWCASE', 'DOTA_GAMERULES_STATE_WAIT_FOR_MAP_TO_LOAD',
        'DOTA_GAMERULES_STATE_PRE_GAME', 'DOTA_GAMERULES_STATE_GAME_IN_PROGRESS'];
      if (pubStates.includes(state)) {
        const pubAlias = await findAliasBySteamId64(body.player.steamid);
        if (pubAlias) {
          const pubKey = pubMid + ':' + myTeam;
          let sess = pubSessions[pubKey];
          const isArmedNow = pubArmed[pubAlias] && !pubArmed[pubAlias].playbookMatchId;
          // Bara en armerad spelare far STARTA en session (opt-in-kravet bevaras).
          if (!sess && isArmedNow) {
            sess = pubSessions[pubKey] = { dotaMatchId: pubMid, team: myTeam, players: {},
              captureAttempts: 0, lastCaptureReq: 0, generating: false, failed: false, playbookMatchId: null, createdAt: Date.now() };
            console.log('[PUB] Ny session', pubKey, 'via', pubAlias);
          }
          // Nar sessionen finns far VILKEN kand truppmedlem som helst ansluta via sin egen
          // GSI, aven om de aldrig armerat sig sjalva (samma lag+matchid racker).
          if (sess && !sess.playbookMatchId) {
            const isNewMember = !sess.players[pubAlias];
            const pd = sess.players[pubAlias] || (sess.players[pubAlias] = {});
            if (body.hero && body.hero.id > 0) pd.heroId = body.hero.id;
            if (isNewMember && !isArmedNow) console.log('[PUB] ' + pubAlias + ' ansluten till session ' + pubKey + ' utan att sjalv ha armerat sig');

            if ((state === 'DOTA_GAMERULES_STATE_PRE_GAME' || state === 'DOTA_GAMERULES_STATE_GAME_IN_PROGRESS')
                && !sess.playbookMatchId && !sess.generating && !sess.failed
                && sess.captureAttempts < PUB_CAPTURE_MAX_ATTEMPTS && Date.now() - sess.lastCaptureReq > 20000) {
              sess.lastCaptureReq = Date.now();
              sess.captureAttempts++;
              pushOverlay(pubAlias, 'capture-request', '', '');
              console.log('[PUB] Capture-request till ' + pubAlias + ' (forsok ' + sess.captureAttempts + ')');
            }
          }
        }
      }
      }
    }

    // OBS: i All Pick ar draft-objektet ALLTID tomt (bekraftat mot riktig Ranked
    // All Pick 2026-07-13) — darfor far tom draft inte langre stoppa hela handlern.
    // Draft-beroende delar (ersattning vid bans, CM-itemtips) hoppar over sig
    // sjalva nedan; capture-flodet och itemtiming-paminnelserna klarar sig utan.
    const enemyTeamKey = myTeam === 'radiant' ? 'team3' : 'team2';
    const enemyTeam = draft ? draft[enemyTeamKey] : null;

    const heroMap = await heroInternalNameMap();
    const enemyHeroes = [];
    if (enemyTeam) for (let i = 0; i < 5; i++) {
      const cls = enemyTeam['pick' + i + '_class'];
      if (cls && heroMap[cls]) enemyHeroes.push(heroMap[cls]);
    }

    // ── Live under draften (Captain's Mode): foresla ersattare sa fort en
    // planerad hjalte forsvinner. Draft-objektet ar ALLTID tomt i All Pick
    // (bekraftat 2026-07-13) sa det har blocket bidrar aldrig med nagot dar —
    // se ban-logg-OCR-blocket nedan for All Pick-motsvarigheten ──
    if (state === 'DOTA_GAMERULES_STATE_HERO_SELECTION' && draft) {
      const allBannedNames = [];
      ['team2', 'team3'].forEach(tk => {
        const t = draft[tk];
        if (!t) return;
        for (let i = 0; i < 8; i++) {
          const cls = t['ban' + i + '_class'];
          if (cls && heroMap[cls]) allBannedNames.push(heroMap[cls]);
        }
      });
      const currentUnavailable = new Set([...enemyHeroes, ...allBannedNames]);
      if (ms) {
        const newlyUnavailable = [...currentUnavailable].filter(h => !ms.seenUnavailable.has(h));
        currentUnavailable.forEach(h => ms.seenUnavailable.add(h));
        await applyNewlyUnavailableHeroes(newlyUnavailable, liveId);
      }
    }

    // ── All Pick: bannade hjaltar syns aldrig i GSI:s draft-objekt (bekraftat
    // 2026-07-13), men skrivs ut som REN TEXT i ban-loggen ("X has been
    // Banned.") pa skarmen under HERO_SELECTION — be overlayn om en
    // screenshot av just den panelen och las av med OCR istallet (POST
    // /api/overlay-ban-capture + ban-log-match.js). Loggen ar skrollande sa
    // en enskild avlasning kan klippa en rad i kanten (verifierat 2026-07-17)
    // — darfor fragar vi ofta under hela HERO_SELECTION och later
    // gsiSeenUnavailable ackumulera over flera avlasningar, samma monster
    // som CM-blocket ovan.
    // ── RESERV: visa spelarens plan + reservhjalte i overlayn nar hjaltevalet borjar ──
    if (RESERV_ENABLED && state === 'DOTA_GAMERULES_STATE_HERO_SELECTION' && liveId && body.player.steamid) {
      const rAlias = gAlias;
      if (rAlias && !ms.reservPushed[rAlias]) {
        ms.reservPushed[rAlias] = true;
        const rMatch = (await readMatches()).find(m => m.id === liveId);
        const rHero = rMatch && (rMatch.currentDraft || rMatch.draft || {})[rAlias];
        const rBackup = rMatch && rMatch.backups && rMatch.backups[rAlias];
        if (rHero && rBackup && rBackup !== rHero) pushOverlay(rAlias, 'reserv', 'Din plan', 'Spela ' + rHero + '. Om ' + rHero + ' bannas eller tas: ' + rBackup + '.');
      }
    }

    // ── RESERV: folj spelarens faktiska val (GSI:s hero-block visar den egna hjalten).
    // Forst fran STRATEGY_TIME (alla val lasta i All Pick): om blocket fylls redan av en hovrad,
    // olast hjalte under HERO_SELECTION ar overifierat (gsi-logger.js samlar in det) — utoka da.
    // Syns hjalten forst vid PRE_GAME/GAME_IN_PROGRESS rattas draften da i stallet. ──
    if (RESERV_ENABLED && liveId && body.player.steamid && body.hero && body.hero.name
        && /STRATEGY_TIME|TEAM_SHOWCASE|WAIT_FOR_MAP_TO_LOAD|PRE_GAME|GAME_IN_PROGRESS/.test(state || '')) {
      const seenKey = liveId + ':' + body.player.steamid;
      if (reservActualSeen[seenKey] !== body.hero.name) {
        reservActualSeen[seenKey] = body.hero.name;
        const actual = await gsiHeroToAppName(body.hero.name);
        // I ko: flera spelare kan valja samtidigt, och parallella las-skriv mot matches-binen tappar andringar
        if (actual) reservFollowQueue = reservFollowQueue.then(() => followActualPick(body.player.steamid, actual, liveId))
          .catch(e => console.error('[RESERV] folj-val fel:', e.message));
      }
    }

    if (state === 'DOTA_GAMERULES_STATE_HERO_SELECTION' && liveId && body.player.steamid) {
      if (Date.now() - ms.banLastReq > 10000) {
        ms.banLastReq = Date.now();
        if (gAlias) pushOverlay(gAlias, 'capture-ban-request', '', '');
      }
    }

    // ── All Pick: fiendehjaltar syns aldrig i GSI (bekraftat 2026-07-13) — be
    // spelarens overlay om en topbar-screenshot och las fienderna darifran
    // istallet (POST /api/overlay-capture + topbar-match.js) ──
    if ((state === 'DOTA_GAMERULES_STATE_PRE_GAME' || state === 'DOTA_GAMERULES_STATE_GAME_IN_PROGRESS')
        && liveId && body.player.steamid) {
      const capState = ms.capture;
      if (!capState.done) {
        const capMatches = await readMatches();
        const capMatch = capMatches.find(m => m.id === liveId);
        if (capMatch && !capMatch.items && !(capMatch.enemies || []).length) {
          // Fraga VARJE spelare i matchen (egen throttle+attempts per alias), inte
          // bara en — flera skarmar/upplosningar tacker varandras osakra slots via
          // bast-per-slot-mergen i /api/overlay-capture.
          const capAlias = gAlias;
          if (capAlias) {
            const st = capState.byAlias[capAlias] || (capState.byAlias[capAlias] = { lastReq: 0, attempts: 0 });
            if (state === 'DOTA_GAMERULES_STATE_PRE_GAME' && !ms.pregameAt) ms.pregameAt = Date.now();
            const settled = state !== 'DOTA_GAMERULES_STATE_PRE_GAME' || Date.now() - ms.pregameAt >= GSI_CAPTURE_PREGAME_DELAY_MS;
            if (settled && st.attempts < GSI_CAPTURE_MAX_ATTEMPTS && Date.now() - st.lastReq > GSI_CAPTURE_RETRY_MS) {
              st.lastReq = Date.now(); // satt direkt sa tata payloads inte dubblar requesten
              st.attempts++;
              pushOverlay(capAlias, 'capture-request', '', '');
              console.log('[GSI] Capture-request till ' + capAlias + ' (forsok ' + st.attempts + ')');
            }
          }
        } else {
          capState.done = true; // fiender/items finns redan (manuellt eller via capture) — sluta fraga
        }
      }
    }

    // ── Live under matchen: paminn den enskilda spelaren om sina egna itemtips ──
    if (state === 'DOTA_GAMERULES_STATE_GAME_IN_PROGRESS' && liveId) {
      const alias = gAlias;
      if (alias) {
        const now = Date.now();
        if (now - (gsiLastItemCheck[alias] || 0) >= 5000) { // throttla JSONBin-lasningar till var 5:e sekund per spelare
          gsiLastItemCheck[alias] = now;
          const prefPlayers = await readPlayers();
          const prefPlayer = prefPlayers.find(pl => pl.name === alias);

          // (gsiRemindedItems/-Challenges ar nycklade med match-id, behover inte nollstallas)
          if (!(alias in ms.itemTimings)) {
            const matches = await readMatches();
            const match = matches.find(m => m.id === liveId);
            if (match && match.items) {
              ms.itemTimings[alias] = parsePlayerItemTimings(match.items, alias);
              // Synliggor tyst bortfall: itemtips finns men ingen parsebar
              // "## alias"-sektion med (senast minut X) → spelaren far annars
              // inga paminnelser utan spar i loggen.
              if (!ms.itemTimings[alias].length) {
                console.log('[GSI] Inga item-timings att paminna om for', alias, 'i match', match.id, '— itemtipsen saknar en parsebar sektion for aliaset');
              }
            }
          }

          const timings = ms.itemTimings[alias];
          if (timings && timings.length > 0) {
            const nameMap = await itemDisplayNameMap();
            const owned = ownedItemKeys(body.items);
            const clockSeconds = (body.map && body.map.clock_time) || 0;
            const due = dueReminders(timings, owned, clockSeconds, nameMap, gsiRemindedItems, liveId, alias);
            due.forEach(t => {
              if (tipsEnabled(prefPlayer, 'itemTipsEnabled')) pushOverlay(alias, 'item-reminder', 'Nästa item: ' + t.item, t.why || '');
              console.log('[GSI] Itemparminnelse:', alias, '->', t.item);
            });
            // Dod: visa nasta item med motivering tills spelaren lever igen (se nextPlanItem)
            if (due.length) ms.deathTipAt[alias] = now;
            const respawn = body.hero && body.hero.alive === false ? Number(body.hero.respawn_seconds) || 0 : 0;
            if (respawn >= 6 && now - (ms.deathTipAt[alias] || 0) >= DEATH_TIP_MS && tipsEnabled(prefPlayer, 'itemTipsEnabled')) {
              const rawItems = await itemConstants().then(c => c.raw).catch(() => ({}));
              const next = nextPlanItem(timings, owned, clockSeconds, nameMap, rawItems);
              if (next) {
                ms.deathTipAt[alias] = now;
                pushOverlay(alias, 'item-reminder', 'Nästa item: ' + next.item + ' (senast minut ' + next.minute + ')', next.why || '', Math.min(30000, Math.max(8000, respawn * 1000)));
                console.log('[GSI] Nasta item vid dod:', alias, '->', next.item);
              }
            }
          }

          // ── Utmaningspaminnelser (samma for vanlig OCH omvand strategi):
          // pusha spelarens egna utmaning en gang vid matchstart och en nudge
          // vid in-game-minut 15. Klockstyrt via GSI sa "start" = faktisk
          // matchstart och "15" = faktisk matchminut, oberoende av fladet. ──
          const clockMin = ((body.map && body.map.clock_time) || 0) / 60;
          // DUELL: spara spelarens varden; vid varje checkpoint far bada duellanterna laget
          if (body.player && body.hero && body.hero.id) {
            gsiDuelStats[alias] = { at: Date.now(), heroId: body.hero.id, clock: (body.map && body.map.clock_time) || 0,
              kills: body.player.kills || 0, deaths: body.player.deaths || 0, assists: body.player.assists || 0,
              last_hits: body.player.last_hits || 0, denies: body.player.denies || 0, gpm: body.player.gpm || 0, xpm: body.player.xpm || 0 };
          }
          if (body.player && body.hero && body.hero.id && !(gsiHud[alias] && gsiHud[alias].matchId === liveId && Date.now() - gsiHud[alias].at < HUD_MIN_INTERVAL_MS)) {
            const hMatch = (await readMatches()).find(m => m.id === liveId);
            await updateHud(alias, hMatch).catch(e => console.error('[HUD]', e.message));
          }
          const cp = DUEL_CHECKPOINTS_MIN.filter(c => clockMin >= c).pop();
          if (cp) {
            const dMatch = (await readMatches()).find(m => m.id === liveId);
            const myDuels = matchDuels(dMatch).map((d, i) => ({ d, i })).filter(x => x.d.a === alias || x.d.b === alias);
            for (const { d, i } of myDuels) {
              const key = liveId + '|' + cp + '|' + i;
              if (gsiDuelReported.has(key)) continue;
              const who = [d.a, d.b].filter(Boolean);
              const fresh = s => s && Date.now() - s.at < 90000;
              if (!who.every(al => fresh(gsiDuelStats[al]))) continue;
              const r = {};
              for (const al of who) r[al] = await duelScoreLive(d, al, gsiDuelStats[al]);
              if (!who.every(al => r[al])) continue;
              gsiDuelReported.add(key);
              const def = CHALLENGE_CALIBRATED[d.metric];
              // Normal niva vid just den har minuten (inte slutmatchens), se DUEL_GROWTH
              const ln = al => al + ' ' + fmtDuel(r[al].actual) + (d.target && d.target[al] != null ? ' (normalt ' + fmtDuel(roundRate(def, d.target[al] * r[al].growth)) + ' vid minut ' + cp + ')' : '');
              const lead = d.shadow
                ? (r[d.a].score > 0 ? 'Du slår din skugga just nu!' : 'Skuggan leder — än finns tid.')
                : (Math.abs(r[d.a].score - r[d.b].score) < 1 ? 'Dött lopp!' : ((r[d.a].score > r[d.b].score ? d.a : d.b) + ' leder!'));
              const body2 = lead + '\n' + who.map(ln).join('\n');
              const allP = await readPlayers();
              who.forEach(al => { if (tipsEnabled(allP.find(x => x.name === al), 'challengeTipsEnabled')) pushOverlay(al, 'challenge-reminder', (d.shadow ? 'Skuggduell' : 'Duell') + ', minut ' + cp + ' — ' + def.label, body2, 15000); });
              console.log('[GSI] Duell-lage min ' + cp + ': ' + body2.replace(/\n/g, ' | '));
            }
          }
          const startKey = liveId + '|' + alias + '|start';
          const midKey = liveId + '|' + alias + '|15min';
          const needStart = !gsiRemindedChallenges.has(startKey);
          const needMid = clockMin >= 15 && !gsiRemindedChallenges.has(midKey);
          if (needStart || needMid) {
            const chMatches = await readMatches();
            const chMatch = chMatches.find(m => m.id === liveId);
            const ch = (chMatch && Array.isArray(chMatch.challenges)) ? chMatch.challenges.find(c => c.alias === alias) : null;
            if (ch) {
              if (needStart) {
                const duelTxt = matchDuels(chMatch).filter(d => d.a === alias || d.b === alias).map(d => '\n' + d.text).join('');
                if (tipsEnabled(prefPlayer, 'challengeTipsEnabled')) pushOverlay(alias, 'challenge-update', 'Din utmaning', ch.text + duelTxt);
                gsiRemindedChallenges.add(startKey);
                console.log('[GSI] Utmaning (start):', alias, '->', ch.text);
              } else if (needMid) {
                if (tipsEnabled(prefPlayer, 'challengeTipsEnabled')) pushOverlay(alias, 'challenge-reminder', 'Utmaning kvar', ch.text);
                gsiRemindedChallenges.add(midKey);
                console.log('[GSI] Utmaning (min 15):', alias, '->', ch.text);
              }
            }
          }
        }
      }
    }

    if (!justEnteredStrategyTime) return;
    if (enemyHeroes.length < 5 || !liveId) return; // ofullstandig draft-data (eller All Pick, dar draft alltid ar tom — capture-flodet tar over dar)
    await generateItemTipsForMatch(liveId, enemyHeroes);
  } catch(e) { console.error('[GSI] Fel:', e.message); }
});

app.get('/live', (req, res) => res.sendFile(path.join(__dirname, 'public', 'live.html')));
app.get('/lyssna', (req, res) => res.sendFile(path.join(__dirname, 'public', 'lyssna.html')));
app.get('/tv', (req, res) => res.sendFile(path.join(__dirname, 'public', 'tv.html')));
app.get('/pool', (req, res) => res.sendFile(path.join(__dirname, 'public', 'pool.html')));

app.get('*', (req, res) => res.sendFile(path.join(__dirname, 'public', 'index.html')));

app.listen(PORT, async () => {
  console.log(`Laneight running on port ${PORT}`);
  await initBins();
  // latestMatchId ligger bara i minnet — utan detta glomde servern kvallens aktiva strategi
  // vid varje deploy/omstart (ban-ersattning, capture, itemtips, paminnelser och
  // auto-lankning slutade fungera tills nagon genererade en ny strat; hant 2026-12-12).
  try {
    const recent = (await readMatches())
      .filter(m => m.createdAt && m.mode !== 'auto' && Date.now() - new Date(m.createdAt).getTime() < 4 * 60 * 60 * 1000)
      .sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt))[0];
    if (recent && !liveMatchId) {
      liveMatchId = recent.id;
      if (!serverStatus.latestMatchId) serverStatus.latestMatchId = recent.id;
      console.log('[start] Aktiv match aterstalld efter omstart: ' + recent.id + ' (' + (recent.name || '') + ')');
    }
  } catch (e) { console.error('[start] Kunde inte aterstalla aktiv match:', e.message); }
});
