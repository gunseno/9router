param(
  [switch]$Force,
  [switch]$CheckOnly,
  [switch]$NoPush,
  [switch]$NoRelaunch,
  [switch]$AlwaysRelaunch,
  [int]$Port = 20128
)

$ErrorActionPreference = "Stop"

$repoRoot = (Resolve-Path (Join-Path $PSScriptRoot "..")).Path
$dataDir = if ($env:DATA_DIR) { $env:DATA_DIR } else { Join-Path $env:APPDATA "9router" }
$logDir = Join-Path $dataDir "logs"
New-Item -ItemType Directory -Force -Path $logDir | Out-Null
$logFile = Join-Path $logDir "local-sync.log"

function Write-SyncLog {
  param([string]$Message)
  $stamp = Get-Date -Format "yyyy-MM-dd HH:mm:ss"
  $line = "[$stamp] $Message"
  Write-Host $line
  Add-Content -Path $logFile -Value $line -Encoding utf8
}

function Invoke-Checked {
  param(
    [string]$Label,
    [scriptblock]$Command
  )
  Write-SyncLog $Label
  $prevEap = $ErrorActionPreference
  $ErrorActionPreference = "Continue"
  try {
    & $Command 2>&1 | ForEach-Object {
      $text = if ($_ -is [System.Management.Automation.ErrorRecord]) { $_.Exception.Message } else { $_.ToString() }
      if ($text) {
        Write-Host $text
        Add-Content -Path $logFile -Value $text -Encoding utf8
      }
    }
    $exitCode = $LASTEXITCODE
  } finally {
    $ErrorActionPreference = $prevEap
  }
  if ($exitCode -ne 0) {
    throw "$Label failed with exit code $exitCode"
  }
}

$packTempDir = Join-Path $env:TEMP ("9router-local-sync-" + $PID + "-" + (Get-Date -Format "yyyyMMddHHmmss"))

Push-Location $repoRoot
try {
  Write-SyncLog "=== 9Router Local Sync & Update Started ==="
  Write-SyncLog "Repo: $repoRoot | DataDir: $dataDir"

  # Refuse to run on dirty tracked changes so we never lose or mix manual edits
  $dirtyTracked = git status --porcelain --untracked-files=no
  if ($dirtyTracked) {
    throw "Working tree has uncommitted tracked changes:`n$dirtyTracked"
  }

  $branch = (git branch --show-current).Trim()
  if ($branch -ne "antigravity-gzip-fix") {
    throw "Current branch is '$branch'. Switch to 'antigravity-gzip-fix' first."
  }

  # Ensure upstream points to decolua/9router
  $prevEap = $ErrorActionPreference
  $ErrorActionPreference = "Continue"
  $upstreamUrl = (git remote get-url upstream 2>$null)
  $ErrorActionPreference = $prevEap
  if (-not $upstreamUrl) {
    Invoke-Checked "Adding upstream remote (decolua/9router)" { git remote add upstream https://github.com/decolua/9router.git }
  }

  Invoke-Checked "Fetching upstream/master" { git fetch upstream master }
  $aheadCount = [int]((git rev-list --count HEAD..upstream/master).Trim())
  Write-SyncLog "Commits ahead in upstream/master: $aheadCount"

  $inspectJson = node scripts/localUpdateHelper.js inspect $repoRoot $aheadCount ($(if ($Force) { "1" } else { "0" }))
  if ($LASTEXITCODE -ne 0) {
    throw "Failed to inspect local/global version state"
  }
  $inspect = $inspectJson | ConvertFrom-Json
  $installedLabel = if ($inspect.installedVersion) { $inspect.installedVersion } else { "none" }
  Write-SyncLog ("Versions -> repo: v{0}, global: {1}, action: {2} ({3})" -f $inspect.currentVersion, $installedLabel, $inspect.install, $inspect.reason)

  if ($CheckOnly) {
    $prevEap = $ErrorActionPreference
    $ErrorActionPreference = "Continue"
    $mergeTree = git merge-tree --write-tree HEAD upstream/master 2>&1
    $mergeTreeExit = $LASTEXITCODE
    $ErrorActionPreference = $prevEap
    if ($mergeTreeExit -eq 0) {
      Write-SyncLog "CheckOnly: merge preview clean (no conflicts)."
    } else {
      Write-SyncLog "CheckOnly WARNING: upstream merge would conflict:`n$mergeTree"
      exit 2
    }
    exit 0
  }

  if (-not $inspect.install) {
    Write-SyncLog "Already up-to-date. No build or restart needed."
    exit 0
  }

  # Snapshot package manifests to detect dependency changes after merge
  $rootPkgBefore = Get-FileHash (Join-Path $repoRoot "package.json") -Algorithm SHA256
  $cliPkgBefore = Get-FileHash (Join-Path $repoRoot "cli\package.json") -Algorithm SHA256

  if ($aheadCount -gt 0) {
    Write-SyncLog "Merging upstream/master into antigravity-gzip-fix..."
    $prevEap = $ErrorActionPreference
    $ErrorActionPreference = "Continue"
    $mergeOut = git merge --no-edit upstream/master 2>&1
    $mergeExit = $LASTEXITCODE
    $ErrorActionPreference = $prevEap
    $mergeOut | ForEach-Object {
      $text = if ($_ -is [System.Management.Automation.ErrorRecord]) { $_.Exception.Message } else { $_.ToString() }
      Write-Host $text
      Add-Content -Path $logFile -Value $text -Encoding utf8
    }
    if ($mergeExit -ne 0) {
      Write-SyncLog "Merge conflict detected! Aborting merge so local repo & running 9router stay safe."
      $prevEap = $ErrorActionPreference
      $ErrorActionPreference = "Continue"
      git merge --abort 2>$null
      $ErrorActionPreference = $prevEap
      throw "Upstream merge conflicted; resolve manually before updating."
    }
  }

  $rootPkgAfter = Get-FileHash (Join-Path $repoRoot "package.json") -Algorithm SHA256
  $cliPkgAfter = Get-FileHash (Join-Path $repoRoot "cli\package.json") -Algorithm SHA256

  if (-not (Test-Path (Join-Path $repoRoot "node_modules")) -or $rootPkgBefore.Hash -ne $rootPkgAfter.Hash) {
    Invoke-Checked "Installing root dependencies" { npm install --no-audit --no-fund }
  }
  if (-not (Test-Path (Join-Path $repoRoot "cli\node_modules")) -or $cliPkgBefore.Hash -ne $cliPkgAfter.Hash) {
    Invoke-Checked "Installing cli dependencies" { npm --prefix cli install --no-audit --no-fund }
  }

  Invoke-Checked "Running MITM, launcher, build-artifact, and updater unit tests" {
    npx vitest --config tests/vitest.config.js run `
      tests/unit/antigravity-mitm.test.js `
      tests/unit/cli-launcher-process.test.js `
      tests/unit/cli-build-artifacts.test.js `
      tests/unit/github-updater.test.js `
      tests/unit/local-sync-helper.test.js
  }

  Invoke-Checked "Building CLI package" { npm --prefix cli run build }

  New-Item -ItemType Directory -Force -Path $packTempDir | Out-Null
  Invoke-Checked "Packing CLI tarball" { npm pack ./cli --pack-destination $packTempDir }

  $tgz = Get-ChildItem $packTempDir -Filter "*.tgz" | Select-Object -First 1
  if (-not $tgz) {
    throw "Packed tarball not found in $packTempDir"
  }
  $sha256 = (Get-FileHash $tgz.FullName -Algorithm SHA256).Hash.ToLower()
  "$sha256  $($tgz.Name)" | Set-Content "$($tgz.FullName).sha256" -Encoding ascii
  $newVersion = (Get-Content (Join-Path $repoRoot "cli\package.json") -Raw | ConvertFrom-Json).version
  Write-SyncLog "Built $($tgz.Name) (sha256: $($sha256.Substring(0,12))...) for v$newVersion"

  $relaunchMode = if ($NoRelaunch) { "never" } elseif ($AlwaysRelaunch) { "always" } else { "auto" }
  Invoke-Checked "Installing verified package globally (preserving $dataDir)" {
    node scripts/localUpdateHelper.js install $tgz.FullName $sha256 $newVersion $Port $relaunchMode
  }

  if (-not $NoPush) {
    try {
      Invoke-Checked "Pushing updated antigravity-gzip-fix to origin" { git push origin antigravity-gzip-fix }
      $tagName = "v$newVersion"
      $existingTag = git ls-remote --tags origin "refs/tags/$tagName"
      if (-not $existingTag) {
        Invoke-Checked "Creating & pushing tag $tagName to origin" {
          git tag -a $tagName -m "Release $tagName (local verified sync + Antigravity MITM fix)"
          git push origin "refs/tags/$tagName"
        }
      }
    } catch {
      Write-SyncLog "WARNING: Global install succeeded, but push to origin failed: $($_.Exception.Message)"
    }
  }

  Write-SyncLog "=== 9Router Local Sync & Update Completed Successfully (v$newVersion) ==="
} catch {
  Write-SyncLog "ERROR: $($_.Exception.Message)"
  exit 1
} finally {
  Remove-Item -Recurse -Force $packTempDir -ErrorAction SilentlyContinue
  Pop-Location
}
