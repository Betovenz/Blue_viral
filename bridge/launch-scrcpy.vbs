' Launches scrcpy fully hidden-console. Node's child_process windowsHide only suppresses the
' console of the direct child (scrcpy.exe itself) - it does not propagate to scrcpy's own
' bundled adb.exe subprocess, which still pops a visible cmd window on Windows. WScript.Shell's
' Run(..., 0, False) hides the console for the whole process tree it spawns, which scrcpy's own
' SDL mirror window is unaffected by (that's a separate GUI surface, not a console window).
Dim shell, fileSystem, processEnvironment, workingDirectory, scrcpyPath, serial, adbServerPort, command
If WScript.Arguments.Count < 2 Then WScript.Quit 2
scrcpyPath = WScript.Arguments(0)
serial = WScript.Arguments(1)
adbServerPort = "5037"
If WScript.Arguments.Count >= 3 Then adbServerPort = WScript.Arguments(2)
Set shell = CreateObject("WScript.Shell")
Set fileSystem = CreateObject("Scripting.FileSystemObject")
Set processEnvironment = shell.Environment("PROCESS")
processEnvironment("ANDROID_ADB_SERVER_PORT") = adbServerPort
workingDirectory = fileSystem.GetParentFolderName(scrcpyPath)
If Len(workingDirectory) > 0 Then
  If fileSystem.FolderExists(workingDirectory) Then shell.CurrentDirectory = workingDirectory
End If
command = """" & Replace(scrcpyPath, """", """""") & """ -s """ & Replace(serial, """", """""") & """"
shell.Run command, 0, False
