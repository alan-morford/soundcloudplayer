#!/bin/bash
#
# Regenerates build.js, the single bundle index.html loads.
#
# The shipped 4.3.3 ipk contained only the concatenated build.js - no src/.
# src/*.js was reconstructed by splitting that bundle back apart at its
# IIFE boundaries; concatenating in this order reproduces the original
# byte-for-byte (modulo whitespace), which is the check to re-run if you
# ever doubt the split.
#
# Note: the original recipe also listed src/overlay.js, but no Overlay layer
# was ever present in the shipped bundle - only six layers register via
# proto.init.push. It is not a missing file; it was never built in.

set -e
cd "$(dirname "$0")"

cat lib/jquery.min.js \
	lib/sm2/soundmanager2-nodebug-jsmin.js \
	src/sc-api.js \
	src/gst-sound.js \
	src/player.js \
	src/info.js \
	src/play.js \
	src/progress.js \
	src/loading.js \
	src/volume.js \
	src/waveform.js \
	> build.js

echo "build.js regenerated ($(wc -c < build.js) bytes)"
