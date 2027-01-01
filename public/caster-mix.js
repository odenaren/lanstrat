// Samma mixning som castersidan i laneight (gui.html). Anvands av lyssna.html.
// --- Gemensam mixning: får rösterna att låta som att de sitter i samma rum ---
// Rösterna är inspelade olika (volym, bas, eko). Varje replik och klipp mäts och jämnas ut:
// klang mot en gemensam målkurva → dämpa det egna ekot mellan orden → samma volym → samma lilla rum.
const MIX_RATE = 44100;
const MIX_BANDS = [120, 250, 500, 1000, 2000, 4000, 8000]; // Hz
const MIX_TARGET = [-12, 5, 8, 4, 5, 3, -7];               // önskad klang, dB relativt medel
const MIX_ROOM = [0.04, 0.2]; // mängd gemensamt rum: [röst som redan har eko, helt torr röst]
const MIX_LEVEL = -16;    // talets volym, dBFS

const mixDb = (v) => 10 * Math.log10(v + 1e-12);

// Talets volym i dB (pauser räknas inte)
function mixSpeechLevel(x) {
  const H = 441, e = [];
  for (let p = 0; p + H <= x.length; p += H) {
    let s = 0;
    for (let i = p; i < p + H; i++) s += x[i] * x[i];
    e.push(s / H);
  }
  const top = [...e].sort((a, b) => a - b)[Math.floor(0.95 * (e.length - 1))] || 0;
  const active = e.filter(v => v > top / 100);
  return mixDb(active.reduce((a, v) => a + v, 0) / (active.length || 1));
}

// 0 = rösten har redan mycket eko, 1 = helt torr. Mäts på hur tyst det blir mellan orden.
function mixDryness(x) {
  const H = 441, e = [];
  for (let p = 0; p + H <= x.length; p += H) {
    let s = 0;
    for (let i = p; i < p + H; i++) s += x[i] * x[i];
    e.push(mixDb(s / H));
  }
  e.sort((a, b) => a - b);
  const at = (q) => e[Math.floor(q * (e.length - 1))] || 0;
  return Math.max(0, Math.min(1, (at(0.95) - at(0.1) - 32) / 18));
}

async function mixRender(x, extra, build) {
  const ctx = new OfflineAudioContext(1, x.length + extra, MIX_RATE);
  const buf = ctx.createBuffer(1, x.length, MIX_RATE);
  buf.copyToChannel(x, 0);
  const src = ctx.createBufferSource();
  src.buffer = buf;
  build(ctx, src);
  src.start();
  return (await ctx.startRendering()).getChannelData(0);
}

// Hur stark varje band är, relativt medel
async function mixBandLevels(x) {
  const db = await Promise.all(MIX_BANDS.map(async (f) => {
    const y = await mixRender(x, 0, (ctx, src) => {
      const bp = new BiquadFilterNode(ctx, { type: "bandpass", frequency: f, Q: 1.4 });
      const bp2 = new BiquadFilterNode(ctx, { type: "bandpass", frequency: f, Q: 1.4 });
      src.connect(bp).connect(bp2).connect(ctx.destination);
    });
    let s = 0;
    for (const v of y) s += v * v;
    return mixDb(s / y.length);
  }));
  const mean = db.reduce((a, v) => a + v, 0) / db.length;
  return db.map(v => v - mean);
}

// Rummets efterklang: samma för alla röster (fast slumpfrö, så att rummet aldrig ändras)
let mixRoomIr = null;
function mixRoom() {
  if (mixRoomIr) return mixRoomIr;
  const n = Math.floor(0.3 * MIX_RATE), ir = new Float32Array(n);
  let seed = 7, lp = 0, energy = 0;
  for (let i = Math.floor(0.008 * MIX_RATE); i < n; i++) {
    seed = (seed * 16807) % 2147483647;
    lp += 0.35 * ((seed / 1073741824 - 1) - lp);
    ir[i] = lp * Math.exp(-6.9 * i / n);
    energy += ir[i] * ir[i];
  }
  for (let i = 0; i < n; i++) ir[i] /= Math.sqrt(energy);
  return (mixRoomIr = ir);
}

async function mixVoice(audioBytes) {
  const dec = new OfflineAudioContext(1, 1, MIX_RATE);
  let x = (await dec.decodeAudioData(audioBytes)).getChannelData(0);

  const room = MIX_ROOM[0] + (MIX_ROOM[1] - MIX_ROOM[0]) * mixDryness(x);

  // 1) Klang
  const have = await mixBandLevels(x);
  const gains = MIX_BANDS.map((_, i) => Math.max(-10, Math.min(i === 0 ? 4 : 7, 0.8 * (MIX_TARGET[i] - have[i]))));
  x = await mixRender(x, 0, (ctx, src) => {
    let node = src.connect(new BiquadFilterNode(ctx, { type: "highpass", frequency: 85 }));
    MIX_BANDS.forEach((f, i) => {
      const type = i === 0 ? "lowshelf" : i === MIX_BANDS.length - 1 ? "highshelf" : "peaking";
      node = node.connect(new BiquadFilterNode(ctx, { type, frequency: type === "lowshelf" ? 170 : type === "highshelf" ? 6000 : f, Q: 1.1, gain: gains[i] }));
    });
    node.connect(ctx.destination);
  });

  // 2) Dämpa rösternas egna eko: det som är svagt i förhållande till talet sänks ytterligare
  const gateAt = mixSpeechLevel(x) - 14;
  const up = Math.exp(-1 / (0.004 * MIX_RATE)), down = Math.exp(-1 / (0.035 * MIX_RATE));
  const y = new Float32Array(x.length);
  let env = 0, g = 1;
  for (let i = 0; i < x.length; i++) {
    const p = x[i] * x[i];
    env = p > env ? up * env + (1 - up) * p : down * env + (1 - down) * p;
    const cut = Math.max(-16, Math.min(0, 1.2 * (mixDb(env) - gateAt)));
    g += 0.004 * (10 ** (cut / 20) - g);
    y[i] = x[i] * g;
  }

  // 3) Jämna ut volymen inom repliken och lägg på det gemensamma rummet
  const pre = 10 ** ((-20 - mixSpeechLevel(y)) / 20);
  let z = await mixRender(y, Math.floor(0.25 * MIX_RATE), (ctx, src) => {
    const comp = new DynamicsCompressorNode(ctx, { threshold: -24, ratio: 3, knee: 10, attack: 0.005, release: 0.12 });
    src.connect(new GainNode(ctx, { gain: pre })).connect(comp);
    const ir = ctx.createBuffer(1, mixRoom().length, MIX_RATE);
    ir.copyToChannel(mixRoom(), 0);
    comp.connect(ctx.destination);
    comp.connect(new ConvolverNode(ctx, { buffer: ir, disableNormalization: true }))
      .connect(new GainNode(ctx, { gain: room })).connect(ctx.destination);
  });

  // 4) Samma volym för alla, mjuk takgräns, spara som WAV
  const out = 10 ** ((MIX_LEVEL - mixSpeechLevel(z)) / 20);
  const wav = new DataView(new ArrayBuffer(44 + z.length * 2));
  const str = (o, s) => { for (let i = 0; i < s.length; i++) wav.setUint8(o + i, s.charCodeAt(i)); };
  str(0, "RIFF"); wav.setUint32(4, 36 + z.length * 2, true); str(8, "WAVEfmt ");
  wav.setUint32(16, 16, true); wav.setUint16(20, 1, true); wav.setUint16(22, 1, true);
  wav.setUint32(24, MIX_RATE, true); wav.setUint32(28, MIX_RATE * 2, true);
  wav.setUint16(32, 2, true); wav.setUint16(34, 16, true);
  str(36, "data"); wav.setUint32(40, z.length * 2, true);
  for (let i = 0; i < z.length; i++) {
    let v = z[i] * out;
    const a = Math.abs(v);
    if (a > 0.7) v = Math.sign(v) * (0.7 + 0.28 * Math.tanh((a - 0.7) / 0.28));
    wav.setInt16(44 + i * 2, v * 32767, true);
  }
  return new Blob([wav], { type: "audio/wav" });
}

// Går mixningen inte att göra spelas originalet, hellre det än tystnad
async function mixedUrl(url) {
  try {
    const blob = await mixVoice(await (await fetch(url)).arrayBuffer());
    if (url.startsWith("blob:")) URL.revokeObjectURL(url);
    return URL.createObjectURL(blob);
  } catch (e) {
    console.warn("Kunde inte mixa ljudet, spelar originalet:", e);
    return url;
  }
}
