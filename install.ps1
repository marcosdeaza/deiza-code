# Deiza Code - https://deiza.org/code
# Sin tildes a proposito: Windows PowerShell 5 lee este archivo sin saber su codificacion.
#   irm https://deiza.org/install.ps1 | iex
#   $env:DEIZA_LINK='<enlace>'; irm https://deiza.org/install.ps1 | iex      (ademas, enlaza este equipo)
$ErrorActionPreference = 'Stop'
$base = 'https://deiza.org/downloads'
[Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
Write-Host "`n  Deiza Code`n"

function Test-Node {
  $cmd = Get-Command node -ErrorAction SilentlyContinue
  if (-not $cmd) { return $false }
  return [int](& node -p 'process.versions.node.split(".")[0]') -ge 18
}
if (-not (Test-Node)) {
  if (Get-Command winget -ErrorAction SilentlyContinue) {
    Write-Host '  Falta Node.js 18 o posterior: lo instalo con winget.'
    winget install --id OpenJS.NodeJS.LTS -e --silent --accept-package-agreements --accept-source-agreements | Out-Null
    $env:Path = [Environment]::GetEnvironmentVariable('Path', 'Machine') + ';' + [Environment]::GetEnvironmentVariable('Path', 'User')
  }
  if (-not (Test-Node)) { Write-Host '  Hace falta Node.js 18 o posterior. Instalalo desde https://nodejs.org y vuelve a ejecutar esto.'; return }
}

$dir = Join-Path $env:LOCALAPPDATA 'DeizaCode\bin'
New-Item -ItemType Directory -Force -Path $dir | Out-Null
$tmp = Join-Path $env:TEMP ("deiza-code-" + [guid]::NewGuid().ToString('N') + '.js')
$info = Invoke-RestMethod "$base/version.json"
Invoke-WebRequest "$base/deiza-code.js" -OutFile $tmp -UseBasicParsing
if ((Get-FileHash $tmp -Algorithm SHA256).Hash.ToLower() -ne $info.sha256) { Remove-Item $tmp; Write-Host '  La descarga no coincide con la publicada. Intentalo de nuevo.'; return }
Move-Item -Force $tmp (Join-Path $dir 'deiza-code.js')
foreach ($name in 'deiza', 'deiza-code') { Set-Content -Path (Join-Path $dir "$name.cmd") -Value "@echo off`r`nnode `"%~dp0deiza-code.js`" %*" -Encoding ASCII }

$userPath = [Environment]::GetEnvironmentVariable('Path', 'User')
if (($userPath -split ';') -notcontains $dir) { [Environment]::SetEnvironmentVariable('Path', "$dir;$userPath", 'User') }
$env:Path = "$dir;$env:Path"
Write-Host "  Instalado en $dir."
if ($env:DEIZA_LINK) { & node (Join-Path $dir 'deiza-code.js') connect $env:DEIZA_LINK; $env:DEIZA_LINK = $null }
else { Write-Host "`n  Abrelo con:  deiza`n" }
