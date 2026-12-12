# Tyst bakgrundsloggare: svarar Steams GetRealtimeStats for vara vanliga matcher, och NAR syns hjaltarna?
# Startas av en Windows-uppgift vid inloggning (se install-realtime-logger.ps1). Gor ingenting medan Dota ar stangt.
# Under en match: laser serverns id ur console.log, fragar Steam var 15:e sekund och sparar
#   - logg.txt   (en rad per forandring: speltillstand ur console.log + hjalteid fran Steam)
#   - svar_*.json (hela Steam-svaret, bara nar nagot andrats)
# i Skrivbord\dhs-realtime-test\<datum>\. Nyckeln laeses fran anvandarvariabeln STEAM_API_KEY och skrivs aldrig ut.
param(
  [string]$DotaDir = "C:\Program Files (x86)\Steam\steamapps\common\dota 2 beta\game\dota",
  [int]$IntervalSec = 15
)

$log = Join-Path $DotaDir 'console.log'
$baseDir = Join-Path ([Environment]::GetFolderPath('Desktop')) 'dhs-realtime-test'

function Read-Log {
  # Dota haller filen oppen - las med delad atkomst
  $fs = [IO.File]::Open($log, 'Open', 'Read', 'ReadWrite')
  try { $sr = New-Object IO.StreamReader($fs); return $sr.ReadToEnd() } finally { $fs.Close() }
}

$lastSig = $null
while ($true) {
  if (-not (Get-Process dota2 -ErrorAction SilentlyContinue) -or -not (Test-Path $log)) { $lastSig = $null; Start-Sleep -Seconds 30; continue }
  $key = [Environment]::GetEnvironmentVariable('STEAM_API_KEY', 'User')
  $outDir = Join-Path $baseDir (Get-Date -Format 'yyyy-MM-dd')
  New-Item -ItemType Directory -Force -Path $outDir | Out-Null
  $txt = Join-Path $outDir 'logg.txt'

  try { $content = Read-Log } catch { Start-Sleep -Seconds $IntervalSec; continue }
  # console.log skrivs om vid varje Dota-start, sa senaste serverraden hor till denna session
  $m = [regex]::Matches($content, '(\d\d/\d\d \d\d:\d\d:\d\d) LOBBY STATE RUN:.*?MatchID (\d+) at ServerID \[A:1:(\d+):(\d+)\]')
  # Hoppa over en serverrad fran en tidigare Dota-session (om filen inte hunnit skrivas om an)
  $started = (Get-Process dota2 | Sort-Object StartTime | Select-Object -First 1).StartTime
  if ($m.Count -gt 0) {
    $t = [datetime]::ParseExact((Get-Date -Format 'yyyy') + '/' + $m[$m.Count - 1].Groups[1].Value, 'yyyy/MM/dd HH:mm:ss', [Globalization.CultureInfo]::InvariantCulture)
    if ($t -lt $started.AddMinutes(-1)) { $m = @() }
  }
  $st = [regex]::Matches($content, "entering state '(DOTA_GAMERULES_STATE_\w+)'")
  $state = if ($st.Count) { $st[$st.Count - 1].Groups[1].Value -replace 'DOTA_GAMERULES_STATE_', '' } else { '-' }

  if ($m.Count -gt 0 -and $key -and $state -ne 'POST_GAME') {
    $last = $m[$m.Count - 1]
    $matchId = $last.Groups[2].Value
    $sid = [string](([long]1 -shl 56) + ([long]4 -shl 52) + ([long]$last.Groups[4].Value -shl 32) + [long]$last.Groups[3].Value)
    try {
      $r = Invoke-RestMethod -TimeoutSec 15 -Uri ("https://api.steampowered.com/IDOTA2MatchStats_570/GetRealtimeStats/v1/?key=" + $key + "&server_steam_id=" + $sid)
      $heroes = (@($r.teams) | ForEach-Object { (@($_.players) | ForEach-Object { [string]$_.heroid }) -join ',' }) -join ' | '
      $res = "steam OK  game_state=" + $r.match.game_state + "  hjaltar: " + $heroes
      $sig = "$matchId|$state|$res"
      if ($sig -ne $lastSig) {
        $r | ConvertTo-Json -Depth 12 | Out-File -Encoding utf8 (Join-Path $outDir ("svar_" + $matchId + "_" + (Get-Date -Format 'HHmmss') + ".json"))
      }
    } catch {
      $code = if ($_.Exception.Response) { [int]$_.Exception.Response.StatusCode } else { 'inget svar' }
      $res = "steam FEL $code"
      $sig = "$matchId|$state|$res"
    }
    if ($sig -ne $lastSig) {
      Add-Content -Encoding utf8 $txt ((Get-Date -Format 'HH:mm:ss') + "  match $matchId  dota-tillstand=$state  $res")
      $lastSig = $sig
    }
  }
  Start-Sleep -Seconds $IntervalSec
}
