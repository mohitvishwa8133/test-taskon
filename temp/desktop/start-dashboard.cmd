@echo off
rem Starts the TaskON dashboard and opens it in the browser. A second start only opens the page.
rem Close this window to stop the dashboard (and any task it is running).
title TaskON dashboard
cd /d "%~dp0..\.."
node "temp\desktop\dist\server.mjs" --open
