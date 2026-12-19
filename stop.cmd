@echo off
chcp 65001 >nul
setlocal
cd /d "%~dp0"

powershell -NoProfile -Command "$k=@(); foreach ($c in (Get-NetTCPConnection -LocalPort 8787 -State Listen -EA 0)) { $id = $c.OwningProcess; $p = Get-Process -Id $id -EA 0; if ($p -and $p.ProcessName -eq 'node') { Stop-Process -Id $id -Force -EA 0; $k += $id } }; foreach ($p in (Get-CimInstance Win32_Process -EA 0)) { if ($p.Name -eq 'node.exe' -and $p.CommandLine -match 'serve\.js' -and ($k -notcontains $p.ProcessId)) { Stop-Process -Id $p.ProcessId -Force -EA 0; $k += $p.ProcessId } }; if ($k.Count -gt 0) { Write-Host ('[OK] Stopped serve.js (PID: ' + ($k -join ', ') + ')') } else { Write-Host '[Info] serve.js is not running.' }"
pause
endlocal
