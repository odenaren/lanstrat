# DHS Playbook - installation av overlayn pa en spelardator (Windows).
# Startas av dhs-overlay-installera.bat som laddas ner fran Playbook (Trupp-sidan).
# Kan koras om hur manga ganger som helst: uppdaterar filerna och kontrollerar allt igen.
#
# Gor: laddar ner overlayn, installerar Node.js vid behov, installerar Electron,
# lagger Dotas GSI-fil pa ratt stalle, startar overlayn automatiskt vid inloggning,
# startar den nu och kontrollerar att servern kanner igen spelarens Steam-konto.
# Overlayn tar bort sig sjalv (app, autostart, GSI-fil) senast 7 dagar efter
# installationen, eller tidigare om ett datum ar satt i Playbooks Admin.
param(
  [Parameter(Mandatory = $true)][string]$Base,
  [Parameter(Mandatory = $true)][string]$PassB64
)
$Pass = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($PassB64))
$ErrorActionPreference = 'Stop'
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
$auth = 'Basic ' + [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes('x:' + $Pass))
$dir = Join-Path $env:LOCALAPPDATA 'DHS-Overlay'
$results = New-Object System.Collections.ArrayList

function Add-Result($ok, $text) { [void]$results.Add([pscustomobject]@{ Ok = $ok; Text = $text }) }
function Get-Dhs($path, $out) { Invoke-WebRequest -UseBasicParsing -Headers @{ Authorization = $auth } -Uri ($Base + $path) -OutFile $out }
function Get-DhsJson($path) { Invoke-RestMethod -UseBasicParsing -Headers @{ Authorization = $auth } -Uri ($Base + $path) }
function Step($t) { Write-Host ''; Write-Host ('== ' + $t) -ForegroundColor Cyan }

Write-Host 'DHS Playbook - installerar overlayn' -ForegroundColor Yellow

# 1. Stoppa en overlay som redan kor fran installationsmappen (bara var egen)
Step 'Forbereder'
New-Item -ItemType Directory -Force $dir | Out-Null
Get-CimInstance Win32_Process -Filter "Name='electron.exe'" -ErrorAction SilentlyContinue |
  Where-Object { $_.ExecutablePath -and $_.ExecutablePath.StartsWith($dir, [StringComparison]::OrdinalIgnoreCase) } |
  ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }

# 2. Overlay-filerna + config.js (med serveradress och losenord)
Step 'Laddar ner overlayn'
try {
  foreach ($f in @('main.js', 'preload.js', 'index.html', 'console-tail.js', 'package.json', 'package-lock.json', 'uninstall-overlay.ps1')) {
    Get-Dhs ('/api/overlay-files/' + $f) (Join-Path $dir $f)
  }
  Get-Dhs '/api/overlay-config' (Join-Path $dir 'config.js')
  Add-Result $true ('Overlayn nedladdad till ' + $dir)
} catch { Add-Result $false ('Kunde inte ladda ner overlayn: ' + $_.Exception.Message); throw }

# 3. Node.js (behovs for att installera Electron)
Step 'Kontrollerar Node.js'
function Update-PathEnv { $env:Path = [Environment]::GetEnvironmentVariable('Path', 'Machine') + ';' + [Environment]::GetEnvironmentVariable('Path', 'User') }
if (-not (Get-Command npm -ErrorAction SilentlyContinue)) {
  Write-Host 'Node.js saknas - installerar via winget (kan ta en minut)...'
  if (Get-Command winget -ErrorAction SilentlyContinue) {
    winget install -e --id OpenJS.NodeJS.LTS --silent --accept-package-agreements --accept-source-agreements | Out-Host
    Update-PathEnv
  }
}
if (-not (Get-Command npm -ErrorAction SilentlyContinue)) {
  Add-Result $false 'Node.js saknas och kunde inte installeras automatiskt. Installera fran https://nodejs.org (LTS) och kor installationen igen.'
} else {
  Add-Result $true ('Node.js ' + (node -v))

  # 4. Electron
  Step 'Installerar Electron (forsta gangen ~100 MB)'
  Push-Location $dir
  try {
    npm install --no-audit --no-fund --loglevel=error | Out-Host
    $exe = Join-Path $dir 'node_modules\electron\dist\electron.exe'
    if (-not (Test-Path $exe)) { node node_modules/electron/install.js | Out-Host }
  } finally { Pop-Location }
  if (Test-Path $exe) { Add-Result $true 'Electron installerad' } else { Add-Result $false 'Electron kunde inte installeras (npm install misslyckades)' }
}
$exe = Join-Path $dir 'node_modules\electron\dist\electron.exe'

# 5. Steam + Dota: GSI-filen
Step 'Letar upp Dota 2'
$steamPath = $null
try { $steamPath = (Get-ItemProperty 'HKCU:\Software\Valve\Steam').SteamPath -replace '/', '\' } catch {}
$dotaDir = $null
$gsiPath = $null
if ($steamPath) {
  $libs = @($steamPath)
  $vdf = Join-Path $steamPath 'steamapps\libraryfolders.vdf'
  if (Test-Path $vdf) {
    Select-String -Path $vdf -Pattern '"path"\s+"([^"]+)"' | ForEach-Object { $libs += ($_.Matches[0].Groups[1].Value -replace '\\\\', '\') }
  }
  foreach ($lib in ($libs | Select-Object -Unique)) {
    if (Test-Path (Join-Path $lib 'steamapps\appmanifest_570.acf')) { $dotaDir = Join-Path $lib 'steamapps\common\dota 2 beta\game\dota'; break }
  }
}
if ($dotaDir -and (Test-Path $dotaDir)) {
  $gsiDir = Join-Path $dotaDir 'cfg\gamestate_integration'
  New-Item -ItemType Directory -Force $gsiDir | Out-Null
  try {
    $gsiPath = Join-Path $gsiDir 'gamestate_integration_dhs.cfg'
    Get-Dhs '/api/gsi-config' $gsiPath
    Add-Result $true 'Dota-installationen hittad, GSI-filen inlagd (galler fran nasta Dota-start)'
  } catch { Add-Result $false ('GSI-filen kunde inte laddas ner: ' + $_.Exception.Message) }
} else {
  Add-Result $false 'Hittade inte Dota 2. Ar Steam och Dota installerat pa den har datorn?'
}

# 6. Vem ar du? (Steam-kontot maste finnas pa en spelare i Playbook)
Step 'Kontrollerar ditt Steam-konto'
$acct = $null
try { $acct = (Get-ItemProperty 'HKCU:\Software\Valve\Steam\ActiveProcess').ActiveUser } catch {}
if (-not $acct -or $acct -eq 0) {
  $lu = if ($steamPath) { Join-Path $steamPath 'config\loginusers.vdf' } else { $null }
  if ($lu -and (Test-Path $lu)) {
    $txt = Get-Content -Raw $lu
    $m = [regex]::Matches($txt, '"(7656\d{13})"\s*\{[^}]*?"MostRecent"\s*"1"')
    if ($m.Count) { $acct = [int64]$m[0].Groups[1].Value - 76561197960265728 }
  }
}
if ($acct -and $acct -ne 0) {
  try {
    $who = Get-DhsJson ('/api/overlay/whoami/' + $acct)
    if ($who.alias) { Add-Result $true ('Steam-kontot kanns igen som ' + $who.alias) }
    else { Add-Result $false ('Steam-kontot (id ' + $acct + ') finns inte pa nagon spelare i Playbook. Be den som kor Playbook lagga in det pa Trupp-sidan.') }
  } catch { Add-Result $false ('Kunde inte fraga servern om Steam-kontot: ' + $_.Exception.Message) }
  # -condebug: valfritt, ger overlayn en extra kontroll att GSI-filen laddas
  $lc = if ($steamPath) { Join-Path $steamPath ('userdata\' + $acct + '\config\localconfig.vdf') } else { $null }
  if ($lc -and (Test-Path $lc) -and (Select-String -Path $lc -Pattern '-condebug' -Quiet)) { Add-Result $true 'Startalternativet -condebug ar satt' }
  else { Add-Result $null 'Valfritt: lagg till -condebug i Dotas startalternativ (Steam > Dota 2 > Egenskaper > Startalternativ)' }
} else {
  Add-Result $false 'Hittade inget inloggat Steam-konto. Logga in i Steam och kor installationen igen.'
}

# 7. Utgangsdatum: senast 7 dagar fran nu, tidigare om Admin satt ett datum.
#    install.json laser overlayn vid varje start (och avinstallationen, for GSI-filens plats).
$installedAt = Get-Date
$expires = $installedAt.AddDays(7)
try {
  $srv = (Get-DhsJson '/api/admin/overlay').expiresAt
  if ($srv) { $srvEnd = [datetime]::ParseExact($srv, 'yyyy-MM-dd', $null).AddDays(1).AddSeconds(-1); if ($srvEnd -lt $expires) { $expires = $srvEnd } }
} catch {}
@{ installedAt = $installedAt.ToUniversalTime().ToString('o'); gsiPath = $gsiPath } | ConvertTo-Json | Set-Content -Encoding UTF8 (Join-Path $dir 'install.json')
$expiresTxt = $expires.ToString('yyyy-MM-dd HH:mm')
if ($expires -le (Get-Date)) {
  Add-Result $false 'Utgangsdatumet som ar satt i Playbooks Admin har redan passerat - overlayn skulle ta bort sig direkt. Be den som kor Playbook flytta datumet.'
} else {
  Add-Result $true ('Overlayn tar bort sig sjalv ' + $expiresTxt + ' (app, autostart och GSI-fil)')
}

# 8. Autostart vid inloggning + starta nu
if ((Test-Path $exe) -and $expires -gt (Get-Date)) {
  Step 'Autostart och start'
  $lnk = Join-Path ([Environment]::GetFolderPath('Startup')) 'DHS Overlay.lnk'
  $sh = New-Object -ComObject WScript.Shell
  $s = $sh.CreateShortcut($lnk)
  $s.TargetPath = $exe
  $s.Arguments = '"' + $dir + '"'
  $s.WorkingDirectory = $dir
  $s.Save()
  # Starta via WMI sa overlayn inte blir ett barn till installationsfonstret.
  # Annars dodar Windows Terminal den nar fonstret stangs (hande 2026-12-17).
  $cmd = '"' + $exe + '" "' + $dir + '"'
  $started = $false
  try { $started = ((Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = $cmd; CurrentDirectory = $dir }).ReturnValue -eq 0) } catch {}
  if (-not $started) { Start-Process explorer.exe -ArgumentList ('"' + $lnk + '"') }
  Start-Sleep -Seconds 4
  $running = Get-CimInstance Win32_Process -Filter "Name='electron.exe'" -ErrorAction SilentlyContinue |
    Where-Object { $_.ExecutablePath -and $_.ExecutablePath.StartsWith($dir, [StringComparison]::OrdinalIgnoreCase) }
  if ($running) { Add-Result $true ('Overlayn kor och startar med Windows fram till ' + $expiresTxt + '. Den ar vilande och kontaktar inte servern nar Dota inte ar igang.') }
  else { Add-Result $false 'Overlayn startade inte' }
}

# 9. Sammanfattning
Write-Host ''
Write-Host '================ RESULTAT ================' -ForegroundColor Yellow
foreach ($r in $results) {
  if ($r.Ok -eq $true) { Write-Host ('  OK    ' + $r.Text) -ForegroundColor Green }
  elseif ($r.Ok -eq $false) { Write-Host ('  FEL   ' + $r.Text) -ForegroundColor Red }
  else { Write-Host ('  TIPS  ' + $r.Text) -ForegroundColor DarkYellow }
}
if (-not ($results | Where-Object { $_.Ok -eq $false })) {
  Write-Host ''
  Write-Host 'Klart! Starta (om) Dota 2 sa laddas GSI-filen.' -ForegroundColor Green
}
Write-Host ''
Write-Host 'Ta bort overlayn tidigare: Playbook > Trupp > "Ta bort overlay" (en fil som tar bort allt).'
