@echo off
rem Puts Lanternfish in the Start menu. Delete that shortcut to undo this.
where node >nul 2>nul
if errorlevel 1 (
  echo Node.js 22 or newer is needed. Get it from https://nodejs.org and try again.
  pause
  exit /b 1
)
set "APP=%~dp0"
powershell -NoProfile -Command "$ErrorActionPreference='Stop'; $s=(New-Object -ComObject WScript.Shell).CreateShortcut([IO.Path]::Combine([Environment]::GetFolderPath('Programs'),'Lanternfish.lnk')); $s.TargetPath=(Get-Command node.exe).Source; $s.Arguments='\"'+$env:APP+'server\index.js\" --launch'; $s.WorkingDirectory=$env:APP; $s.IconLocation=$env:APP+'lanternfish.ico'; $s.WindowStyle=7; $s.Description='Unofficial player for Spotify'; $s.Save()"
if errorlevel 1 (
  echo The shortcut could not be made.
  pause
  exit /b 1
)
echo Lanternfish is now in your Start menu.
