$OutputEncoding = [Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
$owlrJob = Join-Path $env:OWLR_SESSION_DIR 'job.ps1'
function Write-OwlrEnd([int]$code) {
    [Console]::Write(([string][char]30 + $env:OWLR_FRAME_ID + ':' + $code + [char]31))
    [Console]::Out.Flush()
}
$owlrHostProcess = [Diagnostics.Process]::GetProcessById([int]$env:OWLR_HOST_PID)
$owlrGo = [System.Threading.EventWaitHandle]::OpenExisting('Local\owlr-' + $env:OWLR_FRAME_ID)
Write-OwlrEnd 0
$owlrNativeCode = 0
while ($true) {
    # The host signals the event after writing the job: an idle tab uses no CPU.
    while (!$owlrGo.WaitOne(1000)) {
        if ($owlrHostProcess.HasExited) { return }
    }
    $global:owlrJobStatus = $null
    $global:LASTEXITCODE = $owlrNativeCode
    try {
        . $owlrJob | Out-Default
        if ($null -eq $global:owlrJobStatus) { $global:owlrJobStatus = $LASTEXITCODE }
    } catch {
        [Console]::Error.WriteLine($_)
        $global:owlrJobStatus = 1
    }
    $owlrNativeCode = $global:LASTEXITCODE
    Write-OwlrEnd $global:owlrJobStatus
}
