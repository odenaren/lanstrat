# Handoff — förberedelser inför LAN (uppdaterad 2026-12-12, kväll)

Läs även `CLAUDE.md` (arbetsregler) och `TODO.md` (översta posterna under "Nya funktioner").
Arbetet sker nu lokalt i VS Code på speldatorn, i klonen `Documents\LAN\lanstrat\lanstrat`
(den gamla mappen `lanstrat-dev` bredvid är INTE ett git-repo — bara dess `.env` används för lokala tester).

**Arbetssätt Oskar vill ha:** gör mer själv — testa, verifiera och kom tillbaka med en färdig lösning,
i stället för långa listor med små steg. **Be inte Oskar spela matcher för att testa** — det tar för mycket
av hans tid. Använd de tysta loggarna (nedan) som samlar data när han ändå spelar, och simulera/testa mot
riktiga API:er i stället.

**Git:** commits görs som `Claude <noreply@anthropic.com>` (repots etablerade författare; ingen global
git-identitet finns på datorn). Pusha till `dev` enligt `CLAUDE.md`.

## Gjort 2026-12-12 (molnsession + lokal session, allt pushat till `dev`)

1. **AI-modell bytt** till `claude-sonnet-5-5` (`effort: 'medium'`, thinking av) i alla filer som anropar API:t.
2. **Nu-sidan visar kvällens utmaningar** (lila ruta, `loadNow` i `index.html`).
3. **Reservhjälte per spelare** — av/på via `RESERV_ENABLED` i `public/index.html` OCH `server.js`;
   allt som hör till funktionen är markerat `RESERV` så den kan rivas ut om GetRealtimeStats ersätter behovet.
   - Strategiprompten ber om ett eget `RESERV_JSON_START/END`-block. `parseReservBlock` (index.html) validerar:
     riktig hjälte, i spelarens pool (om poolen inte är tom), inte någons draftval, inga dubbletter. Sparas som `match.backups`.
   - Visas: Nu-sidan ("reserv: X"), TV:ns hero reveal ("Backup: X", `#reserv-tv`), overlay-notis när HERO_SELECTION börjar.
   - "Ersätt bannlysta" (manuell knapp + GSI-auto i CM) väljer reserven i första hand.
4. **Draften följer spelarens faktiska val** (`gsiHeroToAppName` + `followActualPick` i server.js):
   GSI:s `hero.name` → appens hjältenamn; avviker det från planen uppdateras `currentDraft`, en rad appendas
   till `currentStrategy` ("planerad reserv" / "eget val") och utmaningen prövas om. Bara från STRATEGY_TIME
   (alla val låsta), bara färsk match (<3 h, ej OpenDota-länkad), anrop i kö mot JSONBin-race.
5. **Utmaningar vid hjältebyte behålls om de passar** (`regenerateChallengeForAlias(…, reason)`):
   AI:n ser gamla utmaningen + om bytet var `ban`/`reserv`/`eget` och svarar `{"keep":true}` när den passar.
   Testat mot riktiga AI:n: 3 av 4 typfall behölls, support→carry fick ny.
6. **Utmaningstext måste stämma med mätningen** (`CHALLENGE_TEXT_RULE` i båda promptarna +
   `challengeTextConsistent`/`challengeFallbackText` i `buildChallengeRecord`): tal i texten = nivå 1-värdet,
   "per minut" bara för GPM/XPM/APM, procent bara för procent-metrics — annars byggs texten om ur metric.
   Testat: 10/10 riktiga AI-utmaningar stämde, 4 trasiga exempeltexter fångades.

## Pågående: motståndarhjältar utan skärmavläsning

Nuvarande lösning (overlay → skärmdump av topbaren → template matching i `topbar-match.js`) fungerar
men har kända svagheter: felläsningar, bara 16:9. Ban-logg-OCR är olöst — ersätts av reservhjälten ovan.

### Fakta (verifierat)
- `console.log` (Steam-startflagga `-condebug`, redan satt) skrivs om vid varje Dota-start och skrivs live.
  OBS: Windows uppdaterar inte storlek/ändringstid medan Dota har filen öppen — mät via en öppen ström.
- Raden `LOBBY STATE RUN: … MatchID <id> at ServerID [A:1:<acct>:<inst>]` kommer ~17 s FÖRE HERO_SELECTION.
  64-bit server_steam_id = `(1<<56)+(4<<52)+(inst<<32)+acct`.
- `console.log` avslöjar INTE fiendens draft (kontrollerat mot en hel ranked-match 2026-12-07).
- GetRealtimeStats: hjältarna syns först vid game_state 5 (0–4 s efter hornet) i top live games.
  Okänt för ranked på vår nivå — går inte att testa i efterhand (bara live).

### Tysta loggare (installerade på speldatorn, startar vid inloggning)
`install-realtime-logger.ps1` (ta bort med `-Remove`) installerar två Windows-uppgifter:
- **DHS realtime-logger** (`realtime-logger.ps1`): under en match läser den server-id ur `console.log` och
  frågar GetRealtimeStats var 15:e s. Nyckeln läses från användarvariabeln `STEAM_API_KEY` (satt, fungerar).
- **DHS gsi-logger** (`gsi-logger.js`, port 3399 + `cfg/gamestate_integration/gamestate_integration_dhslogg.cfg`):
  loggar NÄR spelarens egen hjälte dyker upp i GSI:s hero-block och om den syns redan vid hovring.
Allt hamnar i `Skrivbord\dhs-realtime-test\<datum>\` (`logg.txt`, `gsi.txt`, JSON-dumpar).

### Nästa steg
1. När Oskar spelat (vilken matchtyp som helst): läs `Skrivbord\dhs-realtime-test\` och avgör
   (a) svarar GetRealtimeStats för vår nivå? → bygg itemtips på den, behåll skärmavläsningen som reserv;
   (b) syns egen hjälte i GSI redan under HERO_SELECTION, och bara när den är låst? → utöka `followActualPick`
   till HERO_SELECTION och bygg justeringsförslag till resten av laget.
2. Live-test av reservhjälten: nästa gång en strat skapas på dhs27 — en reserv per spelare på Nu-sidan?

## Bra att veta
- `/api/diag` på dhs27 visar de senaste avläsningsförsöken (i minnet, nollställs vid deploy).
- Lokala tester mot AI:n: extrahera funktionerna ur server.js i ett testskript och läs `ANTHROPIC_API_KEY`
  ur `..\lanstrat-dev\.env` — generera aldrig strategier på dhs27 för att testa (de räknas in i säsongen).
- Testskript i `.cjs` om de deklarerar egna `__dirname`/`require` — annars tolkar Node dem som ES-moduler.
