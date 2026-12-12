# Installerar de tysta loggarna som Windows-uppgifter som startar dolt vid inloggning (och startar dem direkt):
#   DHS realtime-logger  realtime-logger.ps1 - Steam GetRealtimeStats under matcher
#   DHS gsi-logger       gsi-logger.js       - lokal GSI-mottagare (port 3399) + Dota-cfg som pekar dit
#   Installera:  powershell -ExecutionPolicy Bypass -File install-realtime-logger.ps1
#   Ta bort:     powershell -ExecutionPolicy Bypass -File install-realtime-logger.ps1 -Remove
param(
  [switch]$Remove,
  [string]$DotaDir = "C:\Program Files (x86)\Steam\steamapps\common\dota 2 beta\game\dota"
)

$cfg = Join-Path $DotaDir 'cfg\gamestate_integration\gamestate_integration_dhslogg.cfg'
foreach ($name in 'DHS realtime-logger', 'DHS gsi-logger') {
  Stop-ScheduledTask -TaskName $name -ErrorAction SilentlyContinue
  Unregister-ScheduledTask -TaskName $name -Confirm:$false -ErrorAction SilentlyContinue
}
if ($Remove) {
  Remove-Item $cfg -ErrorAction SilentlyContinue
  Write-Host "Borttagna: uppgifterna och $cfg"; exit 0
}

$trigger = New-ScheduledTaskTrigger -AtLogOn -User $env:USERNAME
$settings = New-ScheduledTaskSettingsSet -ExecutionTimeLimit ([TimeSpan]::Zero) -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries

$ps = Join-Path $PSScriptRoot 'realtime-logger.ps1'
$a1 = New-ScheduledTaskAction -Execute 'conhost.exe' -Argument ('--headless powershell.exe -NoProfile -ExecutionPolicy Bypass -File "' + $ps + '"')
Register-ScheduledTask -TaskName 'DHS realtime-logger' -Action $a1 -Trigger $trigger -Settings $settings -Description 'Loggar Steam GetRealtimeStats under Dota-matcher till Skrivbord\dhs-realtime-test' | Out-Null

$node = (Get-Command node).Source
$js = Join-Path $PSScriptRoot 'gsi-logger.js'
$a2 = New-ScheduledTaskAction -Execute 'conhost.exe' -Argument ('--headless "' + $node + '" "' + $js + '"')
Register-ScheduledTask -TaskName 'DHS gsi-logger' -Action $a2 -Trigger $trigger -Settings $settings -Description 'Loggar GSI hero-blocket under draften till Skrivbord\dhs-realtime-test' | Out-Null

# Tredje GSI-cfg bredvid DHS- och laneight-configen - skickar bara till den lokala loggaren
Set-Content -Encoding ascii $cfg @'
"DHS lokal GSI-logg"
{
    "uri"           "http://127.0.0.1:3399/"
    "timeout"       "5.0"
    "buffer"        "0.1"
    "throttle"      "0.5"
    "heartbeat"     "30.0"
    "data"
    {
        "provider"      "1"
        "map"           "1"
        "player"        "1"
        "hero"          "1"
        "draft"         "1"
    }
}
'@

Start-ScheduledTask -TaskName 'DHS realtime-logger'
Start-ScheduledTask -TaskName 'DHS gsi-logger'
Write-Host "Installerade och startade: DHS realtime-logger, DHS gsi-logger (+ $cfg)"
