& {
  $ErrorActionPreference = 'Stop'
  $ProgressPreference = 'SilentlyContinue'
  Set-StrictMode -Version 2

  $origin = '@ORIGIN@'
  $convexUrl = '@CONVEX_URL@'
  $version = '@VERSION@'
  $scriptSha = '@SCRIPT_SHA@'
  $nodeVersion = '@NODE_VERSION@'
  $nodeShas = @{ @NODE_SHAS@ }
  $publisher = 'CN=OpenJS Foundation, O=OpenJS Foundation, L=San Francisco, S=California, C=US'
  $installRoot = if ($env:AUTOPR_DOCK_HOME) { $env:AUTOPR_DOCK_HOME } else { Join-Path $HOME '.autopr\dock-install' }

  function Fail([string] $message) {
    throw "autopr dock install: $message"
  }

  function Step([string] $message) {
    Write-Host $message
  }

  if ($origin -notmatch '^https://' -and $origin -notmatch '^http://(127\.0\.0\.1|localhost):[0-9]+$') {
    Fail "Autopr must be served over https: $origin"
  }

  $identity = [Security.Principal.WindowsIdentity]::GetCurrent()
  $elevated = (New-Object Security.Principal.WindowsPrincipal($identity)).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
  if ($elevated -and $env:AUTOPR_DOCK_ALLOW_ADMIN -ne '1') {
    Fail 'do not install from a PowerShell started with Run as administrator; threads run commands with this user''s permissions, so install it as the user that should host them'
  }
  if ([Environment]::OSVersion.Version.Build -lt 17763) {
    Fail 'autopr dock needs Windows 10 version 1809 or later'
  }

  $machine = (Get-ItemProperty 'HKLM:\SYSTEM\CurrentControlSet\Control\Session Manager\Environment').PROCESSOR_ARCHITECTURE
  $cpu = switch ($machine) {
    'AMD64' { 'x64' }
    'ARM64' { 'arm64' }
    default { Fail "unsupported architecture $machine" }
  }
  $nodeSha = $nodeShas[$cpu]

  [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12

  function Fetch([string] $url, [string] $out) {
    for ($attempt = 1; $attempt -le 3; $attempt++) {
      try {
        Invoke-WebRequest -Uri $url -OutFile $out -UseBasicParsing -MaximumRedirection 0
        return
      } catch {
        if ($attempt -eq 3) { Fail "download failed: $url ($($_.Exception.Message))" }
        Start-Sleep -Seconds $attempt
      }
    }
  }

  function Get-Digest([string] $path) {
    return (Get-FileHash -Algorithm SHA256 -LiteralPath $path).Hash.ToLowerInvariant()
  }

  function Check([string] $path, [string] $expected, [string] $name) {
    $actual = Get-Digest $path
    if ($actual -ne $expected) { Fail "the checksum of $name does not match: expected $expected, got $actual. Run the installer again" }
  }

  function Move-Directory([string] $from, [string] $to) {
    for ($attempt = 1; ; $attempt++) {
      try {
        [IO.Directory]::Move($from, $to)
        return
      } catch {
        if ($attempt -ge 10) { throw }
        Start-Sleep -Milliseconds (200 * $attempt)
      }
    }
  }

  New-Item -ItemType Directory -Force -Path $installRoot | Out-Null
  $stage = Join-Path $installRoot ('.' + [guid]::NewGuid().ToString('N'))
  New-Item -ItemType Directory -Path (Join-Path $stage 'bin') | Out-Null
  try {
    $program = Join-Path $stage 'autopr-dock.mjs'
    $node = Join-Path $stage 'node.exe'

    Step "Downloading autopr dock $version"
    Fetch "$origin/dock/autopr-dock" $program
    Check $program $scriptSha 'autopr dock'

    foreach ($installed in Get-ChildItem -Path (Join-Path $installRoot '*\node.exe') -ErrorAction SilentlyContinue) {
      if ((Get-Digest $installed.FullName) -eq $nodeSha) {
        Copy-Item -LiteralPath $installed.FullName -Destination $node
        break
      }
    }
    if (-not (Test-Path -LiteralPath $node)) {
      Step "Downloading Node.js $nodeVersion for win32-$cpu"
      Fetch "https://nodejs.org/dist/$nodeVersion/win-$cpu/node.exe" $node
    }
    Check $node $nodeSha 'Node.js'
    Step 'Checking the Authenticode signature'
    $signature = Get-AuthenticodeSignature -LiteralPath $node
    if ($signature.Status -ne 'Valid') { Fail "the Authenticode signature of Node.js is $($signature.Status)" }
    if ($signature.SignerCertificate.Subject -ne $publisher) {
      Fail "Node.js is signed by $($signature.SignerCertificate.Subject), expected $publisher"
    }

    [IO.File]::WriteAllText((Join-Path $stage 'site.json'), "{`"origin`":`"$origin`",`"convexUrl`":`"$convexUrl`"}`n")
    [IO.File]::WriteAllText((Join-Path $stage 'manifest.json'), "{`"version`":`"$version`",`"files`":{`"node.exe`":`"$nodeSha`",`"autopr-dock.mjs`":`"$scriptSha`"}}`n")
    [IO.File]::WriteAllText((Join-Path $stage 'bin\autopr.cmd'), "@`"%~dp0..\node.exe`" `"%~dp0..\autopr-dock.mjs`" %*`r`n")
    & $node $program dock version | Out-Null
    if ($LASTEXITCODE -ne 0) { Fail 'the downloaded program does not run on this machine' }

    $dest = Join-Path $installRoot $version
    Step "Installing to $dest"
    if (Test-Path -LiteralPath $dest) {
      $old = Join-Path $installRoot ('.' + [guid]::NewGuid().ToString('N'))
      try { Move-Directory $dest $old } catch { Fail "autopr dock $version is in use; stop it and run the installer again" }
      Remove-Item -LiteralPath $old -Recurse -Force
    }
    Move-Directory $stage $dest

    $current = Join-Path $installRoot 'current'
    $next = Join-Path $installRoot '.current.new'
    if (Test-Path -LiteralPath $next) { [IO.Directory]::Delete($next) }
    New-Item -ItemType Junction -Path $next -Target $dest | Out-Null
    if (Test-Path -LiteralPath $current) { [IO.Directory]::Delete($current) }
    [IO.Directory]::Move($next, $current)
    foreach ($folder in Get-ChildItem -LiteralPath $installRoot -Directory) {
      if ($folder.Name -ne 'current' -and $folder.Name -ne $version -and (Test-Path -LiteralPath (Join-Path $folder.FullName 'autopr-dock.mjs'))) {
        Remove-Item -LiteralPath $folder.FullName -Recurse -Force -ErrorAction SilentlyContinue
      }
    }

    $bin = Join-Path $current 'bin'
    $installed = & (Join-Path $bin 'autopr.cmd') dock version
    if ($LASTEXITCODE -ne 0) { Fail 'the installed program did not run' }
    Write-Output "Installed autopr dock $installed to $(Join-Path $bin 'autopr.cmd')"

    if (-not (($env:Path -split ';') -contains $bin)) {
      if ($env:AUTOPR_NO_MODIFY_PATH -eq '1') {
        $quoted = $bin.Replace("'", "''")
        Write-Output 'Add it to your PATH, then open a new terminal:'
        Write-Output "  [Environment]::SetEnvironmentVariable('Path', '$quoted;' + [Environment]::GetEnvironmentVariable('Path', 'User'), 'User')"
      } else {
        $key = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey('Environment', $true)
        $userPath = [string] $key.GetValue('Path', '', [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)
        if (-not (($userPath -split ';') -contains $bin)) {
          $kind = if ($userPath) { $key.GetValueKind('Path') } else { [Microsoft.Win32.RegistryValueKind]::ExpandString }
          $key.SetValue('Path', ((@($bin) + @($userPath -split ';' | Where-Object { $_ })) -join ';'), $kind)
          [Environment]::SetEnvironmentVariable('AUTOPR_PATH_CHANGED', $null, 'User')
        }
        $key.Close()
        $env:Path = "$bin;$env:Path"
        Write-Output "Added $bin to your user PATH. This PowerShell and new terminals have it."
      }
    }
    Write-Output 'Run autopr dock in a terminal to pair this machine.'
  } finally {
    if (Test-Path -LiteralPath $stage) { Remove-Item -LiteralPath $stage -Recurse -Force -ErrorAction SilentlyContinue }
  }
}
