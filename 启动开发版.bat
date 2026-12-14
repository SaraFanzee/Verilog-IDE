@echo off
setlocal EnableExtensions DisableDelayedExpansion
chcp 65001 >nul
pushd "%~dp0" || exit /b 1

set "electron=node_modules\electron\dist\electron.exe"
if not exist "%electron%" set "electron=runtime\electron-win\electron.exe"
if not exist "%electron%" (
    echo 找不到 Electron，请在项目目录运行 npm ci 安装开发依赖。
    goto failed
)

echo 正在编译 Verilog IDE 开发版...
rem Use Electron's Node runtime even if the system Node version manager is inactive.
set "ELECTRON_RUN_AS_NODE=1"
"%electron%" scripts\build.mjs
if errorlevel 1 goto failed
set "ELECTRON_RUN_AS_NODE="

echo 正在启动开发版...
start "" "%electron%" . --user-data-dir="%LOCALAPPDATA%\Verilog IDE Dev"
if errorlevel 1 goto failed
popd
exit /b 0

:failed
echo 开发版启动失败，请查看上方错误信息。
popd
pause
exit /b 1
