param(
  [string]$SchemaName = 'hds_rc_disposable_test',
  [string]$CredPath = (Join-Path $env:LOCALAPPDATA 'hds-rc-migrator.cred.xml'),
  [string]$CaPath = (Join-Path $env:LOCALAPPDATA 'hds-mysql84-ca.pem'),
  [string]$OutputDir = (Join-Path $env:TEMP 'hds-mysql-backups'),
  [string]$MysqlDumpExe = 'C:\Program Files\MySQL\MySQL Server 8.4\bin\mysqldump.exe',
  [switch]$AllowNonDisposableProductionSchema
)

$ErrorActionPreference = 'Stop'

$forbiddenSchemas = @('mysql', 'information_schema', 'performance_schema', 'sys', 'homedecor_academic_demo')
if ($forbiddenSchemas -contains $SchemaName.ToLowerInvariant()) {
  throw "REFUSED: Schema '$SchemaName' is strictly forbidden."
}
if (-not $AllowNonDisposableProductionSchema -and $SchemaName -ne 'hds_rc_disposable_test') {
  throw "REFUSED: Backup defaults to disposable allowlist 'hds_rc_disposable_test'. Pass -AllowNonDisposableProductionSchema only under authorized Production runbook."
}
if (-not (Test-Path -LiteralPath $MysqlDumpExe -PathType Leaf)) { throw "mysqldump.exe not found: $MysqlDumpExe" }
if (-not (Test-Path -LiteralPath $CredPath -PathType Leaf))     { throw "DPAPI credential file not found: $CredPath" }
if (-not (Test-Path -LiteralPath $CaPath -PathType Leaf))       { throw "Public CA PEM not found: $CaPath" }
if ((Get-Content -LiteralPath $CaPath -Raw) -match 'PRIVATE KEY') { throw "CA file contains PRIVATE KEY — rejected." }

New-Item -ItemType Directory -Path $OutputDir -Force | Out-Null
$stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
$dumpFile = Join-Path $OutputDir "${SchemaName}-${stamp}.sql"
$manifestFile = "${dumpFile}.sha256.json"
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

  # --defaults-extra-file MUST be first argument; --no-tablespaces preserves least-privilege (no PROCESS global priv)
  & $MysqlDumpExe "--defaults-extra-file=$tmpCnf" `
    --protocol=TCP `
    --ssl-mode=VERIFY_IDENTITY `
    "--ssl-ca=$CaPath" `
    --single-transaction `
    --triggers `
    --no-tablespaces `
    --set-gtid-purged=OFF `
    --default-character-set=utf8mb4 `
    "--result-file=$dumpFile" `
    $SchemaName

  if ($LASTEXITCODE -ne 0) { throw "mysqldump failed with exit code $LASTEXITCODE" }

  $sha256 = (Get-FileHash -Algorithm SHA256 -LiteralPath $dumpFile).Hash.ToLowerInvariant()
  $bytes = (Get-Item -LiteralPath $dumpFile).Length
  $manifest = [ordered]@{
    schema      = $SchemaName
    createdAt   = (Get-Date).ToString('yyyy-MM-ddTHH:mm:ss.fffzzz')
    dumpFile    = (Split-Path -Leaf $dumpFile)
    byteLength  = $bytes
    sha256      = $sha256
    tlsMode     = 'VERIFY_IDENTITY'
    consistency = 'single-transaction+triggers+utf8mb4'
  }
  $manifest | ConvertTo-Json -Depth 4 | Set-Content -LiteralPath $manifestFile -Encoding UTF8

  [ordered]@{
    ok           = $true
    schema       = $SchemaName
    dumpFile     = $dumpFile
    manifestFile = $manifestFile
    byteLength   = $bytes
    sha256       = $sha256
  } | ConvertTo-Json -Depth 4
} finally {
  if (Test-Path -LiteralPath $tmpCnf) { Remove-Item -LiteralPath $tmpCnf -Force -ErrorAction SilentlyContinue }
  Remove-Variable cred -ErrorAction SilentlyContinue
}
