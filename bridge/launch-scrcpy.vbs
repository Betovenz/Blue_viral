' Launches scrcpy fully hidden-console. Node's child_process windowsHide only suppresses the
' console of the direct child (scrcpy.exe itself) - it does not propagate to scrcpy's own
' bundled adb.exe subprocess, which still pops a visible cmd window on Windows. WScript.Shell's
' Run(..., 0, False) hides the console for the whole process tree it spawns, which scrcpy's own
' SDL mirror window is unaffected by (that's a separate GUI surface, not a console window).
Dim shell, fileSystem, scrcpyPath, serial, command
If WScript.Arguments.Count < 2 Then WScript.Quit 2
scrcpyPath = WScript.Arguments(0)
serial = WScript.Arguments(1)
Set shell = CreateObject("WScript.Shell")
Set fileSystem = CreateObject("Scripting.FileSystemObject")
shell.CurrentDirectory = fileSystem.GetParentFolderName(scrcpyPath)
command = """" & Replace(scrcpyPath, """", """""") & """ -s """ & Replace(serial, """", """""") & """"
shell.Run command, 0, False
