[CmdletBinding()]
param(
    [switch]$Uninstall,
    [switch]$WebMountOnly
)

$ErrorActionPreference = "Stop"
$WorkflowRoot = Split-Path -Parent $PSScriptRoot
$BridgeRoot = Join-Path $env:LOCALAPPDATA "GeminiBridge"
$Venv = Join-Path $BridgeRoot "install\venv"
$Python = Join-Path $Venv "Scripts\python.exe"
$ExtensionDir = Join-Path $BridgeRoot "extension-chromium"
$DataDir = Join-Path $WorkflowRoot ".data"
$RuntimeFile = Join-Path $DataDir "hub-runtime.json"
$IntegrationState = Join-Path $DataDir "integration.json"
$PolicySnapshot = Join-Path $DataDir "policies.snapshot.json"
$PluginDir = Join-Path $WorkflowRoot "bridge-plugin"
$WebMountDir = Join-Path $WorkflowRoot "web-mount"
$ControlDb = Join-Path $BridgeRoot "control.sqlite3"
$StartScript = Join-Path $BridgeRoot "start-bridge.ps1"
$BridgePort = 47645
$HubPort = 47665
$Utf8 = [System.Text.UTF8Encoding]::new($false)
$ImportMarker = "GEMINI_WEB_WORKFLOW_IMPORT"
$RelayMarker = "GEMINI_WEB_WORKFLOW_RELAY"
$ImportLine = 'import "./workflow_bg_bridge.js"; // GEMINI_WEB_WORKFLOW_IMPORT'
$RelayLine = 'import((globalThis.browser??globalThis.chrome).runtime.getURL("workflow_relay.js")).catch(e=>console.warn("[Workflow] relay load failed",e)); // GEMINI_WEB_WORKFLOW_RELAY'

function Write-JsonFile([string]$Path, $Value) {
    $json = $Value | ConvertTo-Json -Depth 30
    [System.IO.File]::WriteAllText($Path, $json + [Environment]::NewLine, $Utf8)
}

function Test-PortListening([int]$Port) {
    return [bool](netstat -ano | Select-String ":$Port\s+.*LISTENING")
}

function Wait-Port([int]$Port, [int]$Seconds = 45) {
    for ($i = 0; $i -lt ($Seconds * 2); $i++) {
        if (Test-PortListening $Port) { return $true }
        Start-Sleep -Milliseconds 500
    }
    return $false
}

function Wait-BridgeReady([int]$Seconds = 30) {
    $runtime = Join-Path $BridgeRoot "runtime.json"
    for ($i = 0; $i -lt ($Seconds * 2); $i++) {
        if (Test-Path -LiteralPath $runtime) {
            try {
                $state = Get-Content -LiteralPath $runtime -Raw | ConvertFrom-Json
                if ($state.nonce) {
                    $response = Invoke-WebRequest -Uri "http://127.0.0.1:$BridgePort/healthz" `
                        -Headers @{ "x-gemini-bridge-check" = [string]$state.nonce } -UseBasicParsing -TimeoutSec 3
                    if ($response.StatusCode -eq 200) { return $true }
                }
            } catch {}
        }
        Start-Sleep -Milliseconds 500
    }
    return $false
}

function Ensure-HubRuntime {
    New-Item -ItemType Directory -Force -Path $DataDir | Out-Null
    $current = $null
    if (Test-Path -LiteralPath $RuntimeFile) {
        try { $current = Get-Content -LiteralPath $RuntimeFile -Raw | ConvertFrom-Json } catch { $current = $null }
    }
    if ($current -and [string]$current.host -and [int]$current.port -ge 1 -and [int]$current.port -le 65535 -and [string]$current.token -match '^[0-9a-fA-F]{64}$') {
        return [pscustomobject]@{
            host  = [string]$current.host
            port  = [int]$current.port
            token = ([string]$current.token).ToLowerInvariant()
        }
    }
    $token = if ($current -and [string]$current.token -match '^[0-9a-fA-F]{64}$') {
        ([string]$current.token).ToLowerInvariant()
    } else {
        $bytes = $null
        try {
            $bytes = [System.Security.Cryptography.RandomNumberGenerator]::GetBytes(32)
        } catch {
            $rng = [System.Security.Cryptography.RandomNumberGenerator]::Create()
            try {
                $bytes = New-Object -TypeName 'System.Byte[]' -ArgumentList 32
                $rng.GetBytes($bytes)
            } finally {
                $rng.Dispose()
            }
        }
        ($bytes | ForEach-Object { $_.ToString("x2") }) -join ""
    }
    $port = if ($current -and [int]$current.port -ge 1 -and [int]$current.port -le 65535) { [int]$current.port } else { $HubPort }
    $hostName = if ($current -and [string]$current.host) { [string]$current.host } else { "127.0.0.1" }
    Write-JsonFile $RuntimeFile ([ordered]@{ host = $hostName; port = $port; token = $token })
    return [pscustomobject]@{ host = $hostName; port = $port; token = $token }
}

function Install-Plugin {
    if (-not (Test-Path -LiteralPath $Python)) { throw "Gemini Bridge venv Python not found: $Python" }
    $uv = Get-Command uv -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($uv) {
        & $uv.Source pip install --python $Python --no-deps -e $PluginDir
    } else {
        & $Python -m pip install --no-deps -e $PluginDir
    }
    if ($LASTEXITCODE -ne 0) { throw "Editable install failed for $PluginDir" }
}

function Uninstall-Plugin {
    if (-not (Test-Path -LiteralPath $Python)) { return }
    & $Python -m pip uninstall -y gemini-bridge-agy-workflow | Out-Null
}

function Stop-Bridge {
    $targets = @(Get-CimInstance Win32_Process | Where-Object {
        $_.ProcessId -ne $PID -and (
            $_.CommandLine -match 'gemini-bridge(\.exe)?["\s].*serve' -or
            $_.CommandLine -match 'start-bridge\.ps1'
        )
    })
    foreach ($target in $targets) {
        Stop-Process -Id $target.ProcessId -Force -ErrorAction SilentlyContinue
    }
    for ($i = 0; $i -lt 40; $i++) {
        if (-not (Test-PortListening $BridgePort)) { return }
        Start-Sleep -Milliseconds 500
    }
    throw "Gemini Bridge port $BridgePort is still listening after stop."
}

function Start-BridgeDetached {
    if (-not (Test-Path -LiteralPath $StartScript)) { throw "Missing launcher: $StartScript" }
    $command = "`"$env:SystemRoot\System32\WindowsPowerShell\v1.0\powershell.exe`" -NoProfile -ExecutionPolicy Bypass -File `"$StartScript`""
    $result = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = $command }
    if ($result.ReturnValue -ne 0) { throw "Win32_Process Create failed: $($result.ReturnValue)" }
    if (-not (Wait-Port $BridgePort 55)) { throw "Gemini Bridge did not listen on $BridgePort." }
    if (-not (Wait-BridgeReady 30)) { throw "Gemini Bridge did not become ready on $BridgePort." }
}

function Invoke-PythonCode {
    param([string]$Code, [object[]]$Arguments = @())
    $temp = Join-Path $env:TEMP ("gemini-web-workflow-" + [guid]::NewGuid().ToString("N") + ".py")
    [System.IO.File]::WriteAllText($temp, $Code, $Utf8)
    $exitCode = 1
    try {
        & $Python $temp @Arguments
        $exitCode = $LASTEXITCODE
    } finally {
        Remove-Item -LiteralPath $temp -Force -ErrorAction SilentlyContinue
    }
    if ($exitCode -ne 0) { throw "Python helper failed with exit code $exitCode." }
}

function Save-PolicySnapshot {
    if (-not (Test-Path -LiteralPath $ControlDb)) { return }
    $code = @'
import json, sqlite3, sys
db, out = sys.argv[1], sys.argv[2]
con = sqlite3.connect(db)
rows = []
for cid, project, data in con.execute("SELECT cid, project, data FROM policies"):
    try:
        plugins = json.loads(data).get("plugins") or {}
    except Exception:
        plugins = {}
    rows.append({"cid": cid, "project": project, "plugins": plugins})
with open(out, "w", encoding="utf-8") as fh:
    json.dump({"policies": rows}, fh, ensure_ascii=False, indent=2)
'@
    Invoke-PythonCode $code @($ControlDb, $PolicySnapshot)
}

function Restore-PolicyGrants {
    if (-not (Test-Path -LiteralPath $ControlDb) -or -not (Test-Path -LiteralPath $PolicySnapshot)) { return }
    $code = @'
import json, sqlite3, sys, time
db, snap = sys.argv[1], sys.argv[2]
with open(snap, encoding="utf-8") as fh:
    saved = json.load(fh).get("policies", [])
con = sqlite3.connect(db)
changed = 0
for item in saved:
    cid, project = item.get("cid"), item.get("project")
    row = con.execute("SELECT revision, data FROM policies WHERE cid=? AND project=?", (cid, project)).fetchone()
    if not row:
        continue
    data = json.loads(row[1])
    plugins = data.get("plugins") or {}
    backup = item.get("plugins") or {}
    if plugins != {**plugins, **backup}:
        data["plugins"] = {**plugins, **backup}
        con.execute("UPDATE policies SET revision=revision+1, data=? WHERE cid=? AND project=?",
                    (json.dumps(data, ensure_ascii=False), cid, project))
        changed += 1
links = [row[0] for row in con.execute("SELECT DISTINCT cid FROM current_links")]
for cid in links:
    for project, data_raw in con.execute("SELECT project, data FROM policies WHERE cid=?", (cid,)).fetchall():
        data = json.loads(data_raw)
        plugins = data.get("plugins") or {}
        if plugins.get("agy_workflow") == "allow":
            continue
        plugins["agy_workflow"] = "allow"
        data["plugins"] = plugins
        con.execute("UPDATE policies SET revision=revision+1, data=? WHERE cid=? AND project=?",
                    (json.dumps(data, ensure_ascii=False), cid, project))
        changed += 1
con.commit()
print(changed)
'@
    Invoke-PythonCode $code @($ControlDb, $PolicySnapshot)
}

function Remove-PolicyGrant {
    if (-not (Test-Path -LiteralPath $ControlDb)) { return }
    $code = @'
import json, sqlite3, sys
con = sqlite3.connect(sys.argv[1])
for cid, project, raw in con.execute("SELECT cid, project, data FROM policies").fetchall():
    try:
        data = json.loads(raw)
    except Exception:
        continue
    plugins = data.get("plugins") or {}
    if "agy_workflow" in plugins:
        plugins.pop("agy_workflow", None)
        data["plugins"] = plugins
        con.execute("UPDATE policies SET revision=revision+1, data=? WHERE cid=? AND project=?",
                    (json.dumps(data, ensure_ascii=False), cid, project))
con.commit()
'@
    Invoke-PythonCode $code @($ControlDb)
}

function Update-Manifest([switch]$Remove, [int]$Port = 47665) {
    $mode = if ($Remove) { "remove" } else { "add" }
    $code = @'
import json, os, sys
path, mode, state_path, port_text = sys.argv[1], sys.argv[2], sys.argv[3], sys.argv[4]
port = int(port_text)
with open(path, encoding="utf-8") as fh:
    manifest = json.load(fh)
state = {}
if os.path.exists(state_path):
    try:
        with open(state_path, encoding="utf-8") as fh:
            state = json.load(fh)
    except Exception:
        state = {}
resources = ["workflow_relay.js"]
narrow_host = f"http://127.0.0.1:{port}/*"
legacy_host = "http://127.0.0.1/*"
if mode == "add":
    hp = manifest.setdefault("host_permissions", [])
    if state.get("hostPermissionAdded"):
        remove_hosts = {legacy_host}
        if state.get("hostPermissionValue"):
            remove_hosts.add(state["hostPermissionValue"])
        hp = [item for item in hp if item not in remove_hosts]
    added_host = narrow_host not in hp
    if added_host:
        hp.append(narrow_host)
    manifest["host_permissions"] = hp

    groups = manifest.get("web_accessible_resources") or []
    for group in groups:
        group["resources"] = [item for item in (group.get("resources") or []) if item != "workflow_config.json"]
    group = next((g for g in groups if "https://gemini.google.com/*" in (g.get("matches") or [])), None)
    if group is None:
        group = {"resources": [], "matches": ["https://gemini.google.com/*"]}
        groups.append(group)
        manifest["web_accessible_resources"] = groups
    res = group.setdefault("resources", [])
    added = []
    for item in resources:
        if item not in res:
            res.append(item)
            added.append(item)
    state["hostPermissionAdded"] = bool(state.get("hostPermissionAdded") or added_host)
    state["hostPermissionValue"] = narrow_host
    previous = [item for item in state.get("resourcesAdded", []) if item != "workflow_config.json"]
    state["resourcesAdded"] = sorted(set(previous + added))
else:
    remove_hosts = set()
    if state.get("hostPermissionValue"):
        remove_hosts.add(state["hostPermissionValue"])
    if state.get("hostPermissionAdded"):
        remove_hosts.add(legacy_host)
    if remove_hosts:
        hp = manifest.get("host_permissions") or []
        manifest["host_permissions"] = [item for item in hp if item not in remove_hosts]
    remove_res = {"workflow_relay.js", "workflow_config.json"}
    for group in manifest.get("web_accessible_resources") or []:
        group["resources"] = [item for item in (group.get("resources") or []) if item not in remove_res]
    for key in ("hostPermissionAdded", "hostPermissionValue", "resourcesAdded"):
        state.pop(key, None)
with open(path, "w", encoding="utf-8", newline="\n") as fh:
    json.dump(manifest, fh, ensure_ascii=False, indent=2)
    fh.write("\n")
with open(state_path, "w", encoding="utf-8") as fh:
    json.dump(state, fh, ensure_ascii=False, indent=2)
    fh.write("\n")
'@
    Invoke-PythonCode $code @((Join-Path $ExtensionDir "manifest.json"), $mode, $IntegrationState, [string]$Port)
}

function Add-MarkerLine([string]$Path, [string]$Marker, [string]$Line, [switch]$Append) {
    if (-not (Test-Path -LiteralPath $Path)) { throw "Missing extension file: $Path" }
    $text = [System.IO.File]::ReadAllText($Path)
    if ($text.Contains($Marker)) { return }
    $next = if ($Append) { $text.TrimEnd() + "`r`n" + $Line + "`r`n" } else { $Line + "`r`n" + $text }
    [System.IO.File]::WriteAllText($Path, $next, $Utf8)
}

function Remove-MarkerLine([string]$Path, [string]$Marker) {
    if (-not (Test-Path -LiteralPath $Path)) { return }
    $text = [System.IO.File]::ReadAllText($Path)
    if (-not $text.Contains($Marker)) { return }
    $lines = $text -split "`r?`n" | Where-Object { -not $_.Contains($Marker) }
    [System.IO.File]::WriteAllText($Path, ($lines -join "`r`n").TrimEnd() + "`r`n", $Utf8)
}

function Test-FileContentSame([string]$PathA, [string]$PathB) {
    if (-not (Test-Path -LiteralPath $PathA) -or -not (Test-Path -LiteralPath $PathB)) { return $false }
    return (Get-FileHash -LiteralPath $PathA -Algorithm SHA256).Hash -eq (Get-FileHash -LiteralPath $PathB -Algorithm SHA256).Hash
}

function Install-WebMount($runtime) {
    if (-not (Test-Path -LiteralPath $ExtensionDir)) { throw "Gemini Bridge extension dir not found: $ExtensionDir" }
    $shellChanged = $false
    foreach ($name in "workflow_relay.js", "workflow_bg_bridge.js") {
        $src = Join-Path $WebMountDir $name
        $dst = Join-Path $ExtensionDir $name
        if (-not (Test-FileContentSame $src $dst)) {
            Copy-Item -LiteralPath $src -Destination $dst -Force
            $shellChanged = $true
        }
    }
    $cfgPath = Join-Path $ExtensionDir "workflow_config.json"
    $cfgObj = [ordered]@{ port = [int]$runtime.port; token = [string]$runtime.token }
    $cfgText = ($cfgObj | ConvertTo-Json -Depth 10) + [Environment]::NewLine
    $existingCfg = if (Test-Path -LiteralPath $cfgPath) { [System.IO.File]::ReadAllText($cfgPath) } else { "" }
    if ($existingCfg -ne $cfgText) {
        [System.IO.File]::WriteAllText($cfgPath, $cfgText, $Utf8)
    }
    $manifestPath = Join-Path $ExtensionDir "manifest.json"
    $manifestBefore = if (Test-Path -LiteralPath $manifestPath) { (Get-FileHash -LiteralPath $manifestPath -Algorithm SHA256).Hash } else { "" }
    Update-Manifest -Port ([int]$runtime.port)
    $manifestAfter = if (Test-Path -LiteralPath $manifestPath) { (Get-FileHash -LiteralPath $manifestPath -Algorithm SHA256).Hash } else { "" }
    if ($manifestBefore -ne $manifestAfter) { $shellChanged = $true }
    $bgPath = Join-Path $ExtensionDir "background.js"
    $bootPath = Join-Path $ExtensionDir "content_boot.js"
    $bgBefore = if (Test-Path -LiteralPath $bgPath) { [System.IO.File]::ReadAllText($bgPath) } else { "" }
    $bootBefore = if (Test-Path -LiteralPath $bootPath) { [System.IO.File]::ReadAllText($bootPath) } else { "" }
    Add-MarkerLine $bgPath $ImportMarker $ImportLine
    Add-MarkerLine $bootPath $RelayMarker $RelayLine -Append
    if ($bgBefore -ne [System.IO.File]::ReadAllText($bgPath) -or $bootBefore -ne [System.IO.File]::ReadAllText($bootPath)) {
        $shellChanged = $true
    }
    return $shellChanged
}

function Uninstall-WebMount {
    if (Test-Path -LiteralPath $ExtensionDir) {
        Update-Manifest -Remove
        Remove-MarkerLine (Join-Path $ExtensionDir "background.js") $ImportMarker
        Remove-MarkerLine (Join-Path $ExtensionDir "content_boot.js") $RelayMarker
        foreach ($name in "workflow_relay.js", "workflow_bg_bridge.js", "workflow_config.json") {
            Remove-Item -LiteralPath (Join-Path $ExtensionDir $name) -Force -ErrorAction SilentlyContinue
        }
    }
}

New-Item -ItemType Directory -Force -Path $DataDir | Out-Null

if ($Uninstall) {
    Write-Host "[1/4] Removing extension mount..."
    Uninstall-WebMount
    Write-Host "[2/4] Removing agy_workflow policy grant..."
    Remove-PolicyGrant
    Write-Host "[3/4] Uninstalling plugin package..."
    Uninstall-Plugin
    Write-Host "[4/4] Restarting Gemini Bridge..."
    Stop-Bridge
    Start-BridgeDetached
    Remove-Item -LiteralPath $PolicySnapshot -Force -ErrorAction SilentlyContinue
    Write-Host "Gemini Web Workflow integration removed. Reload the browser extension."
    exit 0
}

if ($WebMountOnly) {
    Write-Host "[1/2] Reading Hub runtime config (no Bridge restart)..."
    $runtime = Ensure-HubRuntime
    Write-Host "[2/2] Syncing extension web-mount files only..."
    $shellChanged = Install-WebMount $runtime
    if ($shellChanged) {
        Write-Host "Extension shell updated: click '更新壳·重载扩展' in the Gemini Web capsule (or reload at chrome://extensions)."
    } else {
        Write-Host "Extension shell unchanged: NO browser extension reload needed."
    }
    Write-Host "Hub: http://$($runtime.host):$($runtime.port)  Bridge: untouched (no restart)"
    exit 0
}

Write-Host "[1/5] Ensuring Hub runtime config..."
$runtime = Ensure-HubRuntime

Write-Host "[2/5] Installing editable Bridge plugin..."
Install-Plugin

Write-Host "[3/5] Snapshotting grants and restarting Gemini Bridge..."
Save-PolicySnapshot
Stop-Bridge
Start-BridgeDetached
Restore-PolicyGrants

Write-Host "[4/5] Installing extension relay and config..."
$shellChanged = Install-WebMount $runtime

Write-Host "[5/5] Completed."
if ($shellChanged) {
    Write-Host "Extension shell updated: click '更新壳·重载扩展' in the Gemini Web capsule (or reload at chrome://extensions)."
} else {
    Write-Host "Extension shell unchanged: NO browser extension reload needed."
}
Write-Host "Hub: http://$($runtime.host):$($runtime.port)  Bridge: http://127.0.0.1:$BridgePort"
