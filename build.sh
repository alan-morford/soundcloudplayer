#!/bin/bash
#
# Build script for the SoundCloud Player webOS app + its audio fetch service.
#
# Two-part package (palm-package's Usage-2 form: package dir, app dir, service
# dir), with packaging/postinst injected into the control archive so the
# service self-registers on the LS2 bus at install time - see that file for
# why that step is mandatory. Same shape as the sibling mlbatbat project.
#
# Run from WSL: uses ar/tar (not available to a plain PowerShell session) and
# shells out to the Windows-only palm-package.bat via powershell.exe.

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
cd "$SCRIPT_DIR"

APP_ID="com.cmcs.playersoundcloud"
APPS_DIR="$SCRIPT_DIR/app"
POSTINST="$SCRIPT_DIR/packaging/postinst"
DEVKIT_DIR="$SCRIPT_DIR/../devkit/SDK/bin"

# index.html loads js/build.js, generated from js/src/*.js - always regenerate
# so a source edit can never be silently left out of the ipk.
"$APPS_DIR/$APP_ID/js/build.sh"

VERSION=$(grep -o '"version"[[:space:]]*:[[:space:]]*"[^"]*"' "$APPS_DIR/$APP_ID/appinfo.json" | cut -d'"' -f4)
IPK_FILE="${APP_ID}_${VERSION}_all.ipk"

echo "Building version: $VERSION"

# Absolute Windows paths - powershell.exe launched from WSL does not inherit
# this script's bash cwd, so relative paths would resolve against whatever
# powershell's own default working directory happens to be.
WIN_APPS_DIR=$(wslpath -w "$APPS_DIR")
WIN_OUT_DIR=$(wslpath -w "$SCRIPT_DIR")
DEVKIT_BIN=$(wslpath -w "$DEVKIT_DIR")

rm -f "$IPK_FILE"

powershell.exe -Command "& '$DEVKIT_BIN\\palm-package.bat' -o '$WIN_OUT_DIR' '$WIN_APPS_DIR\\$APP_ID.package' '$WIN_APPS_DIR\\$APP_ID' '$WIN_APPS_DIR\\$APP_ID.service'"

if [ ! -f "$IPK_FILE" ]; then
	echo "ERROR: palm-package failed - IPK not created"
	exit 1
fi

# Inject postinst into the control archive. palm-package has no option for
# this, so the package is unpacked and rebuilt with ar/tar.
WORKDIR=$(mktemp -d)
trap 'rm -rf "$WORKDIR"' EXIT

cp "$IPK_FILE" "$WORKDIR/"
(cd "$WORKDIR" && ar x "$IPK_FILE")
mkdir -p "$WORKDIR/control_extract"
tar xzf "$WORKDIR/control.tar.gz" -C "$WORKDIR/control_extract"
cp "$POSTINST" "$WORKDIR/control_extract/postinst"
chmod 755 "$WORKDIR/control_extract/postinst" "$WORKDIR/control_extract/control"
tar czf "$WORKDIR/control.tar.gz" -C "$WORKDIR/control_extract" ./control ./postinst

rm -f "$IPK_FILE"
(cd "$WORKDIR" && ar rc "$IPK_FILE" debian-binary control.tar.gz data.tar.gz)
cp "$WORKDIR/$IPK_FILE" "$IPK_FILE"

echo ""
echo "Build successful: $IPK_FILE (postinst injected)"
ls -lh "$IPK_FILE"
ar t "$IPK_FILE"
echo ""
echo "Install: powershell.exe -Command \"& '$DEVKIT_BIN\\palm-install.bat' '$(wslpath -w "$SCRIPT_DIR/$IPK_FILE")'\""
