$ErrorActionPreference = "Stop"

$port = 8765
$baseUrl = "http://127.0.0.1:$port/"
$root = [System.IO.Path]::GetFullPath($PSScriptRoot)
$rootPrefix = $root.TrimEnd([System.IO.Path]::DirectorySeparatorChar) + [System.IO.Path]::DirectorySeparatorChar
$vaultDirectory = Join-Path $env:LOCALAPPDATA "Goodroot"
$vaultPath = Join-Path $vaultDirectory "vault.json"
$maximumVaultBytes = 25MB
$null = New-Item -ItemType Directory -Path $vaultDirectory -Force
$desktopPath = [Environment]::GetFolderPath("Desktop")
if ($desktopPath) {
    $shell = New-Object -ComObject WScript.Shell
    $shortcut = $shell.CreateShortcut((Join-Path $desktopPath "Momentum.lnk"))
    $shortcut.TargetPath = Join-Path $env:WINDIR "System32\wscript.exe"
    $shortcut.Arguments = "`"$(Join-Path $root 'Launch Momentum.vbs')`""
    $shortcut.WorkingDirectory = $root
    $shortcut.Description = "Launch your private local Momentum finance tracker"
    $shortcut.IconLocation = "$(Join-Path $root 'assets\momentum-icon.ico'),0"
    $shortcut.Save()

    foreach ($legacyName in @("Everroot.lnk", "Goodroot.lnk")) {
        $legacyShortcutPath = Join-Path $desktopPath $legacyName
        if (Test-Path $legacyShortcutPath) {
            $legacyShortcut = $shell.CreateShortcut($legacyShortcutPath)
            if ($legacyShortcut.WorkingDirectory -eq $root -and
                $legacyShortcut.TargetPath -in @(
                    (Join-Path $root "Start Everroot.bat"),
                    (Join-Path $root "Start Goodroot.bat")
                )) {
                Remove-Item -LiteralPath $legacyShortcutPath
            }
        }
    }
}
$allowedFiles = @{
    "index.html" = "text/html; charset=utf-8"
    "styles.css" = "text/css; charset=utf-8"
    "app.js" = "text/javascript; charset=utf-8"
    "sw.js" = "text/javascript; charset=utf-8"
    "manifest.webmanifest" = "application/manifest+json; charset=utf-8"
    "goodroot-icon.svg" = "image/svg+xml"
    "goodroot-icon-192.png" = "image/png"
    "goodroot-icon-512.png" = "image/png"
    "goodroot-icon.ico" = "image/vnd.microsoft.icon"
    "momentum-icon.svg" = "image/svg+xml"
    "momentum-icon-192.png" = "image/png"
    "momentum-icon-512.png" = "image/png"
    "momentum-icon.ico" = "image/vnd.microsoft.icon"
}

try {
    $existing = Invoke-WebRequest -Uri $baseUrl -TimeoutSec 2 -UseBasicParsing
    if ($existing.Content -notmatch "Momentum") {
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
    Write-Host "Momentum is running at $baseUrl"
    Write-Host "The minimized Momentum window closes automatically after the last app tab is closed."

    $clientSessions = @{}
    $shutdownAt = $null
    $pendingRequest = $null
    while ($listener.IsListening) {
        if ($null -eq $pendingRequest) {
            $pendingRequest = $listener.BeginGetContext($null, $null)
        }
        if (-not $pendingRequest.AsyncWaitHandle.WaitOne(500)) {
            $expiredSessions = @($clientSessions.Keys | Where-Object {
                [DateTimeOffset]::UtcNow - $clientSessions[$_] -gt [TimeSpan]::FromSeconds(20)
            })
            foreach ($expiredId in $expiredSessions) {
                $clientSessions.Remove($expiredId)
            }
            if ($expiredSessions.Count -gt 0 -and $clientSessions.Count -eq 0 -and $null -eq $shutdownAt) {
                $shutdownAt = [DateTimeOffset]::UtcNow.AddSeconds(2)
            }
            if ($clientSessions.Count -gt 0) {
                $shutdownAt = $null
            } elseif ($null -ne $shutdownAt -and [DateTimeOffset]::UtcNow -ge $shutdownAt) {
                $listener.Stop()
                break
            }
            continue
        }
        $context = $listener.EndGetContext($pendingRequest)
        $pendingRequest.AsyncWaitHandle.Dispose()
        $pendingRequest = $null
        $response = $context.Response
        try {
            if ($context.Request.Url.AbsolutePath -eq "/api/session") {
                if ($context.Request.HttpMethod -ne "POST") {
                    $response.StatusCode = 405
                    $response.AddHeader("Allow", "POST")
                    $response.Close()
                    continue
                }
                if ($context.Request.Headers["Origin"] -ne $baseUrl.TrimEnd("/") -or
                    $context.Request.ContentType -notmatch "^application/json(?:;|$)" -or
                    $context.Request.ContentLength64 -gt 1024) {
                    $response.StatusCode = 403
                    $response.Close()
                    continue
                }
                $sessionMemory = New-Object System.IO.MemoryStream
                $context.Request.InputStream.CopyTo($sessionMemory)
                $sessionPayload = [System.Text.Encoding]::UTF8.GetString($sessionMemory.ToArray())
                $sessionMemory.Dispose()
                try {
                    $session = ConvertFrom-Json -InputObject $sessionPayload -ErrorAction Stop
                    $sessionGuid = [guid]::Empty
                    if (-not [guid]::TryParseExact([string]$session.id, "D", [ref]$sessionGuid) -or
                        $session.action -notin @("open", "close")) {
                        throw "Invalid app tab status."
                    }
                } catch {
                    $response.StatusCode = 400
                    $response.Close()
                    continue
                }
                if ($session.action -eq "open") {
                    $clientSessions[$sessionGuid.ToString("D")] = [DateTimeOffset]::UtcNow
                    $shutdownAt = $null
                } else {
                    $clientSessions.Remove($sessionGuid.ToString("D"))
                    if ($clientSessions.Count -eq 0) {
                        $shutdownAt = [DateTimeOffset]::UtcNow.AddSeconds(2)
                    }
                }
                $response.StatusCode = 204
                $response.Close()
                continue
            }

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
