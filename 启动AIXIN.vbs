Set WshShell = CreateObject("WScript.Shell")
Set fso = CreateObject("Scripting.FileSystemObject")
scriptDir = fso.GetParentFolderName(WScript.ScriptFullName)
pyScript = scriptDir & "\pc-tool\desktop_app.py"
WshShell.CurrentDirectory = scriptDir & "\pc-tool"

' 优先使用系统 PATH 中的 pythonw.exe，其次尝试 pyw.exe
On Error Resume Next
WshShell.Run "pythonw.exe """ & pyScript & """", 1, False
If Err.Number <> 0 Then
  Err.Clear
  WshShell.Run "pyw.exe -3 """ & pyScript & """", 1, False
End If
On Error GoTo 0
