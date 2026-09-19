/**
 * sc-mock.js - offline fixtures for MOCK mode.
 *
 * A plain JS global, NOT a .json file fetched over XHR. The first version was
 * mock/search.json loaded with $.ajax, which failed twice over: the fixtures
 * lived outside the app directory so palm-package never put them in the ipk,
 * and an XHR to a missing file:// path on this WebKit neither succeeds nor
 * fires an error - the app just sat on "Searching..." forever. A script tag
 * has no such failure mode: either the file is in the package and this global
 * exists, or the app fails loudly at startup.
 *
 * _mock_stream points at real https mp3s on purpose, so MOCK mode still
 * exercises the whole audio path (service curls it -> file:// -> <audio>)
 * rather than only the UI.
 */
var SCMock = {
  "collection": [
    {
      "id": 100000001,
      "title": "Ambient Drift - Night Cycle",
      "permalink_url": "https://soundcloud.com/mockartist/ambient-drift-night-cycle",
      "duration": 183000,
      "artwork_url": null,
      "waveform_url": null,
      "user": {
        "id": 900001,
        "username": "Mock Artist"
      },
      "access": "playable",
      "_mock_stream": "https://download.samplelib.com/mp3/sample-15s.mp3"
    },
    {
      "id": 100000002,
      "title": "Deep Space - Slow Orbit",
      "permalink_url": "https://soundcloud.com/mockartist2/deep-space-slow-orbit",
      "duration": 241000,
      "artwork_url": null,
      "waveform_url": null,
      "user": {
        "id": 900002,
        "username": "Another Mock"
      },
      "access": "playable",
      "_mock_stream": "https://download.samplelib.com/mp3/sample-30s.mp3"
    },
    {
      "id": 100000003,
      "title": "Sample 12s - service fetch test",
      "permalink_url": "https://soundcloud.com/mock/groove-salad",
      "duration": 0,
      "artwork_url": null,
      "waveform_url": null,
      "user": {
        "id": 900003,
        "username": "Sample Library"
      },
      "access": "playable",
      "_mock_stream": "https://download.samplelib.com/mp3/sample-12s.mp3"
    },
  {
    "id": 100000004,
    "title": "HLS assembly test (Apple audio-only VOD)",
    "permalink_url": "https://example.invalid/hls-test",
    "duration": 1800000,
    "artwork_url": null,
    "waveform_url": null,
    "user": { "id": 900004, "username": "HLS assembler check" },
    "access": "playable",
    "_mock_stream": "https://devstreaming-cdn.apple.com/videos/streaming/examples/bipbop_4x3/gear0/prog_index.m3u8",
    "_mock_hls": true
  }
  ],
  "next_href": null
};
