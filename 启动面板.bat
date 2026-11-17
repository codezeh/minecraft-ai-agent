@echo off
setlocal
title MC AI Panel - Start
rem -Fast：产物已最新时只校验不重建（几秒起）；源码真变了会自动回退到完整构建。
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\start-panel.ps1" -Fast
if not errorlevel 1 exit /b 0
set "RC=%errorlevel%"
pause
exit /b %RC%
