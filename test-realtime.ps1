# Testskript: kan vi fa fram motstandarnas hjaltar (och bans) utan skarmavlasning?
# Kor under en riktig match. Testar tva saker:
#  1. Skrivs console.log LIVE (under draften) eller forst nar Dota stangs?
#  2. Vad svarar Steams GetRealtimeStats pa matchserverns id under draft/match?
# Kor:  powershell -ExecutionPolicy Bypass -File test-realtime.ps1
# Nyckeln skrivs aldrig ut och sparas inte i filerna.
param(
  [string]$DotaDir = "C:\Program Files (x86)\Steam\steamapps\common\dota 2 beta\game\dota",
  [int]$IntervalSec = 10
)

$log = Join-Path $DotaDir 'console.log'
if (-not (Test-Path $log)) { Write-Host "Hittar inte $log" -ForegroundColor Red; exit 1 }

$key = $env:STEAM_API_KEY
if (-not $key) {
  $sec = Read-Host "Steam Web API-nyckel (syns inte nar du skriver)" -AsSecureString
  $key = [Runtime.InteropServices.Marshal]::PtrToStringAuto([Runtime.InteropServices.Marshal]::SecureStringToBSTR($sec))
}

$outDir = Join-Path ([Environment]::GetFolderPath('Desktop')) 'dhs-realtime-test'
New-Item -ItemType Directory -Force -Path $outDir | Out-Null
Write-Host "Sparar svar i $outDir" -ForegroundColor Cyan
Write-Host "Starta/ko en match. Ctrl+C for att avsluta.`n"

function Read-Log {
  # Dota haller filen oppen - las med delad atkomst
  $fs = [IO.File]::Open($log, 'Open', 'Read', 'ReadWrite')
  try { $sr = New-Object IO.StreamReader($fs); return $sr.ReadToEnd() } finally { $fs.Close() }
}

$lastLen = -1; $lastSid = $null; $n = 0
while ($true) {
  $now = Get-Date -Format 'HH:mm:ss'
  # Faktisk langd via oppen strom - Get-Item/LastWriteTime uppdateras ofta inte medan Dota haller filen oppen
  $fs0 = [IO.File]::Open($log, 'Open', 'Read', 'ReadWrite'); $len = $fs0.Length; $fs0.Close()
  if ($len -ne $lastLen) {
    Write-Host "[$now] console.log: $len bytes" -ForegroundColor DarkGray
    $lastLen = $len
  }

  $m = [regex]::Matches((Read-Log), '(\d\d/\d\d \d\d:\d\d:\d\d) LOBBY STATE RUN:.*?MatchID (\d+) at ServerID \[A:1:(\d+):(\d+)\]')
  if ($m.Count -gt 0) {
    $last = $m[$m.Count - 1]
    $sid = [string](([long]1 -shl 56) + ([long]4 -shl 52) + ([long]$last.Groups[4].Value -shl 32) + [long]$last.Groups[3].Value)
    if ($sid -ne $lastSid) {
      Write-Host "[$now] Serverrad i loggen: tid $($last.Groups[1].Value), MatchID $($last.Groups[2].Value), server_steam_id $sid" -ForegroundColor Yellow
      $lastSid = $sid
    }
    try {
      $r = Invoke-RestMethod -TimeoutSec 15 -Uri ("https://api.steampowered.com/IDOTA2MatchStats_570/GetRealtimeStats/v1/?key=" + $key + "&server_steam_id=" + $sid)
      $n++
      $file = Join-Path $outDir ("svar_" + (Get-Date -Format 'HHmmss') + ".json")
      $r | ConvertTo-Json -Depth 12 | Out-File -Encoding utf8 $file
      $summary = @()
      foreach ($t in @($r.teams)) {
        $heroes = @($t.players | ForEach-Object { [string]$_.heroid })
        $summary += ("lag " + $t.team_number + ": " + ($heroes -join ','))
      }
      $matchKeys = if ($r.match) { ($r.match.PSObject.Properties.Name -join ',') } else { '-' }
      Write-Host "[$now] Steam svarade ($n): $($summary -join ' | ')" -ForegroundColor Green
      Write-Host "        match-falt: $matchKeys" -ForegroundColor DarkGreen
    } catch {
      $code = if ($_.Exception.Response) { [int]$_.Exception.Response.StatusCode } else { 'inget svar' }
      Write-Host "[$now] Steam-fel: $code $($_.Exception.Message)" -ForegroundColor Red
    }
  } else {
    Write-Host "[$now] Ingen serverrad i loggen an" -ForegroundColor DarkGray
  }
  Start-Sleep -Seconds $IntervalSec
}
