@echo off
cd /d "%~dp0"
if not exist "best.pt" (
 echo Copy your trained best.pt next to app.py first.
 pause
 exit /b 1
)
if not exist ".venv\Scripts\python.exe" (
 py -3.12 -m venv .venv || goto fail
)
if not exist ".venv\installed.flag" (
 ".venv\Scripts\python.exe" -m pip install -r requirements.txt || goto fail
 echo ok > .venv\installed.flag
)
".venv\Scripts\python.exe" app.py || goto fail
exit /b
:fail
echo Check Python 3.12, the internet connection and any errors above.
pause
