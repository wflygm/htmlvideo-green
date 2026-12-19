@echo off
chcp 65001 >nul
setlocal
cd /d "%~dp0"

set "NODE_BIN=node"
if exist "%~dp0runtime\node.exe" set "NODE_BIN=%~dp0runtime\node.exe"
if exist "%~dp0runtime\ffmpeg.exe" set "FFMPEG_PATH=%~dp0runtime\ffmpeg.exe"
if exist "%~dp0runtime\ffprobe.exe" set "FFPROBE_PATH=%~dp0runtime\ffprobe.exe"

"%NODE_BIN%" -e "const net=require('net');const s=net.connect(8787,'127.0.0.1');s.setTimeout(400);const d=c=>{try{s.destroy()}catch(e){};process.exit(c)};s.on('connect',()=>d(0));s.on('timeout',()=>d(1));s.on('error',()=>d(1));"
if not errorlevel 1 (
  echo [Info] Server is already running on port 8787.
  echo [Tip] Run stop.cmd first if you want to restart in LAN mode.
  start "" "http://localhost:8787/?mode=lan"
  pause
  exit /b 0
)

echo [Start] Launching video server in LAN + Mobile mode (0.0.0.0:8787) ...
echo [Runtime] %NODE_BIN%
echo [Tip] Keep this window open. Press Ctrl+C or close this window to stop.
echo [Tip] If phones/PCs cannot connect, allow TCP port 8787 in Windows Firewall.
start "" /b "%NODE_BIN%" -e "const net=require('net');const {spawn}=require('child_process');const p=()=>new Promise(r=>{const s=net.connect(8787,'127.0.0.1');const f=v=>{s.destroy();r(v)};s.setTimeout(300);s.once('connect',()=>f(true));s.once('timeout',()=>f(false));s.once('error',()=>f(false))});(async()=>{const end=Date.now()+15000;while(Date.now()<end){if(await p()){spawn('cmd.exe',['/c','start','','http://localhost:8787/?mode=lan'],{detached:true,stdio:'ignore',windowsHide:true}).unref();process.exit(0)}await new Promise(r=>setTimeout(r,200))}process.exit(0)})()"
"%NODE_BIN%" serve.js --lan
echo.
echo [Stopped] Server exited.
pause
endlocal
