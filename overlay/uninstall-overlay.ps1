# DHS Playbook - tar bort overlayn helt fran en spelardator (Windows).
# Startas antingen av dhs-overlay-avinstallera.bat (Trupp-sidan i Playbook) eller av
# overlayn sjalv nar dess utgangsdatum passerats (da med -Quiet, i ett dolt fonster).
#
# Tar bort: overlay-appen och dess loggar, autostarten, Dotas GSI-fil (sa Dota slutar
# skicka speldata till servern) och dhsoverlay://-lanken. Node.js lamnas kvar eftersom
# det kan anvandas av annat pa datorn.
param([switch]$Quiet)
$ErrorActionPreference = 'Continue'
$dir = Join-Path $env:LOCALAPPDATA 'DHS-Overlay'
$results = New-Object System.Collections.ArrayList
function Add-Result($ok, $text) { [void]$results.Add([pscustomobject]@{ Ok = $ok; Text = $text }) }

if (-not $Quiet) { Write-Host 'DHS Playbook - tar bort overlayn' -ForegroundColor Yellow }

# 1. Stoppa overlayn (bara var egen, fran installationsmappen)
$procs = Get-CimInstance Win32_Process -Filter "Name='electron.exe'" -ErrorAction SilentlyContinue |
  Where-Object { $_.ExecutablePath -and $_.ExecutablePath.StartsWith($dir, [StringComparison]::OrdinalIgnoreCase) }
foreach ($p in $procs) { Stop-Process -Id $p.ProcessId -Force -ErrorAction SilentlyContinue }
if ($procs) { Add-Result $true 'Overlayn stoppad'; Start-Sleep -Seconds 2 }

# 2. Autostart
$lnk = Join-Path ([Environment]::GetFolderPath('Startup')) 'DHS Overlay.lnk'
if (Test-Path $lnk) { Remove-Item -Force $lnk; Add-Result $true 'Autostarten borttagen' }

# 3. GSI-filen: den som installationen sparade + sok igenom alla Steam-bibliotek
$gsiFiles = @()
$info = Join-Path $dir 'install.json'
if (Test-Path $info) {
  try { $j = Get-Content -Raw $info | ConvertFrom-Json; if ($j.gsiPath) { $gsiFiles += $j.gsiPath } } catch {}
}
$steamPath = $null
try { $steamPath = (Get-ItemProperty 'HKCU:\Software\Valve\Steam' -ErrorAction Stop).SteamPath -replace '/', '\' } catch {}
if ($steamPath) {
  $libs = @($steamPath)
  $vdf = Join-Path $steamPath 'steamapps\libraryfolders.vdf'
  if (Test-Path $vdf) {
    Select-String -Path $vdf -Pattern '"path"\s+"([^"]+)"' | ForEach-Object { $libs += ($_.Matches[0].Groups[1].Value -replace '\\\\', '\') }
  }
  foreach ($lib in ($libs | Select-Object -Unique)) {
    $gsiFiles += (Join-Path $lib 'steamapps\common\dota 2 beta\game\dota\cfg\gamestate_integration\gamestate_integration_dhs.cfg')
  }
}
$gsiRemoved = $false
foreach ($f in ($gsiFiles | Select-Object -Unique)) {
  if ($f -and (Test-Path $f)) { Remove-Item -Force $f; $gsiRemoved = $true }
}
if ($gsiRemoved) { Add-Result $true 'GSI-filen borttagen (Dota skickar inte langre speldata, galler fran nasta Dota-start)' }

# 4. dhsoverlay://-lanken
$proto = 'HKCU:\Software\Classes\dhsoverlay'
if (Test-Path $proto) { Remove-Item -Recurse -Force $proto; Add-Result $true 'dhsoverlay://-lanken borttagen' }

# 5. Gamla overlay-loggar pa skrivbordet (fore 2026-12-20 lag de dar). Mappen delas med
#    andra testverktyg, sa bara overlayns egna filer tas bort - och tomma mappar efterat.
$oldLogs = Join-Path ([Environment]::GetFolderPath('Desktop')) 'dhs-realtime-test'
if (Test-Path $oldLogs) {
  $hit = $false
  Get-ChildItem -Directory $oldLogs | ForEach-Object {
    $t = Join-Path $_.FullName 'overlay.txt'; $b = Join-Path $_.FullName 'overlay-bilder'
    if (Test-Path $t) { Remove-Item -Force $t; $hit = $true }
    if (Test-Path $b) { Remove-Item -Recurse -Force $b; $hit = $true }
    if (-not (Get-ChildItem -Force $_.FullName)) { Remove-Item -Force $_.FullName }
  }
  if (-not (Get-ChildItem -Force $oldLogs)) { Remove-Item -Force $oldLogs }
  if ($hit) { Add-Result $true 'Gamla overlay-loggar pa skrivbordet borttagna' }
}

# 6. Sjalva overlay-mappen (inkl. loggar och Electron). Forsok nagra ganger: Windows
#    kan halla filerna last en kort stund efter att processen stoppats.
if (Test-Path $dir) {
  for ($i = 0; $i -lt 10 -and (Test-Path $dir); $i++) {
    Remove-Item -Recurse -Force $dir -ErrorAction SilentlyContinue
    if (Test-Path $dir) { Start-Sleep -Seconds 2 }
  }
  if (Test-Path $dir) { Add-Result $false ('Kunde inte radera ' + $dir + ' helt - starta om datorn och kor avinstallationen igen') }
  else { Add-Result $true 'Overlay-appen och dess loggar borttagna' }
}

if ($Quiet) { exit 0 }

Write-Host ''
Write-Host '================ RESULTAT ================' -ForegroundColor Yellow
if (-not $results.Count) { Write-Host '  Overlayn var inte installerad pa den har datorn - inget att ta bort.' -ForegroundColor Green }
foreach ($r in $results) {
  if ($r.Ok) { Write-Host ('  OK    ' + $r.Text) -ForegroundColor Green }
  else { Write-Host ('  FEL   ' + $r.Text) -ForegroundColor Red }
}
Write-Host ''
Write-Host 'Node.js lamnas kvar (kan anvandas av annat). Ta bort det under Installerade appar om du vill.'
