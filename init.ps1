$ErrorActionPreference = 'Stop'
function New-Password {
    $bytes = New-Object byte[] 24
    $rng = [Security.Cryptography.RandomNumberGenerator]::Create()
    try { $rng.GetBytes($bytes) } finally { $rng.Dispose() }
    [BitConverter]::ToString($bytes).Replace('-', '').ToLowerInvariant()
}
$path = Join-Path $PSScriptRoot '.env'
$config = [IO.File]::ReadAllText("$PSScriptRoot/.env.example")
foreach ($key in 'MYSQL_PASSWORD','MYSQL_ROOT_PASSWORD','MONGO_PASSWORD','RABBIT_PASSWORD','REDIS_ADMIN_PASSWORD') {
    $config = $config.Replace("$key=", "$key=$(New-Password)")
}
$stream = [IO.File]::Open($path, [IO.FileMode]::CreateNew)
try {
    $data = [Text.Encoding]::UTF8.GetBytes($config)
    $stream.Write($data, 0, $data.Length)
} finally { $stream.Dispose() }
