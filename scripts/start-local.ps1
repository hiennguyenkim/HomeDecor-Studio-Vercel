#Requires -Version 5.1
<#
  HomeDecor Studio — Short Local Demo Launcher
  Usage:
    npm run local          # Offline-safe (loads real Bank QR from %LOCALAPPDATA% DPAPI if present)
    npm run local:gmail    # Local + real Gmail OAuth2 auto-sync (requires Internet)
  Never prints or hardcodes bank account numbers, passwords, or OAuth tokens.
#>
param(
  [switch]$EnableGmailSync,
  [switch]$DryCheck
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

$RepoDir = Split-Path -Parent $PSScriptRoot
$MetaPath = Join-Path $env:LOCALAPPDATA 'hds-private-bankqr.meta.json'
$BankCredPath = Join-Path $env:LOCALAPPDATA 'hds-private-bankqr-acct.cred.xml'
$GmailCredPath = Join-Path $env:LOCALAPPDATA 'hds-private-gmail-oauth.cred.xml'
$ResendMetaPath = Join-Path $env:LOCALAPPDATA 'hds-private-resend.meta.json'
$ResendCredPath = Join-Path $env:LOCALAPPDATA 'hds-private-resend.cred.xml'
$GoogleMetaPath = Join-Path $env:LOCALAPPDATA 'hds-private-google-oauth.meta.json'
$GoogleCredPath = Join-Path $env:LOCALAPPDATA 'hds-private-google-oauth.cred.xml'

$ClearedVars = @(
  'NODE_ENV', 'STORAGE_DRIVER', 'PORT',
  'FEATURE_BANK_TRANSFER_QR', 'BANK_QR_SIMULATION_ENABLED',
  'BANK_QR_BIN', 'BANK_QR_ACCOUNT_NUMBER', 'BANK_EMAIL_PARSER_ID',
  'BANK_EMAIL_TRUSTED_SENDERS', 'EMAIL_PROVIDER',
  'EMAIL_FROM_ADDRESS', 'RESEND_API_KEY', 'STAFF_OTP_FALLBACK_EMAIL',
  'FEATURE_GOOGLE_OAUTH', 'GOOGLE_OAUTH_CLIENT_ID',
  'GOOGLE_OAUTH_CLIENT_SECRET', 'GOOGLE_OAUTH_REDIRECT_URI',
  'GMAIL_API_SYNC_ENABLED', 'GMAIL_OAUTH_CLIENT_ID',
  'GMAIL_OAUTH_CLIENT_SECRET', 'GMAIL_OAUTH_REFRESH_TOKEN'
)

$env:NODE_ENV = 'development'
$env:STORAGE_DRIVER = 'memory'
$env:PORT = '3100'
$env:FEATURE_BANK_TRANSFER_QR = 'true'
$env:BANK_QR_SIMULATION_ENABLED = 'true'
$env:EMAIL_PROVIDER = 'disabled'

$BankSource = 'fallback-demo'
if ((Test-Path $MetaPath) -and (Test-Path $BankCredPath)) {
  $Meta = Get-Content $MetaPath -Raw | ConvertFrom-Json
  $BankCred = Import-Clixml $BankCredPath
  $AcctNumber = $BankCred.GetNetworkCredential().Password
  if ($Meta.bankQrBin -and $AcctNumber) {
    $env:BANK_QR_BIN = [string]$Meta.bankQrBin
    $env:BANK_QR_ACCOUNT_NUMBER = $AcctNumber
    $env:BANK_EMAIL_PARSER_ID = 'bidv@v1'
    $BankSource = 'dpapi'
    $Tail = if ($AcctNumber.Length -ge 4) { '*' * ($AcctNumber.Length - 4) + $AcctNumber.Substring($AcctNumber.Length - 4) } else { '****' }
  }
}

if ($BankSource -ne 'dpapi') {
  $env:BANK_QR_BIN = '970436'
  $env:BANK_QR_ACCOUNT_NUMBER = '000000123456'
  $env:BANK_EMAIL_PARSER_ID = 'generic_vn_bank@v1'
  $Tail = 'demo'
}

$GmailActive = $false
$GoogleOAuthActive = $false
if ($EnableGmailSync) {
  if ((Test-Path $MetaPath) -and (Test-Path $GmailCredPath)) {
    $Meta = Get-Content $MetaPath -Raw | ConvertFrom-Json
    $GmailCred = Import-Clixml $GmailCredPath
    $env:BANK_EMAIL_TRUSTED_SENDERS = [string]$Meta.trustedSenders
    $env:GMAIL_API_SYNC_ENABLED = 'true'
    $env:GMAIL_OAUTH_CLIENT_ID = [string]$Meta.gmailClientId
    $env:GMAIL_OAUTH_CLIENT_SECRET = $GmailCred.UserName
    $env:GMAIL_OAUTH_REFRESH_TOKEN = $GmailCred.GetNetworkCredential().Password
    $GmailActive = $true
  } else {
    Write-Warning 'Khong tim thay file DPAPI Gmail OAuth trong %LOCALAPPDATA% -> bo qua Gmail sync.'
  }

  if ((Test-Path $ResendMetaPath) -and (Test-Path $ResendCredPath)) {
    $RMeta = Get-Content $ResendMetaPath -Raw | ConvertFrom-Json
    $RCred = Import-Clixml $ResendCredPath
    $env:EMAIL_PROVIDER = 'resend'
    $env:EMAIL_FROM_ADDRESS = [string]$RMeta.fromAddress
    $env:RESEND_API_KEY = $RCred.GetNetworkCredential().Password
    if ($RMeta.staffOtpFallbackEmail) {
      $env:STAFF_OTP_FALLBACK_EMAIL = [string]$RMeta.staffOtpFallbackEmail
    }
  }

  if ((Test-Path $GoogleMetaPath) -and (Test-Path $GoogleCredPath)) {
    $GMeta = Get-Content $GoogleMetaPath -Raw | ConvertFrom-Json
    $GCred = Import-Clixml $GoogleCredPath
    if ($GMeta.clientId) {
      $env:FEATURE_GOOGLE_OAUTH = 'true'
      $env:GOOGLE_OAUTH_CLIENT_ID = [string]$GMeta.clientId
      $env:GOOGLE_OAUTH_CLIENT_SECRET = $GCred.GetNetworkCredential().Password
      $env:GOOGLE_OAUTH_REDIRECT_URI = if ($GMeta.redirectUri) { [string]$GMeta.redirectUri } else { 'http://127.0.0.1:3100/auth/google/callback' }
      $GoogleOAuthActive = $true
    }
  }
}

Write-Host "HomeDecor Studio Local -> http://127.0.0.1:3100"
Write-Host "BankSource=$BankSource | BIN=$($env:BANK_QR_BIN) | TK=$Tail | GmailSync=$GmailActive | GoogleOAuth=$GoogleOAuthActive | DB=memory | EmailOTP=$($env:EMAIL_PROVIDER)"

try {
  Push-Location $RepoDir
  if ($DryCheck) {
    node -e "const { loadConfig } = require('./src/config/env'); const c = loadConfig(process.env); console.log('DRY_CHECK_OK', c.payments.bankQrBin, c.payments.bankEmailParserId, c.payments.gmailApiSyncEnabled);"
  } else {
    npm start
  }
} finally {
  Pop-Location -ErrorAction SilentlyContinue
  foreach ($v in $ClearedVars) {
    Remove-Item "Env:$v" -ErrorAction SilentlyContinue
  }
}
