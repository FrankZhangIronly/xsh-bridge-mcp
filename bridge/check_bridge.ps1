param([string]$Path)
$errs = $null
$null = [System.Management.Automation.Language.Parser]::ParseFile($Path, [ref]$null, [ref]$errs)
if ($errs) { foreach ($e in $errs) { Write-Output ("LINE " + $e.Extent.StartLineNumber + ": " + $e.Message) }; exit 1 }
Write-Output "SYNTAX OK"
exit 0
