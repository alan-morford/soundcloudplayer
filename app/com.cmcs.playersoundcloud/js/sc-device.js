/**
 * sc-device.js - which webOS device are we on, and which way is landscape?
 *
 * This app is forced landscape. The original code did that with a flat
 * `PalmSystem.setWindowOrientation("right")`, which is correct on a 9.7"
 * TouchPad (and the Pre3): those panels are PORTRAIT-native, so "right" is a
 * 90-degree rotation into landscape.
 *
 * The HP TouchPad Go (prototype, 7", codename Opal, hwid 701) is the same
 * 1024x768 panel mounted LANDSCAPE-native. There "up" is already landscape and
 * "right" rotates the app INTO portrait - the bug this file exists to fix.
 *
 * The emu7800 port identifies the Go by PDL_GetHardwareID() == 701, but that is
 * a PDK/native call: a "web" app has no libpdl, so the only identity the web
 * runtime exposes is PalmSystem.deviceInfo (a JSON *string*) and the user
 * agent. Hence two layers here:
 *
 *   1. Positive identification from deviceInfo/UA. Anything not recognised as
 *      a landscape-native device keeps the historical "right", so a device we
 *      have never seen behaves exactly as it did before this file existed.
 *   2. A settled-geometry backstop. If we still end up in portrait after the
 *      window has stopped moving, we picked wrong and flip once. This is what
 *      catches a Go whose deviceInfo turns out to be indistinguishable from a
 *      full TouchPad's (both run the Topaz build).
 *
 * SCDevice.describe() is logged at launch so the real on-device strings can be
 * read back out of /var/log/messages and layer 1 tightened into an exact match.
 */
var SCDevice = (function () {
	'use strict';

	// webOS window orientations. "up" means "leave the panel as the hardware
	// mounts it"; "right" means "rotate 90 degrees clockwise from that".
	var LANDSCAPE_NATIVE = 'up';    // landscape-native panel (TouchPad Go)
	var LANDSCAPE_ROTATED = 'right'; // portrait-native panel (TouchPad, Pre3)

	var parsed;      // cached PalmSystem.deviceInfo, parsed
	var parsedOnce = false;

	function deviceInfo() {
		if (parsedOnce) { return parsed; }
		parsedOnce = true;
		parsed = null;
		// deviceInfo is a JSON string, not an object, and is absent off-device.
		var raw = window.PalmSystem && window.PalmSystem.deviceInfo;
		if (typeof raw === 'string') {
			try { parsed = JSON.parse(raw); } catch (e) { parsed = null; }
		} else if (raw && typeof raw === 'object') {
			parsed = raw;
		}
		return parsed;
	}

	/**
	 * Is this the TouchPad Go?
	 *
	 * Read off the device itself over novacom:
	 *   com.palm.properties.deviceNameShort = "TouchPad Go"   <- the match
	 *   com.palm.properties.productLineName = "TouchPad"      <- NOT distinct
	 *   com.palm.properties.boardType       = "opal-3G-dvt1"
	 *   /etc/palm-build-info BUILDNAME      = Nova-ATT-Topaz  <- NOT distinct
	 *   /proc/cpuinfo Hardware              = SHORTLOIN (full TouchPad:
	 *                                         TENDERLOIN)
	 * LunaSysMgr builds deviceInfo.modelName from deviceNameShort, so
	 * "TouchPad Go" is what a web app sees. Note the build identifies itself as
	 * Topaz (the 9.7" TouchPad) and productLineName is plain "TouchPad" - the
	 * device name is the only field that separates the two, which is why this
	 * does not try to key off the build or the product line.
	 *
	 * "opal" and "shortloin" are kept as secondary patterns in case a field
	 * carries the board or CPU name instead; "go" is matched as a whole word so
	 * it cannot fire on some future "Gobi"-style name.
	 */
	function isGo() {
		var d = deviceInfo();
		var names = [];
		if (d) {
			names.push(d.modelName, d.modelNameAscii, d.deviceName, d.productName);
		}
		names.push(navigator.userAgent);

		for (var i = 0; i < names.length; i++) {
			var n = names[i];
			if (typeof n !== 'string' || !n) { continue; }
			if (/\bgo\b/i.test(n) || /opal|shortloin/i.test(n)) { return true; }
		}
		return false;
	}

	/** Which setWindowOrientation() value puts this device in landscape. */
	function landscapeOrientation() {
		return isGo() ? LANDSCAPE_NATIVE : LANDSCAPE_ROTATED;
	}

	function describe() {
		var d = deviceInfo();
		return 'SCDevice: orientation=' + landscapeOrientation() +
			' go=' + isGo() +
			' deviceInfo=' + (d ? JSON.stringify(d) : 'none') +
			' ua=' + navigator.userAgent +
			' inner=' + window.innerWidth + 'x' + window.innerHeight;
	}

	/**
	 * Backstop for layer 1 guessing wrong in either direction.
	 *
	 * Deliberately slow and twice-confirmed. The window is still in whatever
	 * orientation the launcher handed us for the first moment or so after
	 * setWindowOrientation(), so an eager check would read a TouchPad's
	 * 768x1024 launch geometry as "portrait" and flip a perfectly correct
	 * device into portrait for real. Requiring two portrait readings, the
	 * second at least a second after the first, means we only act on a window
	 * that has settled portrait and stayed there.
	 */
	function correctIfPortrait(chosen) {
		var other = (chosen === LANDSCAPE_NATIVE) ? LANDSCAPE_ROTATED : LANDSCAPE_NATIVE;
		var sawPortrait = false;
		var done = false;

		function portraitNow() {
			var w = window.innerWidth, h = window.innerHeight;
			return !!w && !!h && h > w;
		}

		function firstLook() {
			sawPortrait = portraitNow();
		}

		function secondLook() {
			if (done || !sawPortrait || !portraitNow()) { return; }
			done = true;
			window.PalmSystem.setWindowOrientation(other);
			if (window.console) {
				console.log('SCDevice: ' + chosen + ' left us in portrait (' +
					window.innerWidth + 'x' + window.innerHeight + '), corrected to ' + other);
			}
		}

		setTimeout(firstLook, 2000);
		setTimeout(secondLook, 3200);
	}

	/**
	 * Called once from body onload, next to stageReady(). Replaces the old
	 * hardcoded setWindowOrientation("right").
	 */
	function applyLandscape() {
		if (!window.PalmSystem || !window.PalmSystem.setWindowOrientation) { return; }
		var chosen = landscapeOrientation();
		window.PalmSystem.setWindowOrientation(chosen);
		if (window.console) { console.log(describe()); }
		correctIfPortrait(chosen);
	}

	return {
		deviceInfo: deviceInfo,
		isGo: isGo,
		landscapeOrientation: landscapeOrientation,
		applyLandscape: applyLandscape,
		describe: describe
	};
})();
