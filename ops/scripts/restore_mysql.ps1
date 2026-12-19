param(
  [Parameter(Mandatory = $true)][string]$DumpFile,
  [string]$ManifestFile = '',
  [string]$SchemaName = 'hds_rc_disposable_test',
  [string]$CredPath = (Join-Path $env:LOCALAPPDATA 'hds-rc-migrator.cred.xml'),
  [string]$CaPath = (Join-Path $env:LOCALAPPDATA 'hds-mysql84-ca.pem'),
  [string]$MysqlExe = 'C:\Program Files\MySQL\MySQL Server 8.4\bin\mysql.exe',
  [switch]$ConfirmDisposableRestore
)

$ErrorActionPreference = 'Stop'

if ($SchemaName -ne 'hds_rc_disposable_test') {
  throw "REFUSED: Automated restore script is strictly limited to 'hds_rc_disposable_test'. Production restores require DBA-led runbook."
}
if (-not $ConfirmDisposableRestore) {
  throw "REFUSED: Explicit -ConfirmDisposableRestore switch is required before executing restore."
}
if (-not (Test-Path -LiteralPath $DumpFile -PathType Leaf)) { throw "Dump file not found: $DumpFile" }
if (-not (Test-Path -LiteralPath $MysqlExe -PathType Leaf)) { throw "mysql.exe not found: $MysqlExe" }
if (-not (Test-Path -LiteralPath $CredPath -PathType Leaf)) { throw "DPAPI credential file not found: $CredPath" }
if (-not (Test-Path -LiteralPath $CaPath -PathType Leaf))   { throw "Public CA PEM not found: $CaPath" }
if ((Get-Content -LiteralPath $CaPath -Raw) -match 'PRIVATE KEY') { throw "CA file contains PRIVATE KEY — rejected." }

$resolvedManifest = if ($ManifestFile) { $ManifestFile } else { "${DumpFile}.sha256.json" }
if (-not (Test-Path -LiteralPath $resolvedManifest -PathType Leaf)) {
  throw "Integrity manifest not found: $resolvedManifest"
}
$manifest = Get-Content -LiteralPath $resolvedManifest -Raw | ConvertFrom-Json
$actualHash = (Get-FileHash -Algorithm SHA256 -LiteralPath $DumpFile).Hash.ToLowerInvariant()
if ($actualHash -ne $manifest.sha256) {
  throw "CHECKSUM MISMATCH: expected $($manifest.sha256), got $actualHash — restore aborted."
}

$tmpCnf = Join-Path $env:TEMP ("hds-mycnf-" + [guid]::NewGuid().ToString('N') + '.cnf')
$cred = Import-Clixml -LiteralPath $CredPath
try {
  $escapedPass = $cred.GetNetworkCredential().Password.Replace('\', '\\').Replace('"', '\"')
  $cnfContent = @"
[client]
user="$($cred.UserName)"
password="$escapedPass"
host=127.0.0.1
port=3306
"@
  [System.IO.File]::WriteAllText($tmpCnf, $cnfContent, [System.Text.UTF8Encoding]::new($false))
  Remove-Variable escapedPass, cnfContent -ErrorAction SilentlyContinue

  $sqlBytes = Get-Content -LiteralPath $DumpFile -Raw -Encoding UTF8
  $sqlBytes | & $MysqlExe "--defaults-extra-file=$tmpCnf" `
    --protocol=TCP `
    --ssl-mode=VERIFY_IDENTITY `
    "--ssl-ca=$CaPath" `
    --default-character-set=utf8mb4 `
    $SchemaName

  if ($LASTEXITCODE -ne 0) { throw "mysql restore failed with exit code $LASTEXITCODE" }

  [ordered]@{
    ok               = $true
    schema           = $SchemaName
    restoredFrom     = $DumpFile
    verifiedSha256   = $actualHash
    tlsMode          = 'VERIFY_IDENTITY'
  } | ConvertTo-Json -Depth 4
} finally {
  if (Test-Path -LiteralPath $tmpCnf) { Remove-Item -LiteralPath $tmpCnf -Force -ErrorAction SilentlyContinue }
  Remove-Variable cred -ErrorAction SilentlyContinue
}
