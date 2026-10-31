/**
 * sc-api.js - the only module in this app that knows SoundCloud exists.
 *
 * The 4.3.3 app talked to a 2011 API that is gone in three separate ways:
 * plain http (now 301s to https), client_id-as-query-param auth (now OAuth
 * 2.1 bearer tokens), and the Groups API (deleted outright). Every one of
 * those call sites now routes through here.
 *
 * Two seams matter for the rest of the app:
 *   SCApi.streamUrl() - the single place a playable URL is produced, so the
 *                       direct-vs-relay decision from the TLS probe changes
 *                       exactly one function and nothing else.
 *   SCConfig.MOCK     - serves mock/*.json, so the UI is fully exercisable
 *                       before credentials exist.
 *
 * Written for webOS 3's WebKit: var only, no const/let, no arrow functions,
 * no template literals, no Promise.
 */
;(function(window) {

	var SCApi = {};

	var token = null;        // { value: "...", expires: <ms epoch> }
	var TOKEN_SKEW_MS = 60000;   // refresh a minute early rather than race expiry

	function cfg() {
		return window.SCConfig || {};
	}

	function log(msg) {
		try { console.log('[SCApi] ' + msg); } catch (e) {}
	}

	function mode() {
		var c = cfg();
		if (c.API_MODE) { return c.API_MODE; }
		return c.MOCK ? 'mock' : 'public';   // back-compat with the old flag
	}
	SCApi.mode = mode;

	/**
	 * One app-level track shape, whichever backend produced it. Everything the
	 * app stores and replays goes through here, so a track resolves its stream
	 * identically whether it came fresh from a search or from saved state.
	 */
	function normalizeTrack(t) {
		if (!t) { return null; }

		var out = {
			id: t.id,
			urn: t.urn || ('soundcloud:tracks:' + t.id),
			title: t.title || 'untitled',
			username: (t.user && t.user.username) || 'unknown',
			url: t.permalink_url,
			duration: t.duration,
			access: t.access,
			artwork_url: t.artwork_url,
			waveform_url: t.waveform_url,

			// `policy` is NOT the signal for playability - that was an earlier
			// mistake here which hid plenty of perfectly playable tracks,
			// including the account owner's own 2011 upload (policy MONETIZE,
			// no DRM, plays fine).
			//
			// The real signal is whether the track carries *-encrypted-hls
			// transcodings. Measured over samples from two HAR captures:
			//   encrypted variants present -> 5/5 returned 404 on BOTH the
			//       progressive and the plain-mp3 hls transcodings. The only
			//       playable form is Widevine CENC, which needs a CDM this
			//       device does not have. Listed plain paths are decorative.
			//   no encrypted variants      -> 5/5 returned 200, full length,
			//       regardless of policy (MONETIZE included).
			// policy SNIP still matters separately: those resolve 200 but the
			// published asset really is only 30s (URL paths are /0/30/ and the
			// API reports duration as 30000ms).
			policy: t.policy,

			// The canvas Info layer was written against the raw API shape and
			// reads data.user.username. Keep a minimal `user` so every layer
			// works off one normalized object without each needing to know
			// which backend produced it.
			user: { username: (t.user && t.user.username) || 'unknown' }
		};

		out.preview = (t.policy === 'SNIP');

		// mock fixtures
		if (t._mock_stream) { out._mock_stream = t._mock_stream; out._mock_hls = !!t._mock_hls; }

		// api-v2 carries the stream descriptors inline; keep only what playback
		// needs rather than the whole (large) track object.
		if (t.track_authorization) { out._wpAuth = t.track_authorization; }
		var tc = (t.media && t.media.transcodings) || null;
		var encrypted = false;
		if (tc) {
			for (var i = 0; i < tc.length; i++) {
				var proto = tc[i].format && tc[i].format.protocol;
				if (proto && proto.indexOf('encrypted') > -1) { encrypted = true; continue; }
				var mime = (tc[i].format && tc[i].format.mime_type) || '';
				// AAC in fragmented MP4: what nearly every track offers since
				// 2026-10. aac_160k when present, else whichever AAC (some
				// tracks have only aac_96k). Only the gst stream mode can play it.
				if (proto === 'hls' && mime.indexOf('audio/mp4') === 0 &&
					(!out._wpAac || tc[i].preset === 'aac_160k')) { out._wpAac = tc[i].url; }
				if (proto === 'progressive' && !out._wpProgressive) { out._wpProgressive = tc[i].url; }
				else if (proto === 'hls' && !out._wpHls &&
						 tc[i].format.mime_type &&
						 // Exact match: 'audio/mpegurl' (the abr_sq preset, which
						 // 404s anonymously) also contains 'mpeg'. Since 2026-10
						 // most tracks offer only AAC fMP4 HLS plus abr_sq, so a
						 // substring test routed them to a guaranteed 404.
						 tc[i].format.mime_type.split(';')[0] === 'audio/mpeg') { out._wpHls = tc[i].url; }
			}
		}

		// Unplayable if DRM is present, or if a track that listed transcodings
		// offered no plain path at all. Mock fixtures have no transcodings and
		// are exempt.
		var gst = cfg().STREAM_MODE === 'gst';
		out.unavailable = encrypted ||
			(!!tc && !out._wpProgressive && !out._wpHls && !(gst && out._wpAac));

		return out;
	}

	/**
	 * Split a track list into what is worth queueing and what is not.
	 *
	 *   blocked  - carries Widevine-encrypted transcodings (or offers no plain
	 *              stream at all). Both plain paths 404; unplayable here, ever.
	 *   previews - policy SNIP. Resolves, but serves ~30s from cf-preview-media.
	 *              Excluded unless SCConfig.ALLOW_PREVIEWS is on.
	 */
	function partitionPlayable(tracks) {
		var playable = [], blocked = 0, previews = 0;
		var allowPreviews = !!cfg().ALLOW_PREVIEWS;

		for (var i = 0; i < tracks.length; i++) {
			var t = tracks[i];
			if (!t) { continue; }

			if (t.unavailable) { blocked++; continue; }
			if (t.preview && !allowPreviews) { previews++; continue; }
			playable.push(t);
		}
		return { playable: playable, blocked: blocked, previews: previews };
	}
	SCApi.partitionPlayable = partitionPlayable;

	SCApi.normalizeTrack = normalizeTrack;

	/* --------------------------------------------------------- luna service */

	var SERVICE = 'palm://com.cmcs.playersoundcloud.service/';

	/**
	 * Call the companion audio service. This is a plain webOS "web" app, not
	 * Mojo or Enyo, so there is no framework service wrapper - PalmServiceBridge
	 * is the raw interface, and each call needs its own bridge instance because
	 * onservicecallback is a single slot, not a listener list.
	 */
	function svc(method, params, cb) {
		if (!window.PalmServiceBridge) {
			cb('PalmServiceBridge unavailable (not running on device?)', null);
			return;
		}
		var bridge = new PalmServiceBridge();
		var settled = false;

		bridge.onservicecallback = function(text) {
			if (settled) { return; }
			settled = true;
			var msg;
			try { msg = JSON.parse(text); }
			catch (e) { cb('bad service reply: ' + text, null); return; }

			if (msg.returnValue === false) {
				cb(msg.errorText || 'service call failed', null);
				return;
			}
			cb(null, msg);
		};

		try { bridge.call(SERVICE + method, JSON.stringify(params || {})); }
		catch (e) { settled = true; cb('service call threw: ' + e, null); }
	}

	SCApi.service = svc;

	/**
	 * Ask the service to pull a track down, then poll until it is on disk.
	 * onProgress, if given, is called with the status on each poll so the UI
	 * can show something during the wait (measured ~8-9s for a full track).
	 */
	function fetchViaService(track, src, onProgress, cb) {
		svc('fetchTrack', {
			trackId: String(track.id),
			url: src.url,
			hls: !!src.hls,
			durationMs: track.duration || 0
		}, function(err, res) {
			if (err) { cb(err, null); return; }
			if (res.state === 'ready') { cb(null, res.url); return; }

			var tries = 0;
			var poll = setInterval(function() {
				tries++;
				svc('getFetchStatus', { trackId: String(track.id) }, function(e2, st) {
					if (e2) { clearInterval(poll); cb(e2, null); return; }

					if (st.state === 'ready') {
						clearInterval(poll);
						log('fetched track ' + track.id + ': ' + st.bytes + ' bytes in ' +
							st.ms + 'ms (' + st.kbps + ' KB/s)' + (st.cached ? ' [cached]' : ''));
						cb(null, st.url);
						return;
					}
					if (st.state === 'failed' || st.state === 'cancelled') {
						clearInterval(poll);
						cb('fetch ' + st.state + ': ' + (st.errorText || ''), null);
						return;
					}
					// fetch() creates the job synchronously, so 'none' here means
					// the job vanished - the service process restarted. It is not
					// coming back, and without this the poll span the full 180s
					// showing "Buffering 0%" before timing out.
					if (st.state === 'none') {
						clearInterval(poll);
						cb('fetch lost: the audio service restarted', null);
						return;
					}
					if (onProgress) { onProgress(st); }

					// 180s ceiling matches curl's own --max-time in the service,
					// so this can't outlive the download it is waiting on.
					if (tries > 360) {
						clearInterval(poll);
						cb('fetch timed out', null);
					}
				});
			}, 500);
		});
	}

	/**
	 * Warm the cache for a track without waiting on it. Used to pull the next
	 * track down while the current one plays, so only the first track of a
	 * session ever waits.
	 */
	SCApi.prefetch = function(track) {
		if (!track || cfg().STREAM_MODE !== 'service') { return; }
		SCApi.streamSourceUrl(track, function(err, src) {
			if (err || !src || !/^https?:/.test(src.url)) { return; }
			svc('fetchTrack', {
				trackId: String(track.id),
				url: src.url,
				hls: !!src.hls,
				durationMs: track.duration || 0
			}, function() {});
		});
	};

	/* ------------------------------------------------------------------ mock */

	function mockSearch(q, cb) {
		if (!window.SCMock || !SCMock.collection) {
			cb('MOCK mode is on but js/sc-mock.js did not load', null);
			return;
		}

		var all = SCMock.collection;
		var out = [];
		var needle = $.trim(String(q || '')).toLowerCase();

		for (var i = 0; i < all.length; i++) {
			// Empty query returns everything - makes the fixture usable as a
			// "show me something" default in mock mode.
			if (!needle ||
				all[i].title.toLowerCase().indexOf(needle) > -1 ||
				all[i].user.username.toLowerCase().indexOf(needle) > -1) {
				out.push(all[i]);
			}
		}

		log('mock search "' + q + '" -> ' + out.length + ' tracks');

		// Defer so mock and live paths have the same async shape - a caller
		// that sets up UI state after calling search() behaves identically
		// either way.
		setTimeout(function() {
			cb(null, { collection: out, next_href: null });
		}, 0);
	}

	/* ------------------------------------------------------- api-v2 (webplayer) */

	/**
	 * The web-player client_id rotates, so the one compiled into sc-config.js
	 * has a shelf life. A discovered id is cached in localStorage under its own
	 * key - view.js clears only the 'state' key on launch, so this survives.
	 * Order of preference: discovered this session > cached > compiled-in.
	 */
	var CID_CACHE_KEY = 'sc_webplayer_client_id';
	var wpClientId = null;

	function currentClientId() {
		if (wpClientId) { return wpClientId; }
		try {
			var cached = window.localStorage.getItem(CID_CACHE_KEY);
			if (cached) { wpClientId = cached; return cached; }
		} catch (e) { /* localStorage unavailable - fall through */ }
		return cfg().WEBPLAYER_CLIENT_ID;
	}

	/**
	 * Ask the service to scrape a current client_id. Refreshes are collapsed:
	 * several in-flight requests can fail at once, and they must not each kick
	 * off their own scrape.
	 */
	var cidWaiters = null;

	function refreshClientId(cb) {
		if (cidWaiters) { cidWaiters.push(cb); return; }
		cidWaiters = [cb];

		var settle = function(id) {
			var waiting = cidWaiters;
			cidWaiters = null;
			for (var i = 0; i < waiting.length; i++) { waiting[i](id); }
		};

		svc('discoverClientId', {}, function(err, res) {
			if (err || !res || !res.clientId) {
				log('client_id refresh failed: ' + (err || 'no id returned'));
				settle(null);
				return;
			}
			if (res.clientId === currentClientId()) {
				// Same id we already had, so the 401 was not rotation. Retrying
				// with it would just fail again.
				log('client_id refresh returned the id already in use');
				settle(null);
				return;
			}
			wpClientId = res.clientId;
			try { window.localStorage.setItem(CID_CACHE_KEY, res.clientId); } catch (e) {}
			log('client_id refreshed from ' + res.source);
			settle(res.clientId);
		});
	}

	/**
	 * $.ajax for api-v2 calls. A 401/403 is what a rotated client_id looks like,
	 * so it triggers one discovery-and-retry before the caller's error handler
	 * ever runs - the caller cannot tell a recovered request from a clean one.
	 * Retried at most once per request, so a genuinely dead id fails normally
	 * instead of looping.
	 */
	function wpAjax(options) {
		var userError = options.error;
		var retried = false;

		(function fire() {
			$.ajax($.extend({}, options, {
				error: function(xhr, status, err) {
					var rotated = (xhr.status === 401 || xhr.status === 403);
					if (rotated && !retried && cfg().AUTO_REFRESH_CLIENT_ID !== false) {
						retried = true;
						refreshClientId(function(id) {
							if (!id) { if (userError) { userError(xhr, status, err); } return; }
							options.url = options.url.replace(
								/client_id=[^&]*/, 'client_id=' + encodeURIComponent(id));
							fire();
						});
						return;
					}
					if (userError) { userError(xhr, status, err); }
				}
			}));
		})();
	}

	function wpUrl(path, params) {
		var c = cfg();
		var q = ['client_id=' + encodeURIComponent(currentClientId())];
		for (var k in params) {
			if (params.hasOwnProperty(k) && params[k] !== undefined && params[k] !== null) {
				q.push(encodeURIComponent(k) + '=' + encodeURIComponent(params[k]));
			}
		}
		return (path.indexOf('http') === 0 ? path : c.API_V2_BASE + path) +
			(path.indexOf('?') > -1 ? '&' : '?') + q.join('&');
	}

	function wpSearch(q, opts, cb) {
		// /search/tracks, not /search - the universal endpoint mixes in playlists
		// and users (measured: only 14 of 25 results were tracks), and we can
		// only play tracks.
		var url = opts.next_href ? wpUrl(opts.next_href, {})
								 : wpUrl('/search/tracks', { q: q, limit: opts.limit || 25, offset: 0 });

		wpAjax({
			url: url,
			dataType: 'json',
			success: function(data) {
				var raw = (data && data.collection) || [];
				var out = [];
				for (var i = 0; i < raw.length; i++) {
					// Belt and braces - /search/tracks should already be tracks only.
					if (raw[i] && (!raw[i].kind || raw[i].kind === 'track')) {
						out.push(normalizeTrack(raw[i]));
					}
				}
				log('search "' + q + '" -> ' + out.length + ' tracks (of ' + raw.length + ' results)');
				cb(null, { collection: out, next_href: (data && data.next_href) || null });
			},
			error: function(xhr, status) {
				cb('search failed: HTTP ' + xhr.status + ' (' + status + ')', null);
			}
		});
	}

	/**
	 * Turn a transcoding descriptor into a real media URL. api-v2 hands back a
	 * short-lived signed CDN link rather than the audio itself.
	 */
	function wpResolveStream(track, cb) {
		var progressive = track._wpProgressive;
		var hls = track._wpHls;
		var chosen = progressive || hls;
		var kind = progressive ? 'mp3-file' : 'mp3-hls';

		// gst mode streams segment by segment, so HLS is the better fit even
		// for mp3: it seeks by segment rather than by guessed byte offset.
		if (cfg().STREAM_MODE === 'gst') {
			if (track._wpAac)  { chosen = track._wpAac; kind = 'aac-hls'; }
			else if (hls)      { chosen = hls; kind = 'mp3-hls'; }
		}

		if (!chosen) { cb('no playable transcoding for track ' + track.id, null); return; }

		wpAjax({
			url: wpUrl(chosen, { track_authorization: track._wpAuth }),
			dataType: 'json',
			success: function(data) {
				if (!data || !data.url) { cb('stream resolve returned no url', null); return; }
				cb(null, { url: data.url, hls: kind !== 'mp3-file', kind: kind });
			},
			error: function(xhr, status) {
				cb('stream resolve failed: HTTP ' + xhr.status + ' (' + status + ')', null);
			}
		});
	}

	/**
	 * Playlists are a different entity from tracks - kind:"playlist", their own
	 * search endpoint, and a tracks[] array. Only the first handful of entries
	 * come hydrated; the rest are {id} stubs (measured: 5 of 289), so opening a
	 * playlist needs a second, batched fetch.
	 */
	function normalizePlaylist(p) {
		var entries = p.tracks || [];
		var ids = [];
		for (var i = 0; i < entries.length; i++) {
			if (entries[i] && entries[i].id) { ids.push(entries[i].id); }
		}
		return {
			id: p.id,
			kind: 'playlist',
			title: p.title || 'untitled playlist',
			username: (p.user && p.user.username) || 'unknown',
			trackCount: p.track_count || ids.length,
			duration: p.duration,
			_entries: entries,
			_ids: ids
		};
	}

	function wpSearchPlaylists(q, opts, cb) {
		var url = opts.next_href ? wpUrl(opts.next_href, {})
								 : wpUrl('/search/playlists', { q: q, limit: opts.limit || 25, offset: 0 });
		wpAjax({
			url: url,
			dataType: 'json',
			success: function(data) {
				var raw = (data && data.collection) || [];
				var out = [];
				for (var i = 0; i < raw.length; i++) {
					if (raw[i]) { out.push(normalizePlaylist(raw[i])); }
				}
				log('playlist search "' + q + '" -> ' + out.length + ' playlists');
				cb(null, { collection: out, next_href: (data && data.next_href) || null });
			},
			error: function(xhr, status) {
				cb('playlist search failed: HTTP ' + xhr.status + ' (' + status + ')', null);
			}
		});
	}

	function normalizeUser(u) {
		return {
			id: u.id,
			kind: 'user',
			title: u.username || 'unknown',
			username: u.username || 'unknown',
			trackCount: u.track_count || 0,
			followers: u.followers_count || 0,
			avatar: u.avatar_url,
			permalink: u.permalink_url
		};
	}

	SCApi.searchUsers = function(q, opts, cb) {
		opts = opts || {};
		if (mode() !== 'webplayer') { cb('user search needs the webplayer backend', null); return; }

		var url = opts.next_href ? wpUrl(opts.next_href, {})
								 : wpUrl('/search/users', { q: q, limit: opts.limit || 25, offset: 0 });
		wpAjax({
			url: url,
			dataType: 'json',
			success: function(data) {
				var raw = (data && data.collection) || [];
				var out = [];
				for (var i = 0; i < raw.length; i++) {
					// Only users with something to play are worth listing.
					if (raw[i] && raw[i].track_count) { out.push(normalizeUser(raw[i])); }
				}
				log('user search "' + q + '" -> ' + out.length + ' users with tracks');
				cb(null, { collection: out, next_href: (data && data.next_href) || null });
			},
			error: function(xhr, status) {
				cb('user search failed: HTTP ' + xhr.status + ' (' + status + ')', null);
			}
		});
	};

	/** A user's own uploads, newest first - what tapping a user shows. */
	SCApi.userTracks = function(user, opts, cb) {
		opts = opts || {};
		if (mode() !== 'webplayer') { cb('user tracks need the webplayer backend', null); return; }

		wpAjax({
			url: wpUrl('/users/' + user.id + '/tracks', { limit: opts.limit || 50 }),
			dataType: 'json',
			success: function(data) {
				var raw = (data && data.collection) || [];
				var out = [];
				for (var i = 0; i < raw.length; i++) { out.push(normalizeTrack(raw[i])); }
				log('user "' + user.username + '" -> ' + out.length + ' tracks');
				cb(null, { collection: out, next_href: (data && data.next_href) || null });
			},
			error: function(xhr, status) {
				cb('user tracks failed: HTTP ' + xhr.status + ' (' + status + ')', null);
			}
		});
	};

	/**
	 * SoundCloud's genre slugs, as used by /recent-tracks/{genre}. Measured:
	 * this endpoint returns 100% playable tracks - no DRM, no 30s snippets -
	 * because it surfaces recent independent uploads rather than catalogue.
	 * That makes it the single best content source for this device.
	 */
	SCApi.GENRES = [
		{ slug: 'rock',           name: 'Rock' },
		{ slug: 'electronic',     name: 'Electronic' },
		{ slug: 'house',          name: 'House' },
		{ slug: 'techno',         name: 'Techno' },
		{ slug: 'drumandbass',    name: 'Drum & Bass' },
		{ slug: 'dubstep',        name: 'Dubstep' },
		{ slug: 'ambient',        name: 'Ambient' },
		{ slug: 'hiphoprap',      name: 'Hip-hop & Rap' },
		{ slug: 'metal',          name: 'Metal' },
		{ slug: 'jazzblues',      name: 'Jazz & Blues' },
		{ slug: 'classical',      name: 'Classical' },
		{ slug: 'country',        name: 'Country' },
		{ slug: 'reggae',         name: 'Reggae' },
		{ slug: 'indie',          name: 'Indie' },
		{ slug: 'folksingersongwriter', name: 'Folk' },
		{ slug: 'soundtrack',     name: 'Soundtrack' },
		{ slug: 'podcast',        name: 'Podcast' }
	];

	/** Recent uploads in a genre - the freshest fully-playable content. */
	SCApi.genreTracks = function(genre, opts, cb) {
		opts = opts || {};
		if (mode() !== 'webplayer') { cb('genre browse needs the webplayer backend', null); return; }

		var url = opts.next_href ? wpUrl(opts.next_href, {})
								 : wpUrl('/recent-tracks/' + genre.slug, { limit: opts.limit || 50 });
		wpAjax({
			url: url,
			dataType: 'json',
			success: function(data) {
				var raw = (data && data.collection) || [];
				var out = [];
				for (var i = 0; i < raw.length; i++) { out.push(normalizeTrack(raw[i])); }
				log('genre "' + genre.slug + '" -> ' + out.length + ' tracks');
				cb(null, { collection: out, next_href: (data && data.next_href) || null });
			},
			error: function(xhr, status) {
				cb('genre fetch failed: HTTP ' + xhr.status + ' (' + status + ')', null);
			}
		});
	};

	SCApi.searchPlaylists = function(q, opts, cb) {
		opts = opts || {};
		if (mode() === 'webplayer') { wpSearchPlaylists(q, opts, cb); return; }
		cb('playlist search is only implemented for the webplayer backend', null);
	};

	/**
	 * Hydrate a playlist's tracks, preserving playlist order.
	 *
	 * Batched because the stub list can be hundreds long and the ids go in the
	 * query string; 40 per request keeps the URL well clear of any limit.
	 * Capped overall so opening a 289-track playlist doesn't fire eight
	 * requests before anything can play.
	 */
	SCApi.playlistTracks = function(playlist, cb) {
		if (mode() !== 'webplayer') { cb('playlist tracks need the webplayer backend', null); return; }

		var MAX_TRACKS = 80;
		var BATCH = 40;

		var hydrated = {};
		var need = [];
		var i;

		for (i = 0; i < playlist._entries.length && i < MAX_TRACKS; i++) {
			var e = playlist._entries[i];
			if (!e || !e.id) { continue; }
			if (e.title) { hydrated[e.id] = normalizeTrack(e); }
			else { need.push(e.id); }
		}

		var batches = [];
		for (i = 0; i < need.length; i += BATCH) { batches.push(need.slice(i, i + BATCH)); }

		var pending = batches.length;
		function finish() {
			var out = [];
			for (var k = 0; k < playlist._entries.length && k < MAX_TRACKS; k++) {
				var id = playlist._entries[k] && playlist._entries[k].id;
				if (id && hydrated[id]) { out.push(hydrated[id]); }
			}
			log('playlist "' + playlist.title + '" -> ' + out.length + ' playable tracks');
			cb(null, out);
		}

		if (!pending) { finish(); return; }

		for (i = 0; i < batches.length; i++) {
			(function(ids) {
				wpAjax({
					url: wpUrl('/tracks', { ids: ids.join(',') }),
					dataType: 'json',
					success: function(list) {
						for (var j = 0; j < (list || []).length; j++) {
							hydrated[list[j].id] = normalizeTrack(list[j]);
						}
						if (--pending === 0) { finish(); }
					},
					error: function() {
						// A failed batch drops those tracks rather than the
						// whole playlist - partial is better than nothing.
						if (--pending === 0) { finish(); }
					}
				});
			})(batches[i]);
		}
	};

	/* ----------------------------------------------------------------- token */

	function tokenValid() {
		return token && token.value && token.expires > (new Date().getTime() + TOKEN_SKEW_MS);
	}

	/**
	 * Client-credentials token, minted by the broker because the secret can't
	 * ship on-device. Cached until shortly before expiry.
	 */
	SCApi.token = function(cb) {
		if (mode() !== 'public') { cb(null, 'no-token-needed'); return; }

		if (tokenValid()) { cb(null, token.value); return; }

		if (!cfg().BROKER_BASE_URL) {
			cb('no BROKER_BASE_URL configured - cannot mint a token', null);
			return;
		}

		$.ajax({
			url: cfg().BROKER_BASE_URL + '/soundcloud/token.php',
			dataType: 'json',
			type: 'POST',
			data: { client_id: cfg().CLIENT_ID },
			success: function(data) {
				if (!data || !data.access_token) {
					cb('broker returned no access_token', null);
					return;
				}
				var ttl = (data.expires_in || 3600) * 1000;
				token = { value: data.access_token, expires: new Date().getTime() + ttl };
				log('token acquired, expires in ' + Math.round(ttl / 1000) + 's');
				cb(null, token.value);
			},
			error: function(xhr, status) {
				cb('token request failed: ' + status + ' (HTTP ' + xhr.status + ')', null);
			}
		});
	};

	/**
	 * Authenticated GET against the API. Retries once on 401 with a fresh
	 * token, since a token can expire mid-session and the app should recover
	 * without the user noticing.
	 */
	function apiGet(path, params, cb, isRetry) {
		SCApi.token(function(err, tok) {
			if (err) { cb(err, null); return; }

			$.ajax({
				url: (path.indexOf('http') === 0) ? path : cfg().API_BASE + path,
				dataType: 'json',
				data: params || {},
				// Modern API is JSON+CORS only; JSONP is not supported and the
				// old dataType:'jsonp' fallback would silently never fire.
				headers: { 'Authorization': 'OAuth ' + tok, 'Accept': 'application/json' },
				success: function(data) { cb(null, data); },
				error: function(xhr, status) {
					if (xhr.status === 401 && !isRetry) {
						log('401 - refreshing token and retrying once');
						token = null;
						apiGet(path, params, cb, true);
						return;
					}
					cb('GET ' + path + ' failed: HTTP ' + xhr.status + ' (' + status + ')', null);
				}
			});
		});
	}

	SCApi.get = apiGet;

	/* ---------------------------------------------------------------- search */

	/**
	 * Replaces the old group-tracks call. linked_partitioning gives us
	 * next_href, which the playlist uses to page instead of the old
	 * "refill from groups on every finished track" behaviour.
	 */
	SCApi.search = function(q, opts, cb) {
		opts = opts || {};
		if (mode() === 'mock')      { mockSearch(q, cb); return; }
		if (mode() === 'webplayer') { wpSearch(q, opts, cb); return; }

		if (opts.next_href) {
			apiGet(opts.next_href, null, function(err, data) { cb(err, data); });
			return;
		}

		apiGet('/tracks', {
			q: q,
			access: 'playable',            // don't list what we can't play
			limit: opts.limit || 25,
			linked_partitioning: 'true'
		}, function(err, data) {
			if (err) { cb(err, null); return; }
			// linked_partitioning wraps results in {collection, next_href};
			// normalise so callers never have to care which shape came back.
			if (data && !data.collection && data.length !== undefined) {
				data = { collection: data, next_href: null };
			}
			cb(null, data);
		});
	};

	SCApi.track = function(id, cb) {
		if (mode() === 'mock') {
			mockSearch('', function(err, data) {
				if (err) { cb(err, null); return; }
				var list = data.collection;
				for (var i = 0; i < list.length; i++) {
					if (String(list[i].id) === String(id)) { cb(null, list[i]); return; }
				}
				cb('mock track ' + id + ' not found', null);
			});
			return;
		}
		apiGet('/tracks/' + id, null, cb);
	};

	SCApi.resolve = function(url, cb) {
		if (mode() === 'mock') { cb('resolve is not mocked', null); return; }
		apiGet('/resolve', { url: url }, cb);
	};

	/* ---------------------------------------------------------------- stream */

	/**
	 * THE SEAM. Everything else in the app asks for a URL here and plays it;
	 * nothing else builds one. Which branch is correct was settled by the
	 * on-device TLS probe (Phase 1) and is recorded in SCConfig.STREAM_MODE.
	 *
	 * "direct" - <audio> reaches SoundCloud's TLS 1.2+ CDN itself.
	 * "relay"  - it can't, so the broker fetches the bytes and re-serves them
	 *            over plain http, which the old media pipeline can read.
	 */
	/**
	 * The upstream URL the bytes actually live at - before any local caching.
	 * Separate from streamUrl() so prefetch can reuse it.
	 */
	SCApi.streamSourceUrl = function(track, cb) {
		if (mode() === 'mock') {
			cb(null, {
				url: track._mock_stream || 'probe-local.mp3',
				hls: !!track._mock_hls
			});
			return;
		}
		if (mode() === 'webplayer') { wpResolveStream(track, cb); return; }

		// URN, not numeric id - the spec's path is /tracks/{track_urn}/streams
		// with urn like "soundcloud:tracks:308946187". Track objects carry it
		// directly; build it from the id only as a fallback.
		var urn = track.urn || ('soundcloud:tracks:' + track.id);

		apiGet('/tracks/' + encodeURIComponent(urn) + '/streams', null, function(err, data) {
			if (err) { cb(err, null); return; }

			// Per soundcloud/api's own openapi/api.yaml, the Streams schema has
			// exactly three fields - hls_aac_160_url, hls_mp3_128_url and
			// preview_mp3_128_url. There is NO progressive full-length mp3, and
			// Track.stream_url is deprecated and preview-only. So a full track
			// means HLS, which the service assembles into one file.
			if (data && data.hls_mp3_128_url) {
				cb(null, { url: data.hls_mp3_128_url, hls: true });
				return;
			}
			// aac 160 only helps if the device can decode it; mp3 is the safe
			// path here (44.1kHz mp3 is the one format measured working), so
			// this is a deliberate last resort before giving up.
			if (data && data.hls_aac_160_url) {
				log('no mp3 variant for ' + track.id + ', falling back to aac');
				cb(null, { url: data.hls_aac_160_url, hls: true });
				return;
			}
			if (data && data.preview_mp3_128_url) {
				// access:"preview" tracks only ever expose a snippet.
				log('track ' + track.id + ' is preview-only');
				cb(null, { url: data.preview_mp3_128_url, hls: true, preview: true });
				return;
			}
			cb('no playable stream for track ' + track.id, null);
		});
	};

	SCApi.streamUrl = function(track, onProgress, cb) {
		// onProgress is optional - allow streamUrl(track, cb).
		if (typeof onProgress === 'function' && typeof cb !== 'function') {
			cb = onProgress;
			onProgress = null;
		}

		SCApi.streamSourceUrl(track, function(err, src) {
			if (err) { cb(err, null); return; }

			// A local/relative mock path needs no fetching.
			if (cfg().STREAM_MODE !== 'service' || !/^https?:/.test(src.url)) {
				cb(null, src.url);
				return;
			}
			fetchViaService(track, src, onProgress, cb);
		});
	};

	/**
	 * Drop a track's buffered file. Called as playback moves past a track -
	 * this is a streaming buffer, not a library, so nothing outlives its use.
	 */
	SCApi.release = function(track) {
		if (!track || cfg().STREAM_MODE !== 'service') { return; }
		svc('releaseTrack', { trackId: String(track.id) }, function() {});
	};

	/**
	 * Waveform image. Note the canvas layer reads pixels back via getImageData,
	 * which a cross-origin image taints in a standards-compliant WebKit - if
	 * the waveform breaks, disable that layer rather than chasing it. It is
	 * cosmetic and not on the critical path.
	 */
	SCApi.waveformUrl = function(track) {
		if (!track || !track.waveform_url) { return null; }
		return String(track.waveform_url).replace(/^http:/, 'https:');
	};

	/** Drop every buffered file - used when the app is closing. */
	SCApi.clearBuffer = function() {
		// gst mode: closing the card must also stop the audio, which plays in
		// the service's own process and would otherwise outlive the app.
		if (cfg().STREAM_MODE === 'gst') { svc('streamStop', {}, function() {}); return; }
		if (cfg().STREAM_MODE !== 'service') { return; }
		svc('clearCache', {}, function() {});
	};

	window.SCApi = SCApi;

})(window);
