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

7. **Mindre upprepning, kortare och snabbare TV** (index.html/tv.html):
   - Announcern: koden slumpar en VINKEL (`HYPE_ANGLES`, sparas som `match.hypeAngle`, ej samma 3 matcher i rad);
     stor version (max 40 ord) bara match 1, var 5:e match eller ≥3-svit, annars en mening (max 15 ord);
     ser sina 5 senaste manus + 8 taglines. Får aldrig gissa kön.
   - Minne ur matchhistoriken (`newestFirst`) i stället för sessionStorage: arketyp, stil, vinkel, nyckelspelare.
   - Strateginamn: ord från de 10 senaste namnen förbjudna (`strategyNameWords`/`repeatedNameWords`);
     krock → kort extra AI-anrop byter bara namnet. Juli-datan: 18/25 namn återanvände ord.
   - Briefing max 2 meningar, ingen hjälteuppräkning, ser 2 senaste briefingar; TV visar den efter längd (7–20 s).
   - Säsongsfacit skrivs "7 vunna och 3 förlorade matcher" — "7V-3F" lästes som kills/deaths.
   Testat mot riktiga AI:n (promptfragmenten ur index.html): 10–32 ord, olika vinklar, rätt fakta.
8. **Arketyper som ingrediens:** koden föreslår 3 arketyper (inga av de 3 senaste), AI:n väljer den som passar
   bäst och anger `"arketyp"` i DRAFT_JSON (ogiltigt → första kandidaten). **Nyckelspelare** roteras
   (`match.keyPlayer`, alla nio får fokus innan någon upprepas — simulerat). **Signaturdrag**: ett namngivet
   moment i varje strategi. Testat med hela prompten mot AI:n: giltigt val, nyckelspelaren i centrum, 15–18 s.
9. **Eftersnacket kopplar spelare via Steam-konto** (OpenDota `account_id`) i första hand, draften bara som reserv —
   en spelare som valt annat än planen blev annars namnlös = "motståndare" i prompten. Samma i `generate-studio.js`
   (läser spelarbinen om `JSONBIN_PLAYERS_ID` finns i `.env`).

**Eftersatta arketyper:** en arketyp som inte spelats på 25 matcher är alltid med bland de tre kandidaterna;
efter 45 matcher tvingas den fram som enda alternativ (högst en tvingad per 5 matcher, flaggan
`archetypeForced` sparas på matchen). 12 arketyper lades till 2026-07-11 och har knappt spelats.
Simulering från juli-historiken: alla 22 spelas inom 60 matcher, ca 4 av dem tvingade.

**Arketypen hålls hemlig i texten:** `ARCHETYPE_LEAKS` i index.html listar per arketyp de ord som avslöjar
den (namnet/etiketten, inte vanliga Dota-ord som "gank"). Prompten förbjuder dem, och efter svaret letar
`archetypeLeakSentences` upp meningar som ändå har dem (strategi, briefing sv/en, announcer, tagline, namn).
Bara de meningarna skrivs om i ett kort extra anrop (~1 s); misslyckas det behålls originalet. Juli-datan:
14/35 strategier hade sådana ord; testade omskrivningar på 4 av dem tog bort alla.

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
  Den följer också varje match-id mot OpenDota (även efter att Dota stängts) och skriver i `opendota.txt` hur
  många minuter efter matchens slut GRUNDDATA resp. PARSAD data fanns. Viktigt för LAN:et: bara ~5 min mellan
  matcher, så utmaningsutfallen måste komma fram direkt (beslut om lösning väntar på dessa siffror).
  Jämförelse utan egen match: `node ..\lanstrat-tools\od-latency.js` mäter samma sak på Steams topp-pubbar.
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
  ur `..\lanstrat-dev\.env`. Det är OK att generera riktiga strategier på dhs27 för att testa: säsongens
  historik där är påhittad och raderas före LAN:et (Oskar, 2026-12-12). Pusha varje ändring direkt till `dev`.
  dhs27-lösenordet ligger i Windows-miljövariabeln `DHS27_PASSWORD` (inte i `.env`).
- **Riktigt test på dhs27:** `node ..\lanstrat-tools\gen-test.js [3-5 spelare] [bild.png]` (Playwright,
  utanför repot). Väljer slumpade spelare, genererar via webbläsaren, läser den sparade matchen och
  rapporterar reserver, arketyp-läckor, briefinglängd, konsolvarningar + skärmbild av strategin.
- Testskript i `.cjs` om de deklarerar egna `__dirname`/`require` — annars tolkar Node dem som ES-moduler.
