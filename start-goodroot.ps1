$ErrorActionPreference = "Stop"

$port = 8765
$baseUrl = "http://127.0.0.1:$port/"
$root = [System.IO.Path]::GetFullPath($PSScriptRoot)
$rootPrefix = $root.TrimEnd([System.IO.Path]::DirectorySeparatorChar) + [System.IO.Path]::DirectorySeparatorChar
$vaultDirectory = Join-Path $env:LOCALAPPDATA "Goodroot"
$vaultPath = Join-Path $vaultDirectory "vault.json"
$maximumVaultBytes = 25MB
$null = New-Item -ItemType Directory -Path $vaultDirectory -Force
$allowedFiles = @{
    "index.html" = "text/html; charset=utf-8"
    "styles.css" = "text/css; charset=utf-8"
    "app.js" = "text/javascript; charset=utf-8"
    "sw.js" = "text/javascript; charset=utf-8"
    "manifest.webmanifest" = "application/manifest+json; charset=utf-8"
}

try {
    $existing = Invoke-WebRequest -Uri $baseUrl -TimeoutSec 2 -UseBasicParsing
    if ($existing.Content -notmatch "Goodroot") {
        throw "Port $port is already in use by a different application."
    }
    Start-Process $baseUrl
    exit 0
} catch {
    if ($_.Exception.Message -like "Port $port is already in use*") {
        throw
    }
}

$listener = New-Object System.Net.HttpListener
$listener.Prefixes.Add($baseUrl)

try {
    $listener.Start()
    Start-Process $baseUrl
    Write-Host "Goodroot is running at $baseUrl"
    Write-Host "Keep this minimized window open while using the app. Close it to stop Goodroot."

    while ($listener.IsListening) {
        $context = $listener.GetContext()
        $response = $context.Response
        try {
            if ($context.Request.Url.AbsolutePath -eq "/api/vault") {
                $response.AddHeader("X-Content-Type-Options", "nosniff")
                $response.AddHeader("Cache-Control", "no-store")

                if ($context.Request.HttpMethod -eq "GET") {
                    if (Test-Path -LiteralPath $vaultPath -PathType Leaf) {
                        $vaultJson = [System.IO.File]::ReadAllText($vaultPath)
                    } else {
                        $vaultJson = '{"app":"goodroot","envelope":null}'
                    }
                    $bytes = [System.Text.Encoding]::UTF8.GetBytes($vaultJson)
                    $response.StatusCode = 200
                    $response.ContentType = "application/json; charset=utf-8"
                    $response.ContentLength64 = $bytes.Length
                    $response.OutputStream.Write($bytes, 0, $bytes.Length)
                    $response.Close()
                    continue
                }

                if ($context.Request.HttpMethod -ne "PUT") {
                    $response.StatusCode = 405
                    $response.AddHeader("Allow", "GET, PUT")
                    $response.Close()
                    continue
                }

                if ($context.Request.Headers["Origin"] -ne $baseUrl.TrimEnd("/")) {
                    $response.StatusCode = 403
                    $response.Close()
                    continue
                }
                if ($context.Request.ContentType -notmatch "^application/json(?:;|$)") {
                    $response.StatusCode = 415
                    $response.Close()
                    continue
                }
                if ($context.Request.ContentLength64 -gt $maximumVaultBytes) {
                    $response.StatusCode = 413
                    $response.Close()
                    continue
                }

                $memory = New-Object System.IO.MemoryStream
                $context.Request.InputStream.CopyTo($memory)
                if ($memory.Length -gt $maximumVaultBytes) {
                    $memory.Dispose()
                    $response.StatusCode = 413
                    $response.Close()
                    continue
                }
                $vaultJson = [System.Text.Encoding]::UTF8.GetString($memory.ToArray())
                $memory.Dispose()
                try {
                    $payload = ConvertFrom-Json -InputObject $vaultJson -ErrorAction Stop
                    $envelope = $payload.envelope
                    if ($payload.app -ne "goodroot" -or $null -eq $envelope -or
                        $envelope.version -ne 1 -or $envelope.kdf -ne "PBKDF2-SHA-256" -or
                        $envelope.iterations -ne 600000) {
                        throw "Unsupported vault format."
                    }
                    $salt = [Convert]::FromBase64String($envelope.salt)
                    $iv = [Convert]::FromBase64String($envelope.iv)
                    $ciphertext = [Convert]::FromBase64String($envelope.ciphertext)
                    if ($salt.Length -ne 16 -or $iv.Length -ne 12 -or $ciphertext.Length -lt 16) {
                        throw "Invalid encrypted vault data."
                    }
                } catch {
                    $response.StatusCode = 400
                    $response.Close()
                    continue
                }

                $temporaryVaultPath = "$vaultPath.tmp"
                $utf8WithoutBom = New-Object System.Text.UTF8Encoding($false)
                [System.IO.File]::WriteAllText($temporaryVaultPath, $vaultJson, $utf8WithoutBom)
                if (Test-Path -LiteralPath $vaultPath -PathType Leaf) {
                    $previousVaultPath = "$vaultPath.$([guid]::NewGuid().ToString('N')).tmp"
                    [System.IO.File]::Replace($temporaryVaultPath, $vaultPath, $previousVaultPath)
                    Remove-Item -LiteralPath $previousVaultPath -Force
                } else {
                    [System.IO.File]::Move($temporaryVaultPath, $vaultPath)
                }
                $response.StatusCode = 204
                $response.Close()
                continue
            }

            $relativePath = [Uri]::UnescapeDataString($context.Request.Url.AbsolutePath.TrimStart("/"))
            if ([string]::IsNullOrWhiteSpace($relativePath)) {
                $relativePath = "index.html"
            }

            $filename = [System.IO.Path]::GetFileName($relativePath)
            $filePath = [System.IO.Path]::GetFullPath((Join-Path $root $relativePath.Replace("/", [System.IO.Path]::DirectorySeparatorChar)))
            $isWithinRoot = $filePath.StartsWith($rootPrefix, [System.StringComparison]::OrdinalIgnoreCase)
            if (-not $isWithinRoot -or -not $allowedFiles.ContainsKey($filename) -or -not (Test-Path -LiteralPath $filePath -PathType Leaf)) {
                $response.StatusCode = 404
                $response.Close()
                continue
            }

            if ($context.Request.HttpMethod -notin @("GET", "HEAD")) {
                $response.StatusCode = 405
                $response.AddHeader("Allow", "GET, HEAD")
                $response.Close()
                continue
            }

            $bytes = [System.IO.File]::ReadAllBytes($filePath)
            $response.StatusCode = 200
            $response.ContentType = $allowedFiles[$filename]
            $response.ContentLength64 = $bytes.Length
            $response.AddHeader("X-Content-Type-Options", "nosniff")
            if ($context.Request.HttpMethod -eq "GET") {
                $response.OutputStream.Write($bytes, 0, $bytes.Length)
            }
            $response.Close()
        } catch {
            try {
                $response.StatusCode = 500
                $response.Close()
            } catch {
                Write-Host "A local request failed: $($_.Exception.Message)"
            }
        }
    }
} finally {
    if ($listener.IsListening) {
        $listener.Stop()
    }
    $listener.Close()
}
