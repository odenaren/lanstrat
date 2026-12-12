# Installerar realtime-logger.ps1 som Windows-uppgift som startar dolt vid inloggning (och startar den direkt).
#   Installera:  powershell -ExecutionPolicy Bypass -File install-realtime-logger.ps1
#   Ta bort:     powershell -ExecutionPolicy Bypass -File install-realtime-logger.ps1 -Remove
param([switch]$Remove)

$name = 'DHS realtime-logger'
Stop-ScheduledTask -TaskName $name -ErrorAction SilentlyContinue
Unregister-ScheduledTask -TaskName $name -Confirm:$false -ErrorAction SilentlyContinue
if ($Remove) { Write-Host "Borttagen: $name"; exit 0 }

$script = Join-Path $PSScriptRoot 'realtime-logger.ps1'
$action = New-ScheduledTaskAction -Execute 'conhost.exe' -Argument ('--headless powershell.exe -NoProfile -ExecutionPolicy Bypass -File "' + $script + '"')
$trigger = New-ScheduledTaskTrigger -AtLogOn -User $env:USERNAME
$settings = New-ScheduledTaskSettingsSet -ExecutionTimeLimit ([TimeSpan]::Zero) -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries
Register-ScheduledTask -TaskName $name -Action $action -Trigger $trigger -Settings $settings -Description 'Loggar Steam GetRealtimeStats under Dota-matcher till Skrivbord\dhs-realtime-test' | Out-Null
Start-ScheduledTask -TaskName $name
Write-Host "Installerad och startad: $name"
