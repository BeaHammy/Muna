param(
    [string]$Email,
    [string]$Password,
    [string]$ListCode = "455344"
)

$root = Split-Path $PSScriptRoot -Parent
$gs = Get-Content "$root\app\google-services.json" -Raw | ConvertFrom-Json
$key = $gs.client[0].api_key[0].current_key
$proj = $gs.project_info.project_id
[xml]$cfg = Get-Content "$root\app\src\main\res\values\firebase_applet_config.xml" -Raw
$named = ($cfg.resources.string | Where-Object { $_.name -eq 'firestore_database_id' }).'#text'

function Call($method, $url, $headers, $body) {
    $a = @('-s', '-w', "`n%{http_code}", '-X', $method)
    foreach ($k in $headers.Keys) { $a += @('-H', "${k}: $($headers[$k])") }
    if ($body) { $a += @('-d', $body) }
    $out = & curl.exe @a $url
    $lines = @($out -split "`n")
    [pscustomobject]@{ Code = $lines[-1].Trim(); Body = ($lines[0..($lines.Count - 2)] -join "`n") }
}

Write-Host "project=$proj  namedDb=$named"
Write-Host "TCP firestore.googleapis.com:443 =" (Test-NetConnection firestore.googleapis.com -Port 443 -WarningAction SilentlyContinue).TcpTestSucceeded

$h = @{}
$uid = $null
if ($Email -and $Password) {
    $body = @{ email = $Email; password = $Password; returnSecureToken = $true } | ConvertTo-Json -Compress
    $r = Call 'POST' "https://identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=$key" @{ 'Content-Type' = 'application/json' } $body
    Write-Host "Auth sign-in: HTTP $($r.Code)"
    if ($r.Code -eq '200') {
        $j = $r.Body | ConvertFrom-Json
        $h['Authorization'] = "Bearer $($j.idToken)"
        $uid = $j.localId
        Write-Host "uid=$uid"
    } else { Write-Host $r.Body }
} else {
    Write-Host "Brak -Email/-Password: test bez logowania (spodziewane 403 na bazie nazwanej)"
}

foreach ($db in @('(default)', $named)) {
    $base = "https://firestore.googleapis.com/v1/projects/$proj/databases/$db/documents"
    $paths = @("lists/$ListCode")
    if ($uid) { $paths += "users/$uid"; $paths += "users/$uid/memberships/$ListCode" }
    foreach ($p in $paths) {
        $r = Call 'GET' "$base/${p}?key=$key" $h $null
        $msg = ''
        try { $msg = ($r.Body | ConvertFrom-Json).error.message } catch {}
        Write-Host "[$db] GET $p -> HTTP $($r.Code) $msg"
    }
}
