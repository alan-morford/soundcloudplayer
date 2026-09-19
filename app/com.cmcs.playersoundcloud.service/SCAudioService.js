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
	// Matches finished buffers, .part files from an interrupted fetch, and the
	// .hdr header dumps, so the startup sweep cannot leave any of them behind.
	return name.indexOf(CACHE_PREFIX) === 0 && /\.mp3(\.part(\.hdr)?)?$/.test(name);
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
