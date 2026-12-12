# Handoff — förberedelser inför LAN (2026-12-12)

Sammanfattning av en molnsession, för att fortsätta lokalt i VS Code på speldatorn.
Läs även `CLAUDE.md` (arbetsregler) och `TODO.md` (översta posterna under "Nya funktioner").

**Arbetssätt Oskar vill ha:** gör mer själv — testa, verifiera och kom tillbaka med en färdig lösning,
i stället för långa listor med små steg som Oskar ska köra. Den lokala sessionen kan köra PowerShell
och läsa Dota-filer direkt, så det behövs inte längre att Oskar klistrar in kommandon.

## Klart i denna session (allt pushat till `dev`, deployat till dhs27)

1. **AI-modell bytt:** `claude-fable-5` → `claude-sonnet-5-5` med `output_config: { effort: 'medium' }`
   och `thinking: { type: 'between_tools' }` (thinking av — annars äter den upp `max_tokens` på korta anrop).
   Gäller `server.js`, `server-lanstrat.js`, `generate-studio.js`, `analyze-match.js`, `bank-studio.js`,
   `design-lights.js`. Oskar har testat en draft på dhs27 efteråt — fungerade.
2. **Nu-sidan visar kvällens utmaningar** (lila ruta under draftlistan, `public/index.html` i `loadNow`).
   Utmaningarna genereras asynkront — byt flik och tillbaka om rutan saknas direkt efter ny strat.
3. **TODO.md:** två nya idéer/undersökningar överst under "Nya funktioner" (se nedan).
4. **`test-realtime.ps1`:** testskript för en egen match (se nedan).

## Pågående: motståndarhjältar och bans utan skärmavläsning

Nuvarande lösning (overlay → skärmdump av topbaren → template matching i `topbar-match.js`) fungerar
men har kända svagheter: felläsningar, bara 16:9, ban-logg-OCR olöst. Se `TODO.md`.

### Undersökt: Steam GetRealtimeStats
- Dota skriver `console.log` i `C:\Program Files (x86)\Steam\steamapps\common\dota 2 beta\game\dota\`
  (ingen `server_log.txt` längre, och `dota_local_disk_lobby_data.txt` finns inte på disk).
- Loggen har raden `LOBBY STATE RUN: ... MatchID <id> at ServerID [A:1:<acct>:<inst>]`.
  64-bit server_steam_id = `(1<<56)+(4<<52)+(inst<<32)+acct` — verifierat mot SDR-raderna i samma logg.
- **Testat mot ~10 riktiga livematcher:** alla heroid = 0 under hero selection (game_state 2) och
  strategy time (3). Alla tio hjältar syns vid game_state 5, 0–4 s efter hornet. Inga picks/bans-fält.
- **Slutsats:** bra för itemtips vid 0:00, oanvändbart för draft/bans (Valve döljer draften).

### Nästa steg (görs lokalt på speldatorn)
1. Kör `test-realtime.ps1` under en riktig match och avgör:
   - skrivs `console.log` live, eller först när Dota stängs? (i enda provet var LastWriteTime = stängningstid)
   - svarar GetRealtimeStats för en vanlig ranked-match på vår nivå? (testet ovan gällde top live games)
   Skriptet läser Steam-nyckeln från miljövariabeln `STEAM_API_KEY` (eller frågar). Skriv aldrig nyckeln i chatt eller filer.
2. Om båda håller: bygg itemtips via GetRealtimeStats (overlayn läser server-id ur `console.log` och skickar
   till dhs27; servern hämtar hjältarna från Steam; nyckeln som Railway-variabel `STEAM_API_KEY`).
   Behåll skärmavläsningen som reserv.
3. Bans: bygg **reservhjälte per spelare** (idén i `TODO.md`) — inte mer OCR.

## Bra att veta
- `/api/diag` på dhs27 visar de senaste avläsningsförsöken, men ligger i minnet och nollställs vid varje deploy.
- Utmaningarna syns också i detaljvyn (Säsong → klicka match): "Kvällens utmaningar" före OpenDota-länkning,
  "Utmaningsutfall" efter.
