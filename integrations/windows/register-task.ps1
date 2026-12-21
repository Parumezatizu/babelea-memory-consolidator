param(
  [Parameter(Mandatory = $true)][string]$RepoDir,
  [Parameter(Mandatory = $true)][string]$InputPath,
  [Parameter(Mandatory = $true)][string]$StoreDir,
  [string]$NodeExe = "node",
  [string]$TaskName = "BabeleaMemoryConsolidatorSync"
)

$CliPath = Join-Path $RepoDir "src\cli.mjs"
$Args = "`"$CliPath`" sync --input `"$InputPath`" --store `"$StoreDir`" --max-threads 30"

$Action = New-ScheduledTaskAction -Execute $NodeExe -Argument $Args
$Trigger = New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(1) -RepetitionInterval (New-TimeSpan -Minutes 5)
$Settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable

Register-ScheduledTask -TaskName $TaskName -Action $Action -Trigger $Trigger -Settings $Settings -Force
Write-Host "Registered scheduled task: $TaskName"
