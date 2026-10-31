/**
 * sc-config.js - deployment configuration for the SoundCloud API.
 *
 * No client_secret here, ever. An ipk is a world-readable ar archive, so the
 * secret lives only on the broker; the device gets tokens, never the secret.
 *
 * MOCK: true serves everything from mock/*.json so search and playback UI are
 * testable with no credentials and no network. Flip to false once real
 * credentials exist (see Phase 4 in the plan).
 */
var SCConfig = {
	// Which backend the app talks to:
	//   "mock"      - js/sc-mock.js fixtures, no network
	//   "webplayer" - api-v2.soundcloud.com with a web-player client_id. This is
	//                 SoundCloud's own UNDOCUMENTED internal API, not the
	//                 sanctioned one. It is here so real playback could be
	//                 measured before API credentials were granted; it is not a
	//                 substitute for them. See README.
	//   "public"    - api.soundcloud.com with OAuth, per the published OpenAPI
	//                 spec. The real target.
	API_MODE: "webplayer",

	// Back-compat: MOCK is derived from API_MODE.
	MOCK: false,

	// Populated in Phase 4 from `node sc-api-auth.mjs`. Client id alone is no
	// longer sufficient to call the API - it identifies the app to the broker.
	CLIENT_ID: "",

	// Web-player client_id, lifted from a browser session HAR. Public in every
	// soundcloud.com page load; rotates periodically. This is the fallback -
	// see AUTO_REFRESH_CLIENT_ID below for how a rotated one is recovered.
	WEBPLAYER_CLIENT_ID: "OGA0P5R5U4CpyooNe9OUcnjIMxao2hB2",

	// When an api-v2 call returns 401/403 - what a rotated client_id looks like
	// - the service scrapes a current one from the web player's asset bundles
	// and the request is retried once. This is failure-triggered on purpose:
	// nothing polls, so a working id costs nothing, and recovery happens at the
	// moment it is needed rather than at the next tick of some timer. A
	// discovered id is cached in localStorage and preferred from then on.
	//
	// It only cures client_id rotation. If SoundCloud changes the api-v2
	// response shape, stops honouring anonymous ids, or restructures its
	// bundles (which would break the scrape itself), this does not help.
	// Set false to pin the compiled-in id and never scrape.
	AUTO_REFRESH_CLIENT_ID: true,

	API_V2_BASE: "https://api-v2.soundcloud.com",

	// Broker mints client-credentials tokens (it holds the secret) and, if the
	// TLS probe showed the media pipeline is on the old stack, also relays
	// audio bytes over plain http.
	BROKER_BASE_URL: "",

	// How the app turns a track into something <audio> can play. Set from the
	// on-device TLS probe result - see README.md's findings table.
	//   "service" - companion service curls the track to local storage and the
	//               app plays a file:// URL. Correct for this hardware: <audio>
	//               here cannot fetch https (media pipeline is held at TLS 1.0)
	//               but plays a local 44.1kHz mp3 fine.
	//   "direct"  - <audio> fetches the https stream itself. Only correct on a
	//               device whose media pipeline can do modern TLS.
	//   "gst"     - the service streams the HLS itself and plays it through
	//               gst-launch-0.10. Required since 2026-10, when SoundCloud
	//               went AAC-only for almost every track: <audio> here can't
	//               play AAC/MP4 at all. Also plays the remaining mp3 tracks.
	STREAM_MODE: "gst",

	API_BASE: "https://api.soundcloud.com",

	// policy SNIP tracks resolve fine but serve a ~30s preview from
	// cf-preview-media (the URL path is literally /preview/0/30/). They are
	// excluded by default: this is a music player, not a preview sampler, and
	// a queue of 30-second stubs is worse than a short queue of real tracks.
	// Set true to include them - they are tagged "preview" in the list.
	ALLOW_PREVIEWS: false,

	// GitHub "owner/repo" whose latest release js/sc-updater.js checks at launch.
	// Its tag (vX.Y.Z) is compared with appinfo.json's version, and its .ipk
	// asset is handed to Preware. Empty turns the update check off.
	UPDATE_REPO: "alan-morford/soundcloudplayer"
};
