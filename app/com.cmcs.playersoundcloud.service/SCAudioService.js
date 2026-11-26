/*
 * SoundCloud Player audio fetch service.
 *
 * WHY THIS EXISTS: measured on this device (see the project README's TLS
 * findings table), the split after installing OpenSSL-legacyWebOS is exact:
 *
 *   - XHR from the app reaches https://api.soundcloud.com fine (luna-tls13
 *     covers LunaSysMgr/WebAppMgr), so metadata needs no help at all.
 *   - HTML5 <audio> fetching the *same* https URL dies with MEDIA_ERR_DECODE.
 *     The patch deliberately env-scrubs the media pipeline back to the old
 *     TLS 1.0 stack (it ships media-pipeline-wrap.c precisely for this, after
 *     an earlier attempt "wedged playback after one track").
 *
 * So audio bytes have to reach the device by some path other than the media
 * pipeline's own network stack. This service is that path: it curls the track
 * to local storage, and the app then plays a plain file:// URL - which was
 * measured working on this device (a local 44.1 kHz mp3 played, currentTime
 * advancing normally).
 *
 * WHY curl AND NOT node's own http: same constraint the sibling mlbatbat
 * service documents - this runs inside a webOS jail whose /dev has urandom
 * but no /dev/random, and the TLS stacks that want /dev/random abort at init.
 * curl's OpenSSL seeds happily from /dev/urandom. curl here is the patched
 * curl-tls13 build, so it can complete a modern handshake that the media
 * pipeline cannot.
 *
 * WHAT THE API ACTUALLY HANDS US (checked against soundcloud/api's own
 * OpenAPI spec, openapi/api.yaml, not guessed): GET /tracks/{urn}/streams
 * returns exactly three fields - hls_aac_160_url, hls_mp3_128_url and
 * preview_mp3_128_url. There is NO progressive full-length mp3 URL. The
 * Track schema's old `stream_url` is marked deprecated and "preview only".
 *
 * So a full track is only available as HLS, and this service assembles it:
 * fetch the .m3u8, then fetch each segment in order and append it to one
 * file. HLS mp3 segments are raw MPEG audio frames, which concatenate
 * cleanly - the same property the sibling mlbatbat service relies on for
 * MLB's AAC/ADTS segments.
 *
 * Unlike mlbatbat, this is VOD, not live: the playlist is complete when we
 * fetch it, there is no re-polling for new segments, and the result is a
 * finite file. That is why this can end in a plain file on disk that <audio>
 * plays, instead of mlbatbat's gst-launch pipeline - and it keeps
 * SoundManager2 and the app's whole canvas player (progress ring, waveform,
 * seek, volume) working untouched.
 *
 * LIFECYCLE: this is a streaming app, not a library. Files here are a
 * transient buffer - the app keeps the playing track and the next one, and
 * calls releaseTrack as it moves on. Anything left behind by a crash or a
 * battery pull is swept at service start.
 */

var cp = IMPORTS.require('child_process');
var fs = IMPORTS.require('fs');
var PalmCall = null;
try { PalmCall = IMPORTS.foundations.Comms.PalmCall; } catch (e) {}

var CURL = '/usr/bin/curl';

// /media/internal is the user partition - visible to both the jailed service
// and the app's WebKit process, which is what lets the app play the result
// back as a file:// URL.
//
// FLAT PREFIX, NOT A SUBDIRECTORY: fs.mkdirSync() silently fails inside this
// jail - established by the sibling mlbatbat service, and reconfirmed here
// (the first version of this file tried to mkdir a .soundcloud-player dir and
// every fetch failed with "cache directory unavailable"). Files therefore go
// directly in /media/internal/ with a distinguishing name prefix.
//
// /media/internal and NOT /tmp: /tmp is tmpfs capped around 40MB here, and a
// long DJ mix (SoundCloud is full of hour-long sets) would blow straight
// through that. /media/internal has gigabytes free.
//
// LEADING DOT on the prefix: /media/internal is the user's own USB-visible
// partition - its top level holds their DCIM, music and downloads. Buffer
// files have no business showing up there next to real media, so they are
// dotfiles and are deleted as soon as playback moves past them.
var CACHE_DIR = '/media/internal';
var CACHE_PREFIX = '.scplayer_';

function log(msg) {
	try { console.log('[SCAudio] ' + msg); } catch (e) {}
}

/**
 * Size of a file, or -1 if it isn't there. statSync throwing IS the existence
 * check, which avoids fs.existsSync entirely - an earlier version paired
 * existsSync with statSync inside a swallowing try/catch and silently reported
 * 0 bytes for the whole of a download that was in fact writing fine.
 */
function fileSize(path) {
	try { return fs.statSync(path).size; }
	catch (e) { return -1; }
}

function removeFile(path) {
	try { fs.unlinkSync(path); return true; }
	catch (e) { return false; }
}

function cachePathFor(trackId) {
	// Track ids are numeric from the API; coerce and strip anything else so a
	// hostile/odd id can't escape the cache directory.
	return CACHE_DIR + '/' + CACHE_PREFIX +
		String(trackId).replace(/[^A-Za-z0-9_-]/g, '') + '.mp3';
}

function isCacheFile(name) {
	// Matches finished buffers, .part files from an interrupted fetch, the
	// .hdr header dumps, and the streamer's per-segment files, so the startup
	// sweep cannot leave any of them behind.
	return name.indexOf(CACHE_PREFIX) === 0 &&
		(/\.mp3(\.part(\.hdr)?)?$/.test(name) || /^\.scplayer_seg_\d+_\d+\.(seg|init)$/.test(name));
}

/* ------------------------------------------------------------------ fetcher */

/** Run curl with the given args; cb(err, stdoutText). */
function curl(args, cb) {
	var out = '', err = '';
	var child;
	try {
		child = cp.spawn(CURL, args);
	} catch (e) {
		cb('curl spawn failed: ' + e, null);
		return null;
	}
	if (child.stdout) { child.stdout.on('data', function (d) { out += d; }); }
	if (child.stderr) { child.stderr.on('data', function (d) { err += d; }); }
	child.on('error', function (e) { cb('curl error: ' + e, null); });
	child.on('exit', function (code) {
		if (code !== 0) { cb('curl exit ' + code + (err ? ': ' + err : ''), null); return; }
		cb(null, out);
	});
	return child;
}

/**
 * Pull the segment URIs out of an HLS media playlist, in order.
 *
 * Deliberately simple: any non-comment line is a URI, resolved against the
 * playlist's own URL if it is relative. #EXT-X-KEY means the segments are
 * encrypted, which this service does not handle - better to fail loudly than
 * to concatenate ciphertext and hand <audio> noise.
 */
function parseHlsPlaylist(text, playlistUrl) {
	var lines = String(text).split(/\r?\n/);
	var segments = [];
	var base = playlistUrl.replace(/[^\/]*$/, '');
	var origin = playlistUrl.replace(/^(https?:\/\/[^\/]+).*$/, '$1');

	for (var i = 0; i < lines.length; i++) {
		var line = lines[i].replace(/^\s+|\s+$/g, '');
		if (line === '') { continue; }
		if (line.indexOf('#EXT-X-KEY') === 0 && line.indexOf('METHOD=NONE') === -1) {
			return { error: 'playlist is encrypted (' + line + ') - not supported' };
		}
		if (line.charAt(0) === '#') { continue; }

		if (/^https?:\/\//.test(line))      { segments.push(line); }
		else if (line.charAt(0) === '/')     { segments.push(origin + line); }
		else                                 { segments.push(base + line); }
	}
	return { segments: segments };
}

var Fetcher = {
	jobs: {},        // trackId -> job record
	gen: 0,

	/**
	 * Start (or rejoin) a fetch for one track. Returns immediately; the app
	 * polls getFetchStatus, so a long download never blocks the UI.
	 *
	 * `hls: true` means url is an .m3u8 to assemble rather than a file to pull.
	 */
	fetch: function (args) {
		args = args || {};
		var trackId = args.trackId;
		var url = args.url;

		if (!trackId || !url) {
			return { returnValue: false, errorText: 'fetchTrack needs trackId and url' };
		}

		var path = cachePathFor(trackId);

		// Still buffered from this session (the app prefetches the next track,
		// so by the time it is played it is usually already here).
		var have = fileSize(path);
		if (have > 0) {
			log('already buffered: ' + trackId + ' (' + have + ' bytes)');
			this.jobs[trackId] = {
				state: 'ready', path: path, bytes: have,
				total: have, ms: 0, buffered: true
			};
			return this.status({ trackId: trackId });
		}

		var existing = this.jobs[trackId];
		if (existing && existing.state === 'downloading') {
			log('already fetching ' + trackId + ', rejoining');
			return this.status({ trackId: trackId });
		}

		var self = this;
		var job = {
			state: 'downloading',
			path: path,
			bytes: 0,
			total: 0,
			ms: 0,
			expected: 0,
			durationMs: args.durationMs || 0,
			started: Date.now(),
			buffered: false,
			child: null,
			cancelled: false,
			gen: ++this.gen
		};
		this.jobs[trackId] = job;

		var tmp = path + '.part';
		removeFile(tmp);

		if (args.hls) { this._fetchHls(trackId, job, url, tmp, path); }
		else          { this._fetchFile(trackId, job, url, tmp, path); }

		return this.status({ trackId: trackId });
	},

	/** Single finite file - one curl straight to disk. */
	_fetchFile: function (trackId, job, url, tmp, path) {
		var self = this;
		log('fetch file: ' + url.substring(0, 120));

		// -D dumps the response headers to a file so _expectedBytes can read the
		// exact Content-Length rather than estimating from duration. Without
		// this job.headerPath was never set and that branch was dead code.
		var hdr = tmp + '.hdr';
		job.headerPath = hdr;

		// --fail turns an HTTP error into a non-zero exit instead of writing an
		// error body to disk and calling it audio.
		job.child = curl(['-sS', '-L', '--fail', '--max-time', '300', '-D', hdr, '-o', tmp, url],
			function (err) {
				job.child = null;
				removeFile(hdr);
				job.headerPath = null;
				if (self._stale(trackId, job)) { return; }
				if (err) { self._fail(trackId, job, tmp, err); return; }
				self._finish(trackId, job, tmp, path);
			});

		this._watchProgress(trackId, job, tmp);
	},

	/**
	 * HLS: fetch the playlist, then each segment in order, appending to one
	 * file. Sequential on purpose - segments must land in playback order, and
	 * this device has neither the bandwidth nor the memory headroom to make
	 * parallel fetching worth the reordering complexity.
	 */
	_fetchHls: function (trackId, job, url, tmp, path) {
		var self = this;
		log('fetch hls playlist: ' + url.substring(0, 120));

		curl(['-sS', '-L', '--fail', '--max-time', '60', url], function (err, text) {
			if (self._stale(trackId, job)) { return; }
			if (err) { self._fail(trackId, job, tmp, 'playlist fetch failed: ' + err); return; }

			var parsed = parseHlsPlaylist(text, url);
			if (parsed.error) { self._fail(trackId, job, tmp, parsed.error); return; }

			var segments = parsed.segments;
			if (!segments.length) {
				self._fail(trackId, job, tmp, 'playlist contained no segments');
				return;
			}

			// A master playlist lists other .m3u8s rather than media segments.
			// Follow the first variant rather than treating it as audio.
			if (/\.m3u8(\?|$)/.test(segments[0])) {
				log('master playlist, following first variant');
				self._fetchHls(trackId, job, segments[0], tmp, path);
				return;
			}

			job.segmentsTotal = segments.length;
			log('assembling ' + segments.length + ' segments for ' + trackId);

			// ONE curl for every segment, via a -K config file, rather than one
			// curl per segment. Measured on device: per-segment spawning cost
			// ~1.2s/segment (180 separate TLS handshakes and process spawns),
			// which worked out to ~37s for a 5-minute track. curl given many
			// URLs writes them to stdout back to back on a reused connection,
			// and appending that to one file is exactly the concatenation we
			// want. A config file avoids any command-line length limit.
			var cfgPath = tmp + '.curlcfg';
			var lines = [];
			for (var i = 0; i < segments.length; i++) {
				// curl config quoting: double quotes, backslash-escaped.
				lines.push('url = "' + segments[i].replace(/\\/g, '\\\\').replace(/"/g, '\\"') + '"');
			}

			try {
				fs.writeFileSync(cfgPath, lines.join('\n') + '\n');
			} catch (e) {
				self._fail(trackId, job, tmp, 'could not write curl config: ' + e);
				return;
			}

			var cmd = CURL + ' -sS -L --fail --max-time 900 -K ' + cfgPath + ' >> ' + tmp;
			var child;
			try {
				child = cp.spawn('/bin/sh', ['-c', cmd]);
			} catch (e) {
				removeFile(cfgPath);
				self._fail(trackId, job, tmp, 'segment fetch spawn failed: ' + e);
				return;
			}
			job.child = child;

			if (child.stderr) {
				child.stderr.on('data', function (d) { log('segment curl stderr: ' + d); });
			}
			child.on('exit', function (code) {
				job.child = null;
				removeFile(cfgPath);
				if (self._stale(trackId, job) || job.cancelled) { return; }
				if (code !== 0) {
					self._fail(trackId, job, tmp, 'segment fetch failed (curl exit ' + code + ')');
					return;
				}
				self._finish(trackId, job, tmp, path);
			});

			self._watchProgress(trackId, job, tmp);
		});
	},

	/** Poll the partial file for size - curl's own meter needs a tty. */
	_watchProgress: function (trackId, job, tmp) {
		var self = this;
		var timer = setInterval(function () {
			if (job.state !== 'downloading') { clearInterval(timer); return; }

			var size = fileSize(tmp);
			if (size >= 0) { job.bytes = size; }
			job.ms = Date.now() - job.started;

			if (!job.expected) { job.expected = self._expectedBytes(job); }
		}, 400);
	},

	/**
	 * How big the finished file should be, for percentage reporting.
	 *
	 * Content-Length from the response headers when we have it (exact). For HLS
	 * there is no single Content-Length, so fall back to the track duration at
	 * 128 kbps - which is the only bitrate SoundCloud's mp3 transcodings use,
	 * so the estimate is close enough to drive a progress bar.
	 */
	_expectedBytes: function (job) {
		if (job.headerPath) {
			try {
				var head = fs.readFileSync(job.headerPath, 'utf8');
				// -L follows redirects, so take the LAST Content-Length seen.
				var m = head.match(/[Cc]ontent-[Ll]ength:\s*(\d+)/g);
				if (m && m.length) {
					var n = parseInt(m[m.length - 1].replace(/\D/g, ''), 10);
					if (n > 0) { return n; }
				}
			} catch (e) { /* headers not written yet */ }
		}
		if (job.durationMs) { return Math.round((job.durationMs / 1000) * 16000); }
		return 0;
	},

	/** True if this job has been superseded (cancel, or a newer fetch). */
	_stale: function (trackId, job) {
		var current = this.jobs[trackId];
		return !current || current.gen !== job.gen;
	},

	_fail: function (trackId, job, tmp, message) {
		job.state = 'failed';
		job.error = message;
		job.ms = Date.now() - job.started;
		log('FAILED ' + trackId + ': ' + message);
		removeFile(tmp);
	},

	/** Rename into place - a .part is never mistakable for a complete track. */
	_finish: function (trackId, job, tmp, path) {
		try {
			var size = fileSize(tmp);
			if (size <= 0) {
				this._fail(trackId, job, tmp, 'fetched 0 bytes');
				return;
			}
			fs.renameSync(tmp, path);
			job.bytes = size;
			job.total = size;
			job.ms = Date.now() - job.started;
			job.state = 'ready';
			log('ready ' + trackId + ': ' + size + ' bytes in ' + job.ms + 'ms (' +
				Math.round((size / 1024) / (job.ms / 1000)) + ' KB/s)');
		} catch (e) {
			this._fail(trackId, job, tmp, 'finalise failed: ' + e);
		}
	},

	status: function (args) {
		args = args || {};
		var job = this.jobs[args.trackId];
		if (!job) {
			return { returnValue: true, state: 'none', trackId: args.trackId };
		}
		var out = {
			returnValue: (job.state !== 'failed'),
			trackId: args.trackId,
			state: job.state,
			bytes: job.bytes,
			ms: job.ms,
			buffered: !!job.buffered
		};

		// Percent is what the UI shows. Held below 100 until the file is
		// actually on disk, so 100% always coincides with playback starting.
		if (job.state === 'ready') {
			out.percent = 100;
		} else if (job.expected > 0) {
			out.percent = Math.min(99, Math.floor((job.bytes / job.expected) * 100));
		} else {
			out.percent = 0;
		}
		if (job.segmentsTotal !== undefined) {
			out.segmentsTotal = job.segmentsTotal;
		}
		if (job.state === 'ready') {
			out.path = job.path;
			out.url = 'file://' + job.path;   // what the app hands to <audio>
			out.kbps = job.ms > 0 ? Math.round((job.bytes / 1024) / (job.ms / 1000)) : null;
		}
		if (job.error) { out.errorText = job.error; }
		return out;
	},

	cancel: function (args) {
		args = args || {};
		var job = this.jobs[args.trackId];
		if (!job) { return { returnValue: true, state: 'none' }; }

		job.cancelled = true;
		if (job.child) {
			try { job.child.kill('SIGKILL'); } catch (e) {}
			job.child = null;
		}
		// Bump the generation so a process we just killed cannot write state
		// for a job the app has already moved on from.
		job.gen = ++this.gen;
		job.state = 'cancelled';
		removeFile(job.path + '.part');
		removeFile(job.path + '.part.curlcfg');
		log('cancelled ' + args.trackId);
		return { returnValue: true, state: 'cancelled', trackId: args.trackId };
	},

	/**
	 * Drop one track's buffered file. The app calls this as playback moves on,
	 * which is what keeps this a streaming buffer rather than a library.
	 */
	release: function (args) {
		args = args || {};
		if (!args.trackId) { return { returnValue: false, errorText: 'releaseTrack needs trackId' }; }

		this.cancel(args);
		var removed = removeFile(cachePathFor(args.trackId)) ? 1 : 0;
		delete this.jobs[args.trackId];
		log('released ' + args.trackId + (removed ? '' : ' (nothing buffered)'));
		return { returnValue: true, trackId: args.trackId, removed: removed };
	},

	/**
	 * Remove every buffer file. Called at service start to clear anything a
	 * crash or battery pull left behind, and exposed as clearCache.
	 */
	clear: function () {
		var removed = 0;
		try {
			var names = fs.readdirSync(CACHE_DIR);
			for (var i = 0; i < names.length; i++) {
				// Only ever our own prefixed files - /media/internal is the
				// user's own storage, full of their documents and photos.
				if (!isCacheFile(names[i])) { continue; }
				try { fs.unlinkSync(CACHE_DIR + '/' + names[i]); removed++; } catch (e) {}
			}
		} catch (e) {
			return { returnValue: false, errorText: 'clear failed: ' + e };
		}
		this.jobs = {};
		if (removed) { log('cleared ' + removed + ' buffer file(s)'); }
		return { returnValue: true, removed: removed };
	}
};

// Sweep anything a previous run left behind. This service is a transient
// buffer; nothing here is meant to outlive the session that created it.
Fetcher.clear();

/* ------------------------------------------------------ gst streaming player */

/*
 * WHY THIS EXISTS (2026-10): SoundCloud stopped offering mp3 for almost every
 * track. What's left is AAC in fragmented MP4 over HLS, and this device's
 * <audio> (the stock media server) can't play AAC/MP4. gst-launch-0.10 can:
 * `fdsrc fd=0 ! decodebin ! audioconvert ! pulsesink`, fed ADTS through its
 * stdin, was heard playing a SoundCloud track on the TouchPad Go, and exits 0
 * at end of stream. The shape is taken from the sibling mlbatbat11 service
 * (live MLB radio), which proved a jailed service can run gst-launch at all.
 *
 * HOW: fetch the HLS playlist, then fetch segments one at a time to disk, at
 * most AHEAD segments in front of what gst has been given. Each segment is
 * converted to ADTS (fmp4-adts.js; mp3 segments go through as they are) and
 * written to gst's stdin. The next write waits for stdin's 'drain' - i.e.
 * until gst has actually consumed the previous one - so a paused or slow
 * pipeline never makes this download the whole track into memory, and an
 * hour-long mix costs the same as a song.
 *
 * gst-launch has no position query, so position is wall-clock time spent in
 * PLAYING (minus pauses) added to the start of the segment playback began at.
 * Seek restarts the pipeline at the segment containing the target, so it lands
 * on a segment boundary (10 s for SoundCloud's AAC).
 *
 * One stream at a time: starting a new one tears down the old.
 */
var GST = '/usr/bin/gst-launch-0.10';
var PACTL = '/usr/bin/pactl';
var SINK = 'pcm_output';     // confirmed on the Go: `pactl list` -> module-alsa-sink sink_name=pcm_output
var AHEAD = 3;               // segments downloaded ahead of the writer (~30 s of AAC)
var SEG_RETRIES = 2;
// Marks our gst-launch on the command line so leftovers can be found and
// reaped without touching anyone else's gst (mlbatbat11 runs one too).
var GST_MARK = 'name=scplayer';

/**
 * Signals go through /bin/sh's kill, NOT child.kill(). Measured on the Go in
 * this jail: child.kill('SIGSTOP') worked, but SIGCONT and SIGKILL did not -
 * after a seek and a stop, both old gst-launch processes were still alive (one
 * still frozen from a pause). mlbatbat11 signals through sh for the same reason.
 */
function shKill(pid, sigs, cb) {
	if (!pid) { return; }
	var cmd = [];
	for (var i = 0; i < sigs.length; i++) { cmd.push('kill -' + sigs[i] + ' ' + pid); }
	try {
		var c = cp.spawn('/bin/sh', ['-c', cmd.join('; ')]);
		if (cb) { c.on('exit', function () { cb(); }); }
	} catch (e) { log('kill ' + sigs.join(',') + ' ' + pid + ' failed: ' + e); }
}

/** Kill every gst-launch of ours except keepPid (0 = all of them). */
function reapGst(keepPid) {
	var cmd = "for p in `ps ax | grep '" + GST_MARK.replace('scplayer', 'scplaye[r]') +
		"' | awk '{print $1}'`; do [ \"$p\" != \"" + (keepPid || 0) +
		"\" ] && kill -CONT $p && kill -9 $p && echo $p; done";
	try {
		var c = cp.spawn('/bin/sh', ['-c', cmd]), out = '';
		if (c.stdout) { c.stdout.on('data', function (d) { out += d; }); }
		c.on('exit', function () {
			out = out.replace(/\s+/g, ' ').replace(/^ | $/g, '');
			if (out) { log('reaped stray gst-launch: ' + out); }
		});
	} catch (e) { log('reap failed: ' + e); }
}

/**
 * The sink-input playing for gst pid in `pactl list sink-inputs` output:
 * { idx, pct } (pct = channel 0's volume), or null. Volume comes before the
 * properties in each block, so the whole block is read first.
 */
function findSinkInput(text, pid) {
	var blocks = String(text).split(/^Sink Input #/m);
	for (var i = 1; i < blocks.length; i++) {
		var b = blocks[i];
		if (b.indexOf('application.process.id = "' + pid + '"') < 0) { continue; }
		var v = b.match(/^\s*Volume:\s*0:\s*(\d+)%/m);
		return { idx: b.match(/^(\d+)/)[1], pct: v ? parseInt(v[1], 10) : 100 };
	}
	return null;
}

function segFile(gen, n, ext) {
	return CACHE_DIR + '/' + CACHE_PREFIX + 'seg_' + gen + '_' + n + '.' + ext;
}

function readFileBuffer(path) {
	try { return fs.readFileSync(path); } catch (e) { return null; }
}

/**
 * Media playlist -> { segments: [{url, dur}], init: url|null } or { error }.
 * A master playlist comes back as { variant: url }.
 */
function parseMediaPlaylist(text, playlistUrl) {
	var lines = String(text).split(/\r?\n/);
	var base = playlistUrl.replace(/[^\/?]*(\?.*)?$/, '');
	var origin = playlistUrl.replace(/^(https?:\/\/[^\/]+).*$/, '$1');
	function abs(u) {
		if (/^https?:\/\//.test(u)) { return u; }
		if (u.charAt(0) === '/') { return origin + u; }
		return base + u;
	}
	var out = { segments: [], init: null }, dur = 0, m;
	for (var i = 0; i < lines.length; i++) {
		var line = lines[i].replace(/^\s+|\s+$/g, '');
		if (!line) { continue; }
		if (line.indexOf('#EXT-X-KEY') === 0 && line.indexOf('METHOD=NONE') === -1) {
			return { error: 'playlist is encrypted - not supported' };
		}
		if (line.indexOf('#EXT-X-MAP') === 0) {
			m = line.match(/URI="([^"]+)"/);
			if (m) { out.init = abs(m[1]); }
			continue;
		}
		if (line.indexOf('#EXTINF:') === 0) { dur = parseFloat(line.substring(8)) || 0; continue; }
		if (line.charAt(0) === '#') { continue; }
		if (/\.m3u8(\?|$)/.test(line)) { return { variant: abs(line) }; }
		out.segments.push({ url: abs(line), dur: dur });
		dur = 0;
	}
	return out;
}

var Streamer = {
	gen: 0,
	s: null,        // the current session, or null
	volume: 70,     // the app's own volume, 0..100
	sysSub: null,   // audiod status subscription (see _watchSystemVolume)

	/**
	 * args: { trackId, url, kind: 'aac-hls'|'mp3-hls'|'mp3-file',
	 *         startMs, durationMs, volume }
	 * Returns at once; the app polls streamStatus.
	 */
	play: function (args) {
		args = args || {};
		if (!args.url || !args.kind) {
			return { returnValue: false, errorText: 'streamPlay needs url and kind' };
		}
		if (typeof args.volume === 'number') { this.volume = args.volume; }
		this._teardown();
		this._watchSystemVolume();

		var s = this.s = {
			gen: ++this.gen,
			trackId: String(args.trackId || ''),
			kind: args.kind,
			url: args.url,
			durationMs: args.durationMs || 0,
			state: 'starting',
			segments: null,
			init: null,
			remux: null,
			started: Date.now()
		};
		log('stream ' + s.trackId + ' (' + s.kind + ') gen ' + s.gen);

		var self = this, startMs = Math.max(0, args.startMs || 0);
		if (s.kind === 'mp3-file') {
			// One "segment": the whole file. Seek becomes a byte-range request at
			// 128 kbps (16 bytes/ms) - mp3 frames resync on their own.
			s.segments = [{ url: s.url, dur: (s.durationMs || 0) / 1000 }];
			this._startAt(s, startMs);
		} else {
			this._loadPlaylist(s, s.url, 0, function () { self._startAt(s, startMs); });
		}
		return this.status();
	},

	_loadPlaylist: function (s, url, depth, then) {
		var self = this;
		curl(['-sS', '-L', '--fail', '--max-time', '30', url], function (err, text) {
			if (s !== self.s) { return; }
			if (err) { self._error(s, 'playlist fetch failed: ' + err); return; }
			var p = parseMediaPlaylist(text, url);
			if (p.error) { self._error(s, p.error); return; }
			if (p.variant) {
				if (depth > 1) { self._error(s, 'playlist nesting too deep'); return; }
				self._loadPlaylist(s, p.variant, depth + 1, then);
				return;
			}
			if (!p.segments.length) { self._error(s, 'playlist has no segments'); return; }
			s.segments = p.segments;
			s.init = p.init;
			if (s.kind !== 'aac-hls') { then(); return; }
			if (!s.init) { self._error(s, 'AAC playlist has no EXT-X-MAP init segment'); return; }

			var path = segFile(s.gen, 0, 'init');
			curl(['-sS', '-L', '--fail', '--max-time', '30', '-o', path, s.init], function (e2) {
				if (s !== self.s) { removeFile(path); return; }
				var buf = e2 ? null : readFileBuffer(path);
				removeFile(path);
				if (!buf) { self._error(s, 'init segment fetch failed: ' + e2); return; }
				var cfg = Fmp4Adts.parseInit(buf);
				if (cfg.error) { self._error(s, cfg.error); return; }
				s.remux = cfg;
				then();
			});
		});
	},

	/** (Re)start the pipeline at the segment containing ms. */
	_startAt: function (s, ms) {
		var i = 0, t = 0;
		while (i < s.segments.length - 1 && t + s.segments[i].dur * 1000 <= ms) {
			t += s.segments[i].dur * 1000;
			i++;
		}
		s.rangeFrom = 0;
		if (s.kind === 'mp3-file' && ms > 0) { s.rangeFrom = Math.floor(ms * 16); t = ms; }

		s.baseMs = t;           // where in the track this pipeline starts
		s.playedMs = 0;         // PLAYING time banked across pauses
		s.playingAt = 0;
		s.next = i;             // next segment to download
		s.writeIdx = i;         // next segment to hand to gst
		s.ready = {};           // index -> file on disk
		s.writing = false;
		s.eosSent = false;
		s.fails = 0;
		s.state = 'starting';
		this._spawnGst(s);
		this._pump(s);
	},

	_spawnGst: function (s) {
		var self = this, child;
		var args = ['fdsrc', GST_MARK, 'fd=0', '!', 'decodebin', '!', 'audioconvert', '!', 'pulsesink'];
		try { child = cp.spawn(GST, args); }
		catch (e) { this._error(s, 'gst spawn failed: ' + e); return; }
		s.child = child;
		s.stderr = '';
		s.sysPct = null;    // audiod's level for this new pulse stream, read before our first write
		// Belt and braces: anything of ours a kill missed dies now, so two
		// pipelines never play over each other. Spares the one just started -
		// the reap is async, so running it before the spawn could race it.
		reapGst(child.pid);

		if (child.stdout) {
			child.stdout.on('data', function (d) {
				if (s !== self.s || s.child !== child) { return; }
				if (String(d).indexOf('to PLAYING') > -1 && s.state === 'starting') {
					s.state = 'playing';
					s.playingAt = Date.now();
					log('playing ' + s.trackId + ' from ' + s.baseMs + 'ms, ' +
						(Date.now() - s.started) + 'ms after request');
					self._applyVolume(s, 5);
					// A seek made while paused stays paused.
					if (s.startPaused) { s.startPaused = false; self.pause(); }
				}
			});
		}
		if (child.stderr) {
			child.stderr.on('data', function (d) {
				s.stderr = (s.stderr + d).slice(-400);
			});
		}
		if (child.stdin) {
			child.stdin.on('drain', function () {
				if (s !== self.s || s.child !== child) { return; }
				s.writing = false;
				self._write(s);
				self._pump(s);
			});
			// EPIPE once gst has gone - the exit handler reports it.
			child.stdin.on('error', function (e) { log('gst stdin: ' + e); });
		}
		child.on('exit', function (code, sig) {
			if (s !== self.s || s.child !== child) { return; }   // we killed it
			s.child = null;
			if (s.eosSent && code === 0) {
				self._bank(s);
				s.state = 'ended';
				log('ended ' + s.trackId);
				self._cleanupFiles(s);
				return;
			}
			self._error(s, 'gst exited (code ' + code + (sig ? ', ' + sig : '') + ')' +
				(s.stderr ? ': ' + s.stderr.replace(/\s+/g, ' ') : ''));
		});
	},

	/** Download the next segment if we're not already AHEAD of the writer. */
	_pump: function (s) {
		if (s !== this.s || s.dl || s.state === 'error' || s.state === 'ended') { return; }
		if (s.next >= s.segments.length || s.next - s.writeIdx >= AHEAD) { return; }

		var self = this, idx = s.next, path = segFile(s.gen, idx, 'seg');
		var args = ['-sS', '-L', '--fail', '--max-time', s.kind === 'mp3-file' ? '900' : '60', '-o', path];
		if (s.rangeFrom) { args.push('-r', s.rangeFrom + '-'); }
		args.push(s.segments[idx].url);

		s.dl = curl(args, function (err) {
			if (s !== self.s) { removeFile(path); return; }
			s.dl = null;
			if (err) {
				removeFile(path);
				if (++s.fails > SEG_RETRIES) { self._error(s, 'segment ' + idx + ' failed: ' + err); return; }
				log('segment ' + idx + ' retry ' + s.fails + ': ' + err);
				setTimeout(function () { self._pump(s); }, 1000);
				return;
			}
			s.fails = 0;
			s.ready[idx] = path;
			s.next = idx + 1;
			self._write(s);
			self._pump(s);
		});
	},

	/** Hand the next ready segment to gst, or close stdin after the last. */
	_write: function (s) {
		if (s !== this.s || s.writing || !s.child || s.eosSent) { return; }
		if (s.writeIdx >= s.segments.length) {
			try { s.child.stdin.end(); } catch (e) {}
			s.eosSent = true;
			return;
		}
		var path = s.ready[s.writeIdx];
		if (!path) { return; }   // not downloaded yet; _pump calls back here

		var buf = readFileBuffer(path);
		removeFile(path);
		delete s.ready[s.writeIdx];
		if (!buf) { this._error(s, 'segment ' + s.writeIdx + ' vanished from disk'); return; }

		if (s.kind === 'aac-hls') {
			var r = Fmp4Adts.remuxSegment(buf, s.remux);
			if (r.error) { this._error(s, 'segment ' + s.writeIdx + ': ' + r.error); return; }
			buf = r.data;
		}
		s.writeIdx++;

		var flushed;
		try { flushed = s.child.stdin.write(buf); }
		catch (e) { this._error(s, 'write to gst failed: ' + e); return; }
		if (flushed) {
			// Taken whole by the pipe - keep going on the next tick.
			var self = this;
			setTimeout(function () { self._write(s); self._pump(s); }, 0);
		} else {
			s.writing = true;   // wait for 'drain'
		}
	},

	_bank: function (s) {
		if (s.state === 'playing' && s.playingAt) {
			s.playedMs += Date.now() - s.playingAt;
			s.playingAt = 0;
		}
	},

	_error: function (s, msg) {
		if (s !== this.s) { return; }
		log('stream FAILED ' + s.trackId + ': ' + msg);
		this._bank(s);
		s.state = 'error';
		s.error = msg;
		this._killChildren(s);
		this._cleanupFiles(s);
	},

	_signal: function (s, sig) {
		if (s.child) { shKill(s.child.pid, [sig]); }
	},

	_suspendSink: function (yes) {
		try { cp.spawn(PACTL, ['suspend-sink', SINK, yes ? '1' : '0']); }
		catch (e) { log('suspend-sink failed: ' + e); }
	},

	_killChildren: function (s) {
		var c = s.child, d = s.dl;
		s.child = null;
		s.dl = null;
		// CONT first: a paused (SIGSTOPped) gst is otherwise left frozen.
		if (c) { shKill(c.pid, ['CONT', '9']); }
		if (d) { shKill(d.pid, ['9']); }
	},

	_cleanupFiles: function (s) {
		for (var k in s.ready) {
			if (s.ready.hasOwnProperty(k)) { removeFile(s.ready[k]); }
		}
		s.ready = {};
		// A download killed mid-flight leaves its file behind.
		if (s.next !== undefined) { removeFile(segFile(s.gen, s.next, 'seg')); }
	},

	_teardown: function () {
		var s = this.s;
		if (!s) { return; }
		this.s = null;   // first, so every callback of the old session goes stale
		s.state = 'stopped';
		this._killChildren(s);
		this._cleanupFiles(s);
	},

	/**
	 * Pause = freeze gst only. NOT `pactl suspend-sink` (mlbatbat11's way, and
	 * this file's until 4.4.5): every sound on the device - notifications,
	 * keyboard clicks, other apps - goes through that one sink (pcm_output;
	 * the palerts/pnotifications/... sinks are null-sinks routed into it), so
	 * suspending it silenced the whole device for as long as a track sat
	 * paused. A stopped client just stops feeding its own stream.
	 */
	pause: function () {
		var s = this.s;
		if (s && s.child && s.state === 'playing') {
			this._bank(s);
			this._signal(s, 'STOP');
			s.state = 'paused';
		} else if (s && s.state === 'starting') {
			// No sound yet (playlist, first segment, gst startup). Remember it
			// and pause the moment gst reaches PLAYING - otherwise a pause
			// tapped in the first few seconds was dropped and the track started
			// anyway under a "paused" button.
			s.startPaused = true;
		}
		return this.status();
	},

	resume: function () {
		var s = this.s;
		if (s && s.state === 'starting') { s.startPaused = false; }
		if (s && s.child && s.state === 'paused') {
			this._signal(s, 'CONT');
			s.state = 'playing';
			s.playingAt = Date.now();
		}
		return this.status();
	},

	/** Restart at ms, reusing the playlist already fetched. */
	seek: function (args) {
		var s = this.s;
		var ms = Math.max(0, (args && args.ms) || 0);
		if (!s || !s.segments) { return { returnValue: false, errorText: 'nothing to seek' }; }
		if (s.durationMs && ms >= s.durationMs) { ms = Math.max(0, s.durationMs - 1000); }

		var wasPaused = s.state === 'paused';
		this._killChildren(s);
		this._cleanupFiles(s);

		// Same playlist, new generation, so no callback of the old pipeline can
		// touch the new one.
		var n = {
			gen: ++this.gen, trackId: s.trackId, kind: s.kind, url: s.url,
			durationMs: s.durationMs, segments: s.segments, init: s.init,
			remux: s.remux, started: Date.now(), startPaused: wasPaused
		};
		this.s = n;
		log('seek ' + n.trackId + ' to ' + ms + 'ms');
		this._startAt(n, ms);
		return this.status();
	},

	/**
	 * With a gen (or, before the app learned the gen, a trackId), only stops
	 * that stream: Luna calls from separate bridges aren't ordered, so an old
	 * sound's stop can arrive after the next track's streamPlay. No args (the
	 * app closing) stops whatever is playing.
	 */
	stop: function (args) {
		args = args || {};
		var s = this.s;
		if (s && args.gen && args.gen !== s.gen) {
			return { returnValue: true, state: 'ignored', reason: 'stale gen' };
		}
		if (s && !args.gen && args.trackId && String(args.trackId) !== s.trackId) {
			return { returnValue: true, state: 'ignored', reason: 'other track' };
		}
		this._teardown();
		return { returnValue: true, state: 'stopped' };
	},

	setVolume: function (args) {
		var v = args && args.volume;
		if (typeof v !== 'number' || isNaN(v)) { return { returnValue: false, errorText: 'volume must be a number' }; }
		this.volume = Math.max(0, Math.min(100, v));
		if (this.s && this.s.child) { this._applyVolume(this.s, 3); }
		return { returnValue: true, volume: this.volume };
	},

	/**
	 * Per-stream volume through PulseAudio, found by gst's pid (from mlbatbat11).
	 *
	 * The SYSTEM volume lives in this same field. Measured on the Go: audiod
	 * applies the media volume (the hardware keys) by writing each stream's own
	 * sink-input volume - already there the moment the stream appears, on a
	 * curve (system 0 -> 0%, 10 -> 25%, 30 -> 34%, 50 -> 46%, 100 -> 100%) -
	 * and the sinks stay at 100%. Writing the app volume straight in overwrote
	 * the system level, so with the keys at 0 every new track played at 70%
	 * until the next key press made audiod write it back.
	 *
	 * So the stream gets audiod's level x the app volume. audiod's level is read
	 * off the stream before our first write (s.sysPct), and re-read whenever
	 * audiod says the system volume changed - it has just overwritten ours then.
	 *
	 * opts.relearn: called for an audiod volume change; sysVol is its new value.
	 */
	_applyVolume: function (s, retries, opts) {
		var self = this;
		opts = opts || {};
		if (!s.child || !s.child.pid) { return; }
		var child = s.child, pid = String(child.pid), out = '', list;
		try { list = cp.spawn(PACTL, ['list', 'sink-inputs']); }
		catch (e) { log('pactl list failed: ' + e); return; }
		if (list.stdout) { list.stdout.on('data', function (d) { out += d; }); }
		list.on('exit', function () {
			if (s !== self.s || s.child !== child) { return; }
			var found = findSinkInput(out, pid);
			if (!found) {
				if (retries > 0) { setTimeout(function () { self._applyVolume(s, retries - 1, opts); }, 300); }
				else { log('no sink-input for gst pid ' + pid + '; volume not applied'); }
				return;
			}
			if (s.sysPct === null) {
				// Untouched by us yet: what's there is audiod's level.
				s.sysPct = found.pct;
			} else if (opts.relearn) {
				if (opts.sysVol === 0) {
					s.sysPct = 0;
				} else if (Math.abs(found.pct - s.lastPct) > 1) {
					s.sysPct = found.pct;       // audiod has rewritten it
				} else if (retries > 0) {
					// audiod hasn't written it yet - look again shortly.
					setTimeout(function () { self._applyVolume(s, retries - 1, opts); }, 400);
					return;
				}
			}
			var frac = (s.sysPct / 100) * (self.volume / 100);
			s.lastPct = Math.round(frac * 100);
			try { cp.spawn(PACTL, ['set-sink-input-volume', found.idx, String(Math.round(frac * 65536))]); }
			catch (e) { log('set-sink-input-volume failed: ' + e); }
		});
	},

	/**
	 * Follow the system (hardware-key) volume, so the product above can be
	 * re-applied after audiod overwrites it. One subscription for the service's
	 * lifetime; it only matters while a stream is playing.
	 */
	_watchSystemVolume: function () {
		if (this.sysSub || !PalmCall) { return; }
		var self = this;
		try {
			this.sysSub = PalmCall.call('palm://com.palm.audio/media/', 'status', { subscribe: true });
			this.sysSub.then(function onStatus(f) {
				var r;
				try { r = f.result; }
				catch (e) { log('audio status subscription failed: ' + e); self.sysSub = null; return; }
				if (r && r.action === 'changed' && r.changed && r.changed.indexOf('volume') > -1) {
					var s = self.s;
					if (s && s.child && s.sysPct !== null) {
						setTimeout(function () {
							self._applyVolume(s, 2, { relearn: true, sysVol: r.volume });
						}, 300);
					}
				}
				f.then(onStatus);
			});
		} catch (e) {
			log('audio status subscribe failed: ' + e);
			this.sysSub = null;
		}
	},

	status: function () {
		var s = this.s;
		if (!s) { return { returnValue: true, state: 'none' }; }
		var pos = s.baseMs || 0;
		pos += s.playedMs || 0;
		if (s.state === 'playing' && s.playingAt) { pos += Date.now() - s.playingAt; }
		if (s.durationMs && pos > s.durationMs) { pos = s.durationMs; }
		var out = {
			returnValue: true,
			trackId: s.trackId,
			state: s.state,
			positionMs: Math.round(pos),
			durationMs: s.durationMs,
			gen: s.gen
		};
		if (s.segments) {
			out.segmentsTotal = s.segments.length;
			out.segmentsSent = s.writeIdx || 0;
		}
		if (s.error) { out.errorText = s.error; }
		return out;
	}
};

// Builds up to 4.4.5 suspended the whole audio sink on pause; one that died
// while paused would have left every sound on the device silenced. Undo that,
// and reap any gst-launch of ours a dead service left running.
Streamer._suspendSink(false);
reapGst(0);

/* ------------------------------------------------------- generic http proxy */

/**
 * Lets the app make an arbitrary request through the service's patched curl.
 * Not needed for metadata (the app's own XHR reaches the API fine), but useful
 * for diagnostics and for anything that turns out to need a non-WebKit path.
 */
function httpRequest(args, onDone) {
	args = args || {};
	if (!args.url) { onDone({ returnValue: false, errorText: 'httpRequest needs url' }); return; }

	var curlArgs = ['-sS', '-L', '--max-time', '60', '-w', '\\n__HTTP_STATUS__%{http_code}'];
	if (args.method && args.method !== 'GET') { curlArgs.push('-X', args.method); }
	if (args.headers) {
		for (var k in args.headers) {
			if (args.headers.hasOwnProperty(k)) { curlArgs.push('-H', k + ': ' + args.headers[k]); }
		}
	}
	if (args.body) { curlArgs.push('--data-binary', args.body); }
	curlArgs.push(args.url);

	var out = '', err = '';
	var child;
	try {
		child = cp.spawn(CURL, curlArgs);
	} catch (e) {
		onDone({ returnValue: false, errorText: 'curl spawn failed: ' + e });
		return;
	}
	if (child.stdout) { child.stdout.on('data', function (d) { out += d; }); }
	if (child.stderr) { child.stderr.on('data', function (d) { err += d; }); }

	child.on('exit', function (code) {
		if (code !== 0) {
			onDone({ returnValue: false, errorText: 'curl exit ' + code + ': ' + err });
			return;
		}
		var status = 0;
		var marker = out.lastIndexOf('\n__HTTP_STATUS__');
		if (marker > -1) {
			status = parseInt(out.substring(marker + 16), 10) || 0;
			out = out.substring(0, marker);
		}
		onDone({ returnValue: (status >= 200 && status < 400), status: status, body: out });
	});
}

/* --------------------------------------------- web-player client_id lookup */

/**
 * SoundCloud's public web-player client_id rotates, and is published nowhere -
 * the web player carries it inside one of its own asset bundles. Discovery is
 * therefore: fetch soundcloud.com, take the a-v2.sndcdn.com/assets/*.js URLs it
 * lists, and look for client_id:"..." in each.
 *
 * MEASURED ON DEVICE: the id sits at byte ~975 of a 2.9 MB bundle, and the CDN
 * answers Range with 206. So each bundle is probed with a 64 KB ranged request
 * and the whole discovery costs ~130 KB and about 2 seconds. Never pull a whole
 * bundle for this - it is 32 characters near the front of a multi-megabyte file.
 *
 * This is inherently fragile: client_id:"..." is a pattern in minified output,
 * not a contract. It fails soft - the app keeps using whatever id it has.
 */
var SC_HOME = 'https://soundcloud.com/';
var SC_UA = 'Mozilla/5.0';
var ASSET_RE = /https:\/\/a-v2\.sndcdn\.com\/assets\/[^"']+\.js/g;
var CLIENT_ID_RE = /client_id\s*[:=]\s*"([A-Za-z0-9]{16,})"/;

function discoverClientId(args, onDone) {
	curl(['-sS', '-L', '--max-time', '30', '-A', SC_UA, SC_HOME], function (err, html) {
		if (err) {
			onDone({ returnValue: false, errorText: 'homepage fetch failed: ' + err });
			return;
		}

		var found = html.match(ASSET_RE) || [];
		var seen = {}, bundles = [];
		for (var i = 0; i < found.length; i++) {
			if (!seen[found[i]]) { seen[found[i]] = true; bundles.push(found[i]); }
		}
		if (!bundles.length) {
			onDone({ returnValue: false, errorText: 'no asset bundles listed on the homepage' });
			return;
		}

		var idx = 0;
		(function probeNext() {
			if (idx >= bundles.length) {
				onDone({ returnValue: false,
					errorText: 'client_id not found in ' + bundles.length + ' bundles' });
				return;
			}
			var url = bundles[idx++];
			curl(['-sS', '--max-time', '20', '-A', SC_UA, '-r', '0-65535', url],
				function (e2, head) {
					var m = (!e2 && head) ? head.match(CLIENT_ID_RE) : null;
					if (m) {
						log('discovered client_id from ' + url);
						onDone({ returnValue: true, clientId: m[1], source: url });
						return;
					}
					probeNext();
				});
		})();
	});
}

/* -------------------------------------------------------------- assistants */

function readArgs(self, future) {
	if (self && self.controller && self.controller.args) { return self.controller.args; }
	if (future && future.args) { return future.args; }
	return {};
}

var FetchTrackCommandAssistant = function () {};
FetchTrackCommandAssistant.prototype.run = function (future) {
	future.result = Fetcher.fetch(readArgs(this, future));
	return future;
};

var GetFetchStatusCommandAssistant = function () {};
GetFetchStatusCommandAssistant.prototype.run = function (future) {
	future.result = Fetcher.status(readArgs(this, future));
	return future;
};

var CancelFetchCommandAssistant = function () {};
CancelFetchCommandAssistant.prototype.run = function (future) {
	future.result = Fetcher.cancel(readArgs(this, future));
	return future;
};

var ReleaseTrackCommandAssistant = function () {};
ReleaseTrackCommandAssistant.prototype.run = function (future) {
	future.result = Fetcher.release(readArgs(this, future));
	return future;
};

var ClearCacheCommandAssistant = function () {};
ClearCacheCommandAssistant.prototype.run = function (future) {
	future.result = Fetcher.clear();
	return future;
};

// Async: per Foundations' Future docs, future.result may be assigned later
// rather than synchronously before returning - which is what's needed here,
// since the result only exists once curl exits.
var DiscoverClientIdCommandAssistant = function () {};
DiscoverClientIdCommandAssistant.prototype.run = function (future) {
	discoverClientId(readArgs(this, future), function (result) {
		future.result = result;
	});
	return future;
};

var HttpRequestCommandAssistant = function () {};
HttpRequestCommandAssistant.prototype.run = function (future) {
	httpRequest(readArgs(this, future), function (result) {
		future.result = result;
	});
	return future;
};

/* ------------------------------------------------- streaming player commands */

var StreamPlayCommandAssistant = function () {};
StreamPlayCommandAssistant.prototype.run = function (future) {
	future.result = Streamer.play(readArgs(this, future));
	return future;
};

var StreamPauseCommandAssistant = function () {};
StreamPauseCommandAssistant.prototype.run = function (future) {
	future.result = Streamer.pause();
	return future;
};

var StreamResumeCommandAssistant = function () {};
StreamResumeCommandAssistant.prototype.run = function (future) {
	future.result = Streamer.resume();
	return future;
};

var StreamSeekCommandAssistant = function () {};
StreamSeekCommandAssistant.prototype.run = function (future) {
	future.result = Streamer.seek(readArgs(this, future));
	return future;
};

var StreamStopCommandAssistant = function () {};
StreamStopCommandAssistant.prototype.run = function (future) {
	future.result = Streamer.stop(readArgs(this, future));
	return future;
};

var StreamStatusCommandAssistant = function () {};
StreamStatusCommandAssistant.prototype.run = function (future) {
	future.result = Streamer.status();
	return future;
};

var StreamVolumeCommandAssistant = function () {};
StreamVolumeCommandAssistant.prototype.run = function (future) {
	future.result = Streamer.setVolume(readArgs(this, future));
	return future;
};
