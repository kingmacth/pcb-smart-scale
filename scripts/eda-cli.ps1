param([Parameter(ValueFromRemainingArguments=$true)][string[]]$CliArgs)
$pcbScaleOutput = [IO.Path]::GetTempFileName()
$pcbScaleErrors = [IO.Path]::GetTempFileName()
try {
  $pcbScaleExe = if ($env:PCB_SCALE_EDA_EXE) { $env:PCB_SCALE_EDA_EXE } else { 'D:/Program Files (x86)/lceda-pro/lceda-pro.exe' }
  $pcbScaleQuoted = foreach ($item in $CliArgs) { '"' + ($item -replace '(\\*)"', '$1$1\"' -replace '(\\+)$','$1$1') + '"' }
  $pcbScaleProcess = Start-Process -FilePath $pcbScaleExe -ArgumentList $pcbScaleQuoted -WindowStyle Hidden -Wait -PassThru -RedirectStandardOutput $pcbScaleOutput -RedirectStandardError $pcbScaleErrors
  Get-Content -Encoding UTF8 -LiteralPath $pcbScaleOutput
  Get-Content -Encoding UTF8 -LiteralPath $pcbScaleErrors | Write-Host
  $global:LASTEXITCODE = $pcbScaleProcess.ExitCode
} finally {
  Remove-Item -LiteralPath $pcbScaleOutput,$pcbScaleErrors
}
