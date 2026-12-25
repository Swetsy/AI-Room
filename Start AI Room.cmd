@echo off
title AI Room
cd /d "%~dp0"
where node >nul 2>nul
if errorlevel 1 (
  echo AI Room needs Node.js 22 or newer.
  echo Get it from https://nodejs.org, install it, then start this again.
  pause
  exit /b 1
)
node -e "process.exit(+process.versions.node.split('.')[0] < 22 ? 1 : 0)"
if errorlevel 1 (
  echo Your Node.js is too old. Get version 22 or newer from https://nodejs.org.
  pause
  exit /b 1
)
node server.mjs %*
if errorlevel 1 pause
