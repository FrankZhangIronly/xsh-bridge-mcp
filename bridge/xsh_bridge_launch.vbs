' xsh_bridge_launch.vbs - restart Xshell bridge hidden in session 1 (ASCII only).
' Expects xsh_bridge_restart.ps1 in the same folder as this script (default: Desktop).
Set fso = CreateObject("Scripting.FileSystemObject")
Set sh = CreateObject("WScript.Shell")
On Error Resume Next
Dim base, rc
base = sh.ExpandEnvironmentStrings("%USERPROFILE%") & "\Desktop\"
rc = sh.Run("powershell -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File """ & base & "xsh_bridge_restart.ps1""", 0, False)
Dim f
Set f = fso.OpenTextFile(base & "xsh_bridge_launch.log", 8, True)
f.WriteLine Now & " rc=" & rc & " err=" & Err.Number & " " & Err.Description
f.Close