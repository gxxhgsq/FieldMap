@echo off
rem Starts a local web server for FieldMap and opens the project report in the browser.
rem Needs Python 3 (https://www.python.org). Close this window to stop the server.
cd /d "%~dp0dist"
start "" /b cmd /c "timeout /t 2 /nobreak >nul & start http://127.0.0.1:8000/showcase.html"
echo FieldMap is running at http://127.0.0.1:8000/  (close this window to stop it)
python -m http.server 8000 --bind 127.0.0.1
if errorlevel 1 (
  echo.
  echo Could not start the server. Is Python installed, or is port 8000 already in use?
  pause
)
