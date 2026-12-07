$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$target = Join-Path $root 'target'
$triple = 'x86_64-pc-windows-msvc'
$compiler = Join-Path ([Runtime.InteropServices.RuntimeEnvironment]::GetRuntimeDirectory()) 'csc.exe'
if (!(Test-Path -LiteralPath $compiler)) {
    $compiler = Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'
}

& cargo build --locked --release --bin owlr --target $triple --target-dir $target --manifest-path (Join-Path $root 'Cargo.toml')
if ($LASTEXITCODE -ne 0) { throw 'CLI build failed.' }
$exe = Join-Path $target "$triple/release/owlr.exe"
$version = (& $exe --version) -replace '^owlr ', ''
if ($LASTEXITCODE -ne 0 -or $version -notmatch '^\d+\.\d+\.\d+$') { throw 'Cannot determine CLI version.' }
$installer = Join-Path $target "OWLR-Setup-$version-windows-x64.exe"
& $compiler /nologo /target:winexe /platform:x64 /optimize+ /reference:System.Windows.Forms.dll "/resource:$exe,owlr.exe" "/out:$installer" (Join-Path $PSScriptRoot 'WindowsSetup.cs')
if ($LASTEXITCODE -ne 0) { throw 'Installer build failed.' }
Write-Output $installer
