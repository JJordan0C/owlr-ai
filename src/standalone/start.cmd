@echo off
chcp 65001 >nul
"%OWLR_HOST_BINARY%" _terminal-done 0
set "OWLR_PREVIOUS_EXIT=0"
:again
"%OWLR_HOST_BINARY%" _terminal-wait
if errorlevel 1 exit /b 1
"%SystemRoot%\System32\cmd.exe" /d /c exit %OWLR_PREVIOUS_EXIT%
call "%OWLR_SESSION_DIR%\job.cmd"
@set "OWLR_PREVIOUS_EXIT=%errorlevel%"
@"%OWLR_HOST_BINARY%" _terminal-done %OWLR_PREVIOUS_EXIT%
@echo off
goto again
