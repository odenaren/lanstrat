// Exponerar tva funktioner till overlay-sidan: dels en screenshot av skarmens
// topp-remsa (Dota 2:s topbar, for fiendehjalte-avlasning i capture-request-
// flodet), dels en screenshot av ban-logg-panelen (for OCR-baserad
// ban-avlasning i capture-ban-request-flodet). GSI exponerar varken
// fiendehjaltar eller bans i All Pick, darfor lases bada av via skarmen.
const { contextBridge, ipcRenderer } = require('electron');
contextBridge.exposeInMainWorld('dhsOverlay', {
  captureTopStrip: () => ipcRenderer.invoke('dhs-capture-top-strip'),
  captureBanLog: () => ipcRenderer.invoke('dhs-capture-ban-log'),
  // Handelser fran console.log-tailen i main.js (matchid sedd / GSI-cfg saknas)
  onConsoleEvent: (cb) => ipcRenderer.on('dhs-console-event', (e, data) => cb(data)),
  // Lokal aktivitetslogg (overlay.txt i overlaymappen\logs, se main.js)
  log: (msg) => ipcRenderer.send('dhs-log', msg),
  // Main sager till nar Dota startar/avslutas — sidan pollar bara medan Dota kor
  onActive: (cb) => ipcRenderer.on('dhs-active', (e, v) => cb(!!v)),
  // Utgangsdatumet fran config.js/servern vidare till main (som tar bort overlayn nar det passerats)
  setExpiresAt: (v) => ipcRenderer.send('dhs-expires-at', v),
  setConfigExpiresAt: (v) => ipcRenderer.send('dhs-config-expires-at', v)
});
