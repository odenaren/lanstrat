# Handoff — förberedelser inför LAN (uppdaterad 2026-12-20)

Läs även `CLAUDE.md` (arbetsregler) och `TODO.md` (översta posterna under "Nya funktioner").
Arbetet sker nu lokalt i VS Code på speldatorn, i klonen `Documents\LAN\lanstrat\lanstrat`
(den gamla mappen `lanstrat-dev` bredvid är INTE ett git-repo — bara dess `.env` används för lokala tester).

**Arbetssätt Oskar vill ha:** gör mer själv — testa, verifiera och kom tillbaka med en färdig lösning,
i stället för långa listor med små steg. **Be inte Oskar spela matcher för att testa** — det tar för mycket
av hans tid. Använd de tysta loggarna (nedan) som samlar data när han ändå spelar, och simulera/testa mot
riktiga API:er i stället.

**Git:** commits görs som `Claude <noreply@anthropic.com>` (repots etablerade författare; ingen global
git-identitet finns på datorn). Pusha till `dev` enligt `CLAUDE.md`.

## START HÄR — läget 2026-12-20

**Regler som gäller (utöver CLAUDE.md):**
- Pusha varje ändring direkt till `dev` (deployar dhs27). Riktiga genereringar på dhs27 är OK — säsongsdatan är påhittad och raderas före LAN:et.
- **Före push eller påhittad GSI: kolla `/api/diag` (`gsi` → lastState/lastSeenAgoSec) att ingen match pågår.** En push startar om servern och nollar GSI-minnet; påhittad GSI till senaste strat förstörde notiserna i en riktig match 2026-12-19.
- Be inte Oskar spela bara för att testa. Hans exempel är illustrationer, inte specifikationer — använd neutrala platshållare i promptar.
- Stabilitet är viktigast. Appen räknar **ingen totalpoäng** (Oskar för poängen själv utanför appen).
- server.js och server-lanstrat.js ska vara identiska (`cp server.js server-lanstrat.js`), kör `node .claude/skills/radslag/check-syntax.js` (ska säga GRONT).
- Avslöja inte vilken spelare Oskar är. Elsa är den enda andra som vet om projektet.

**Testverktyg** i `..\lanstrat-tools` (utanför repot, Playwright + pngjs), lösenordet i miljövariabeln `DHS27_PASSWORD`:
`gen-test.js N bild.png` (env `PICK="A,B,C"` väljer spelare), `pages-shot.js`, `strat-view-shot.js`, `hud-shot.js` (lokal rendering), `hud-test.js` (**påhittad GSI — farlig under live-match**), `growth-curve.js`, `vision-test.js`.

**Gjort 2026-12-17 – 12-20 (allt pushat):**
- **Live-rad i overlayn** (`updateHud`/`currentHud` i server.js, `#hud` i overlay/index.html): `● 🎯 64,7/76 ●●○ ⚔ +27 Pax −3`. Prick = kontakt med servern. Utmaningen projiceras till slutet av matchen via tillväxtkurvan, mål = nästa nivå (✓ när alla klarade, ≤ för lägre-är-bättre). Hjälteskada visas "efter matchen" (finns inte i GSI). Testad live 2026-12-19.
- **Pris-notisen efter matchen avstängd** (`AWARDS_NOTICE = false`); priserna sparas fortfarande.
- **Länkning tålig mot sen OpenDota:** `pendingOpenDotaId` sparas vid matchslut; `watchOpenDotaParses` (var 3:e min) länkar väntande matcher i upp till 6 h, räknar om när parsning blir klar, och skickar resultat till spelare som saknades i första OpenDota-svaret.
- **Installationen:** en knapp på Trupp ("Installera overlay"), gamla länkar borta. Overlayn startas fristående via WMI så den överlever att fönstret stängs.
- **Menyer/vyer:** se "Menyer och vyer" nedan. Säsong visar spelade hjältar (`actualHeroes`), "Parsning klar" när det är sant, och namnstavningar slås ihop (`normalizePlayer` mot spelarlistan).
- **Spelare:** Gojja (Steam 52591849) och Robin Hood (104565352) tillagda. Hjältepooler överskrivna för alla: Jockwe och SKIIPA alla hjältar; Elsa 54, Pax 81, Gojja 96 (från OpenDota, ≥3–4 matcher); Rutigaskjortan 18, Flabben 16, PUGGE 15 (dold matchdata — bara från era länkade matcher); Robin Hood 0 (dold data).
- **Bex & Bogg** tillagd (app-id 147, slug `bex`, Support/Offlane). Appens hjälte-id är interna, inte OpenDotas.
- **Positioner 1–5 i stratten** (2026-12-20): AI:n ger `positions` i DRAFT_JSON, valideras (1–5, unika), sparas som `match.positions`, visas som "Pos N"-chip i spelarraderna (sorterade efter position) och som "· Pos N" i TV:ns hjälteavslöjande (i positionsordning). Verifierat med riktig generering på dhs27: positionerna sparades och stämde med strategitexten. Skärmbild av chipen i Ny strat-vyn och TV:n är inte tagen.

- **Livesida `/live`** (2026-12-30, fliken Live): ställning, killkurva, spelarna, dueller och utmaningar för den som inte spelar. Samma beräkningar som overlayns live-rad (`trackLive`/`recordLiveSample`/`GET /api/live`). Testad med simulerad GSI lokalt, **inte i en riktig match** — kontrollera att `map.radiant_score`/`dire_score` finns i payloaden (annars visas "–" för kills). En omstart mitt i matchen tappar kurvorna.

**Kvar / öppet inför LAN:et:**
- Rutigaskjortan, Flabben, PUGGE och Robin Hood bör slå på "Expose Public Match Data" (personliga nivåer + bredare pooler). SKIIPA saknar Steam-id. Robin Hood har tom hjältepool.
- Elsa behöver köra om installationen från Trupp för att få live-raden. Oskars egen overlay körs från projektmappen och autostartar inte — kör installationen från Trupp även där.
- Steams GetRealtimeStats ger 400 för vanliga matcher på er nivå → spåret är nedlagt, skärmavläsningen är lösningen. Fiender med cosmetics kan läsas fel (AI-syn testad: 10/20, sämre än template matching 17/20 — inte byggt).
- LAN-utmaningar använder bara grunddata (parsning tar ~11 min, grunddata < 1 min).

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


## Riktig testmatch 2026-12-12 (match 9138671160, All Pick) — resultat

- **Ban-OCR:** alla 9 bans korrekt inom 4 s; planerad hjälte bannad → reserven valdes, utmaningen byttes.
- **Fiende-avläsning (topbar):** korrekt (verifierat mot OpenDota) men först 3:e bilden — 1:a svart
  (övergång till PRE_GAME), 2:a skymd av ett annat fönster. Åtgärdat: väntar 6 s in i PRE_GAME, svarta
  bilder skickas inte (overlay), nytt försök var 12 s, felnotisen visas först när alla försök är slut.
- **Steam GetRealtimeStats:** 400 under HELA matchen → fungerar inte för vanliga matcher. Spåret är dött;
  skärmavläsningen är rätt väg. (RESERV-funktionen ska alltså vara kvar.)
- **GSI hero-id:** dyker upp vid KLICK (pick), inte vid hovring (Oskar, 2026-12-12). id kommer ~9 s före
  namnet. → `followActualPick` kan börja redan i HERO_SELECTION på `hero.id` (ej byggt).
- **OpenDota:** grunddata fanns 18 s efter Dotas POST_GAME. OpenDotas start_time+duration ligger ~4 min
  före verkligt slut — mät alltid från Dotas egen POST_GAME-rad (loggern gör det nu).
- **Auto-länkning (byggd):** GSI POST_GAME → servern hämtar OpenDota, länkar, räknar utmaningar och
  pushar "Din utmaning … Klarad: nivå X" till overlayn; väntar sedan in parsning (2 min-intervall, 90 min)
  och visar resten. Testad end-to-end mot dhs27.
- **latestMatchId återställs vid serverstart** (senaste strat < 4 h). Tidigare glömde varje deploy
  kvällens aktiva strat. Testad.
- **Utmaningskalibrering:** "6000 hero damage" på Bristleback (median ~700/min). Prompterna får nu
  OpenDota-percentiler per hjälte (`/benchmarks`): nivå 1 ≈ p50, 2 ≈ p80, 3 ≈ p95. Obs: percentilerna
  kan ligga över DHS-nivån — justera om nivå 1 blir för svår.
- **Itemtips:** hela planen som notis (30 s) till varje spelare; påminnelser utan minut; minuterna var
  för tidiga (Oskar) → prompten ber om realistiska pub-tider. Jämför mot purchase_log när matchen parsats.
- **Overlay** körs nu från den här klonen (dhsoverlay://-länken pekar hit) och loggar allt i
  `Skrivbord\dhs-realtime-test\<datum>\overlay.txt` + `overlay-bilder\`.

## Balanserade LAN-utmaningar + itemtider (2026-12-12, kväll)

**Problem:** totalvärden (nätvärde, total skada, deaths) följer matchlängden — korrelation 0.5–0.7
mot längd i 596 matcher (Elsa, Pax, Jockwe). En lång förlust gav lätt nivå 3, en kort stomp gjorde den
omöjlig. Fasta nivåer för alla var också orättvisa (Elsa nådde nivå 1 i 32 %, Jockwe nivå 3 i 23 %).

**Lösning (server.js, `CHALLENGE_RATE_METRICS` / `calibrateChallengeLevels` / `finalizeLanChallenge`):**
- LAN-menyn = bara taktmått: GPM, XPM, hjälteskada/min, last hits, denies, kills, assists, deaths per 10 min.
  Healing togs bort (OpenDota-percentilerna ≈ 0 för de flesta hjältar → orimliga nivåer).
- **Servern sätter nivåerna:** spelarens 40 senaste vanliga matcher (ej turbo/leaver/<10 min) räknas om
  till percentil mot respektive hjältes OpenDota-benchmark; nivå 1/2/3 = den nivå spelaren når i
  43 / 17 / 2,5 % av sina matcher, översatt till den hjälte hen ska spela. Utan historik (<15 matcher):
  hjältens percentil 55 / 82 / 97.
- AI:n skriver bara ett slagord; servern lägger till målet ("…: minst 4,8 kills per 10 min").
- Saknas en spelare i AI-svaret, eller kan måttet inte kalibreras, sätter servern ett eget mått.
- Vid hjältebyte med "behåll" räknas nivåerna om för den nya hjälten (inte testat live — kräver GSI).
- **Backtest av den riktiga koden** (`lanstrat-tools/cal-test.js`, walk-forward, 3 spelare × 7 mått ×
  120 matcher): nivå 1/2/3 klarades i 45,2 / 18,9 / 5,1 % (mål 45/20/5), alla celler inom ~8 %-enheter.
- Riktiga genereringar på dhs27 (10 st, 5 spelare): 0 upprepningar inom 3 matcher.
- **Spelare utan OpenDota-historik** (Rutigaskjortan, Flabben, PUGGE: privat profil eller ej
  uppdaterad; Skiipa saknar steamId) får hjältens genomsnittsnivåer — inte personliga.

**Itemtider (`retimeItemTips`):** AI:n väljer items och ordning; servern räknar "senast minut" =
(summa av planens items + 2500) / (förväntad GPM × 0,88). Förväntad GPM = spelarens medianpercentil
på hjältens GPM-kurva. Kalibrerat mot testmatchens `gold_t`. Med den matchens faktiska GPM (393):
Pipe ~19, Crimson ~26 (köptes 26,3), BKB ~41 (köptes 38,8). Uppgraderingar (Vanguard → Crimson)
räknas inte dubbelt. Inte testat i en riktig match än.

## Gjort 2026-12-13

- **`liveMatchId`** (server.js): GSI, overlay, itemtips, påminnelser och auto-länkning jobbar mot
  `liveMatchId`, som bara sätts när en ny match skapas (LAN-strat/pub) och vid omstart. En repris på TV:n
  ändrar bara `latestMatchId`. Nu-sidan visar `liveMatchId`.
- **Utmaningsformat (LAN)** — koden väljer format, AI:n skriver bara slagord:
  - *Revansch*: missade spelaren förra utmaningen (nivå 0) får hen samma mått igen i ~60 % av fallen
    (max 2 per match, aldrig revansch på revansch). Nivåerna räknas om för nya hjälten. Märks REVANSCH
    på TV:n och i Playbook.
  - *Duell*: en per match. AI:n anger position 1–5 per spelare (`pos` på utmaningen; annars gissas
    core/support ur hjältens OpenDota-roller). Paret roterar (alla par innan något upprepas, samma sorts
    roll vid lika). Mått efter roll: core–core GPM/last hits/kills/XPM/deaths, support–support
    assists/deaths/XPM, core–support bara deaths/XPM. Inga skademått: GSI skickar inte skada live.
    Varje spelare får ett eget mål (sin median-percentil omräknad till hjälten); vinner gör den som slår
    sitt mål mest. Lägesrapport i båda duellanternas overlay vid minut 12, 22 och 32 (kräver GSI från
    båda), resultat i overlayn vid auto-länkning, eget kort på TV:ns utmaningsskärm, rad i Playbook,
    och eftersnacket får `duel` i MATCH DATA.
- **Installationsfil för overlayn**: Trupp-sidan → "Installera overlay (Windows)" ger
  `dhs-overlay-installera.bat`. Den hämtar `overlay/install-overlay.ps1` från servern och installerar
  till `%LOCALAPPDATA%\DHS-Overlay`: overlay-filer + config.js, Node (winget) vid behov, Electron,
  GSI-filen i Dota-mappen (hittas via Steams libraryfolders.vdf), autostart via genväg i Autostart,
  startar overlayn och kontrollerar att Steam-kontot känns igen (`/api/overlay/whoami/:id`). Visar OK/FEL
  per steg. Kan köras om för att uppdatera. Delarna som bara läser är testade på speldatorn; hela
  installationen är inte körd (den ändrar autostart och installerar program).
- **Flera matcher samtidigt** (`resolveLiveMatch`, `gsiM` i server.js): varje spelare kopplas till sin
  senaste strat (< 4 h, spelaren i draften). Från STRATEGY_TIME låses Dota-matchid + lag → strat
  (`gsiBinding`), så en strat som görs för nästa gäng inte kapar en pågående match och två av våra gäng
  som möts i samma Dota-match hålls isär. Allt GSI-tillstånd (bans, capture, avläsningshink, itemtips-
  lås, påminnelser, reserv-notiser) ligger per match. Capture-endpoints använder spelarens senast
  upplösta match (`gsiAliasMatch`). `/api/diag` visar bindningar och per-match-tillstånd.
  Testat på dhs27 med falska GSI-payloads (`lanstrat-tools/concurrency-test.js`): två grupper → var sin
  strat; ny strat med en spelare ur pågående match → spelaren stannar i sin match; ny Dota-match → nya
  straten. OBS: bindningarna ligger i minnet — en push/omstart mitt i en match faller tillbaka på
  "senaste strat där spelaren finns".
- **Matchens priser** (`trackAwardStats`/`finalizeGsiAwards`): räknas från varje spelares GSI under
  matchen: Resemästaren (sträcka, TP/respawn-hopp >1500 enheter räknas bort), Fiendeland (andel tid
  på fiendens halva), Nära döden (<10 % HP och tillbaka till 30 % utan att dö), Spöket (tid död),
  Mest fastlåst (stun/hex/silence), Snålvarg (mest oanvänt guld), Jägaren (andel guld från
  hjältekills), Klickmaskinen (kommandon/min). Delas ut ~45 s efter POST_GAME: overlay-notis till
  alla med GSI, `match.gsiAwards`, rad i Playbook och `match_awards` till eftersnacket. Testat med
  simulerad match (`lanstrat-tools/awards-test.js`), inte live. En omstart mitt i en match tappar
  den matchens priser.
- Skärmar som inte är 16:9: ingen ändring. Avläsningen slås ihop över alla datorer (bästa träff per slot),
  och en felproportionerad skärm ger låga scorer som inte tar över.

## Testmatcher 2026-12-13 och 2026-12-17 (två spelare med GSI) — resultat och rättelser
- Fungerade live: bans, eget hjälteval ("Utmaning anpassad till Axe" med nytt slagord), fiendeavläsning,
  hela itemplanen i en notis, skuggduell med lägesrapporter, automatisk länkning (~20 s efter slut),
  matchens priser med två GSI-spelare (~45 s efter slut).
- Itemtider (servern räknar): Axe Blink 12 / köpt 15,9, Blade Mail 17 / 19,2, Crimson 26 / 25,0. Nära nog.
- OpenDota-analys tog 11 min respektive >3 h, så LAN-utmaningar använder bara grunddata.
- Spelare utan GSI (Pax 12-13): `syncActualHeroes` räknar om utmaning och duell mot OpenDotas faktiska hjälte.
- AI-igenkänning av fiendeporträtt med cosmetics testad: 10/20 mot mallmatchningens 17/20. Byggs inte.
- Rättat 12-19: installationslänken ligger på Trupp (gamla GSI-/config-länkarna borta); installationen
  startar overlayn via WMI så den inte dör när fönstret stängs (Elsas dog 12-17); ingen falsk
  "kunde inte generera itemtips" när en lagkamrats bild redan genererar; AI:ns itemsektioner för
  fiendehjältar filtreras bort.
- Overlayn på Oskars dator startar inte automatiskt (körs från repo-mappen via `overlay/start.bat`).
  Enklast: kör installationsfilen även där.

## Menyer och vyer (2026-12-19)
- `matchPlayerRows(m, opts)` i index.html är den enda spelarlistan: Nu, Ny strat (även direkt efter
  generering) och matchvyn. Bild, hjälte, reserv, utmaning + utfall, duell + utfall, itemplan på din rad.
- Efter länkning visas `match.actualHeroes` (OpenDota) i stället för planen, också i Säsong-listan.
- Statistikrutans utmaningsutfall läser serverns `challengeResults` (tidigare egen klientberäkning gav 0).
- Parsningsbevakning i server.js (`watchOpenDotaParses`, var 3:e min): sätter `odParsed`, räknar om
  utfall när parsningen blir klar och fyller i `actualHeroes` på äldre länkade matcher.
- Fliken heter "Ny strat"; Omvänd strategi är dold (`#strat-mode-toggle`, koden finns kvar).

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

## Nu-sidan ombyggd för flera matcher (2026-12-13)

- **"Jag är" per enhet** (`localStorage dhsMe`): sidan öppnar matchen du är med i. Första besöket visar namnknappar.
- **Ett kort per pågående match** (visas när det finns fler än en) med hjältebilder och läge från GSI: Ej startad / Laddar / Hjälteval / Strax igång / Minut N / Klar / Vinst / Förlust. Servern skickar läget i `/api/status` → `live` (Playbook-match-id → state, clock, at). Ligger i minnet, så efter en omstart står det "Ej startad" tills nästa GSI-tick.
- **"★ Din match"** bygger på `/api/status` → `aliasMatch` (samma koppling som GSI-flödet använder), annars din nyaste aktiva strat.
- **Kasserade strats döljs:** ej startad och alla spelare finns i en nyare strat.
- **En rad per spelare:** bild, hjälte, reserv, utmaning. Din rad står först, är markerad och visar din itemplan. Duellen visas ovanför.
- Statusetiketterna (OpenDota/Eftersnack) och knapparna Ny strategi/Säsong är borttagna från Nu. Sidan uppdateras själv var 15:e sekund.
- Testat med påhittad GSI för två grupper och skärmbilder i mobil- och datorbredd (`lanstrat-tools/now-test.js`).

## Dueller för alla + poängunderlag (2026-12-13)

- **Alla spelare duellerar i varje match** (`buildDuels` i server.js). Udda antal → den som blir över får en **skuggduell** mot sin egen normala nivå (vinner om score > 0). Båda typerna är ~50/50, så alla har samma chans till duellpoäng.
- Parning: den som hade skuggduell för längst sedan får skuggan; paren väljs så att de som mötts minst nyligen möts (offline-test: 5 spelare × 15 matcher → alla 10 par exakt 3 gånger, skugga exakt 3 gånger per spelare). Olika mått inom samma match, inte spelarnas egna utmaningsmått.
- Lagras som `match.duels` / `match.duelResults` (samma ordning). Äldre matcher med `duel`/`duelResult` visas och utvärderas som förut (`matchDuels`/`matchDuelsClient`).
- Visas: duellen på varje spelares rad på Nu-sidan, ett kort per duell på TV:ns utmaningsskärm (8 kort ryms på 1080p), alla i matchvyn, lägesrapporter vid minut 12/22/32 till alla duellanter, resultat i overlayn och i eftersnacket (`duels` i studioprompten, server.js + generate-studio.js).
- **Poängunderlag** längst ner på Nu-sidan: per spelare och kväll (createdAt − 6 h) — länkade matcher (+N väntar), vinster, utmaningsnivåsumma, N1·N2·N3, dueller vunna av avgjorda. Tobbe/TOBBE → PUGGE. **Appen räknar ingen totalpoäng** — Oskar för poängen utanför appen.
- Test: `lanstrat-tools/duels-all-test.js` (offline), `duels-shot.js` (skärmbilder Nu + TV).
