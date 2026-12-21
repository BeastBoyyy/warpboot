# Publishes WarpBoot to GitHub: makes sure the (private) repo exists, pushes main, and creates or updates the
# release with the web build, the guest images and the GPL source bundle. The repo stays private; making it
# public is the owner's decision after review.
#
#   pwsh ./publish.ps1 [-Tag v1.0.0] [-KernelRun <actions run id>]
#
# Needs: gh (signed in), git, node/npm. The guest images come from build/guest (or are downloaded from the
# given Actions run of the `kernel` workflow).
param(
  [string]$Tag = "v1.0.0",
  [string]$KernelRun = ""
)
$ErrorActionPreference = "Stop"
Set-Location $PSScriptRoot

# True if the gh command succeeds. Its stderr must not stop the script: Windows PowerShell 5.1 turns a native
# command's stderr into a terminating error under ErrorActionPreference=Stop.
function Test-Gh([string[]]$argv) {
  $old = $ErrorActionPreference; $ErrorActionPreference = "Continue"
  & gh @argv 2>&1 | Out-Null
  $ok = $LASTEXITCODE -eq 0
  $ErrorActionPreference = $old
  return $ok
}

function Run($exe, [string[]]$argv) {
  & $exe @argv
  if ($LASTEXITCODE -ne 0) { throw "$exe $($argv -join ' ') failed ($LASTEXITCODE)" }
}

$owner = (gh api user --jq .login)
$repo = "$owner/warpboot"

# 1. Repository (private) and push.
if (-not (Test-Gh @("repo", "view", $repo))) {
  Run gh @("repo", "create", $repo, "--private", "--source", ".", "--remote", "origin", "--description", "A RISC-V Linux computer emulated in WebGPU compute shaders: boots Linux in a browser tab, runs thousands of machines on one GPU")
}
$vis = (gh repo view $repo --json visibility --jq .visibility)
Write-Host "repo $repo ($vis)"
Run git @("push", "origin", "main")
Run gh @("repo", "edit", $repo, "--add-topic", "risc-v,webgpu,wgsl,emulator,linux,gpu,compute-shader,differential-testing,riscv32")

# 2. Guest images.
if ($KernelRun) {
  Remove-Item -Recurse -Force build/release-dl -ErrorAction SilentlyContinue
  Run gh @("run", "download", $KernelRun, "-R", $repo, "-n", "guest", "-D", "build/release-dl")
  Run gh @("run", "download", $KernelRun, "-R", $repo, "-n", "gpl-sources", "-D", "build/release-dl")
  Copy-Item build/release-dl/* build/guest/ -Force
}
foreach ($f in @("build/guest/Image", "build/guest/rootfs.cpio", "build/guest/gpl-sources.tar.gz", "build/guest/linux.config", "build/guest/hello.elf", "build/guest/warpmark.elf", "build/guest/warpmark-loop.elf", "build/guest/rsh.elf", "build/guest/booted.snap", "build/media/warpboot-hero.mp4")) {
  if (-not (Test-Path $f)) { throw "missing $f (guest files: run the kernel workflow and pass -KernelRun <id>; video: node bench/record.ts hero)" }
}

# 3. Web build (the page plus the guest images it loads).
Run npm @("ci")
Run npm @("run", "build")
# The page needs only the Image, the ELFs and the snapshot; sources and debug files stay out of the web zip.
Remove-Item dist/gpl-sources.tar.gz, dist/vmlinux, dist/rootfs.cpio, dist/linux.config, dist/hello, dist/SHA256SUMS -Force -ErrorAction SilentlyContinue
New-Item -ItemType Directory -Force build/release | Out-Null
Remove-Item build/release/* -Force -ErrorAction SilentlyContinue
Compress-Archive -Path dist/* -DestinationPath build/release/warpboot-web.zip -Force
Copy-Item build/guest/Image, build/guest/rootfs.cpio, build/guest/linux.config, build/guest/gpl-sources.tar.gz, build/guest/*.elf, build/guest/booted.snap, build/media/warpboot-hero.mp4 build/release/
Get-FileHash build/release/* -Algorithm SHA256 | ForEach-Object { "{0}  {1}" -f $_.Hash.ToLower(), (Split-Path $_.Path -Leaf) } | Set-Content -Encoding utf8 build/release/SHA256SUMS

# 4. Release.
$notes = @"
WarpBoot $Tag

- warpboot-web.zip: the static page (serve the folder over http(s), open index.html in a WebGPU browser)
- Image: Linux 6.12 for rv32ima with the BusyBox/musl initramfs built in (GPL-2.0, see gpl-sources.tar.gz)
- rootfs.cpio: the same initramfs on its own
- linux.config: the exact kernel configuration
- hello.elf, warpmark.elf, warpmark-loop.elf, rsh.elf: the bare-metal test programs (our code, MIT; built from baremetal/)
- booted.snap: a snapshot of the machine at its first shell prompt (for the 1,024-machine wall; needs this Image)
- warpboot-hero.mp4: the README video at full quality (real time: Linux boots to a shell, then 1,024 machines)
- gpl-sources.tar.gz: corresponding source for every GPL component in Image (Buildroot legal-info, Linux source, configs)

Results, limits and how to reproduce them: README.md.
"@
$assets = @(Get-ChildItem build/release | ForEach-Object { $_.FullName })
if (Test-Gh @("release", "view", $Tag, "-R", $repo)) {
  Run gh (@("release", "upload", $Tag, "-R", $repo, "--clobber") + $assets)
  Run gh @("release", "edit", $Tag, "-R", $repo, "--notes", $notes)
} else {
  Run gh (@("release", "create", $Tag, "-R", $repo, "--title", "WarpBoot $Tag", "--notes", $notes) + $assets)
}
$vis = (gh repo view $repo --json visibility --jq .visibility)
Write-Host "published $Tag to $repo (visibility: $vis)"
