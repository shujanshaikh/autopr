#!/usr/bin/env bash
set -euo pipefail

app=$1
shot=$2
export AUTOPR_CONVEX_URL=http://127.0.0.1:3210 AUTOPR_WEB_URL=http://127.0.0.1:3001

"$app" &
pid=$!
sleep "${SMOKE_SECONDS:-15}"

if ! kill -0 "$pid" 2>/dev/null; then
  wait "$pid" && code=0 || code=$?
  echo "Autopr closed by itself with code $code" >&2
  exit 1
fi

case "$(uname -s)" in
  Darwin) screencapture -x "$shot" ;;
  Linux) import -window root "$shot" ;;
  *)
    SHOT=$(cygpath -w "$shot") powershell -NoProfile -Command '
      Add-Type -AssemblyName System.Windows.Forms, System.Drawing
      $area = [System.Windows.Forms.Screen]::PrimaryScreen.Bounds
      $image = New-Object System.Drawing.Bitmap $area.Width, $area.Height
      [System.Drawing.Graphics]::FromImage($image).CopyFromScreen($area.Location, [System.Drawing.Point]::Empty, $area.Size)
      $image.Save($env:SHOT)'
    ;;
esac

if [ "$(uname -s)" != Linux ] && [ "$(uname -s)" != Darwin ]; then
  powershell -NoProfile -Command "Get-Process autopr | Format-Table Name, WorkingSet64, CPU"
else
  ps -o rss=,time= -p "$pid" | awk '{ printf "Memory: %.0f MB, CPU time: %s\n", $1 / 1024, $2 }'
fi
kill "$pid"
