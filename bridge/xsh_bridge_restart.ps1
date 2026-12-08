# xsh_bridge_restart.ps1 - restart the Xshell bridge cleanly (ASCII only).
# Why: the scheduled task may be run while an old bridge still holds port 19527; the new one
# then fails to bind and the old (stale) code keeps serving. Kill previous instances first.
Get-CimInstance Win32_Process -Filter "Name='powershell.exe'" |
  Where-Object { $_.CommandLine -like '*xsh_bridge.ps1*' } |
  ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
Start-Sleep -Milliseconds 1500
# xsh_bridge.ps1 is expected to sit next to this script.
$bridge = Join-Path $PSScriptRoot "xsh_bridge.ps1"
Start-Process -FilePath "powershell.exe" -ArgumentList "-NoProfile","-ExecutionPolicy","Bypass","-WindowStyle","Hidden","-File",$bridge -WindowStyle Hidden
