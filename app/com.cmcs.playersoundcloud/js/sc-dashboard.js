/*
 * sc-dashboard.js - notification-area "now playing" controls, like MLB At
 * Bat 11's AudioFlow dashboard.
 *
 * Plumbing, learned from Enyo 1.0's own source on the device (this app does
 * not load Enyo):
 *   - a dashboard is window.open(url, name, 'attributes={"window":"dashboard",
 *     "icon":...}') - enyo/.../windows/agent.js. The icon is the small one
 *     shown in the status bar.
 *   - PalmSystem.activate() brings the card back to the front.
 *
 * Shown whenever audio is playing or paused, app in front or not (MLB At
 * Bat's behaviour; 4.4.5's first build showed it only while carded, which the
 * user didn't want). Swiping it away stops playback (as in MLB At Bat): otherwise audio would be
 * left running with no visible control anywhere.
 */
(function(window) {

  var DASH_NAME = 'scplayer-dashboard';

  var player = null;
  var controls = {};
  var dashWin = null;
  var track = null;
  var status = 'idle';     // idle | starting | playing | paused

  function log(msg) { try { console.log('[SCDash] ' + msg); } catch (e) {} }

  function appUrl(file) {
    return String(window.location.href).replace(/[^\/]*([?#].*)?$/, '') + file;
  }

  function audible() {
    return !!(player && player.sound && track &&
      (status === 'starting' || status === 'playing' || status === 'paused'));
  }

  function state() {
    var text = track ? (track.username || '') : '';
    if (status === 'starting') { text = 'Starting…' + (text ? ' · ' + text : ''); }
    else if (status === 'paused') { text = 'Paused' + (text ? ' · ' + text : ''); }
    return {
      title: track ? track.title : 'SoundCloud Player',
      text: text,
      // Show the pause button while starting too: the tap intent is "stop".
      playing: status === 'playing' || status === 'starting',
      artwork: track && track.artwork_url ? String(track.artwork_url).replace(/^http:/, 'https:') : null,
      hasNext: !!(controls.hasNext && controls.hasNext()),
      hasPrev: !!(controls.hasPrev && controls.hasPrev())
    };
  }

  function windowOpen() {
    try { return dashWin && dashWin.closed === false; } catch (e) { return false; }
  }

  function open() {
    if (windowOpen()) { return; }
    if (!window.PalmSystem) { return; }   // desktop render: nothing to open
    var attrs = { window: 'dashboard', icon: 'icon-sm.png' };
    try {
      dashWin = window.open(appUrl('dashboard.html'), DASH_NAME, 'attributes=' + JSON.stringify(attrs));
      log('opened');
    } catch (e) {
      log('open failed: ' + e);
      dashWin = null;
    }
  }

  function close() {
    if (!windowOpen()) { dashWin = null; return; }
    // The dashboard's unload runs AFTER close() returns, so a flag reset here
    // would already be false by then - which made bringing the app to the
    // front look like a user swipe and stopped playback. Mark the window
    // itself instead; dashboard.html hands itself back in dashboardClosed().
    try { dashWin.scClosedByApp = true; } catch (e) {}
    try { dashWin.close(); } catch (e2) {}
    dashWin = null;
    log('closed');
  }

  /** Bring the dashboard in line with the current state. */
  function update() {
    if (audible()) {
      open();
      try { if (dashWin && dashWin.render) { dashWin.render(state()); } } catch (e) {}
    } else {
      close();
    }
  }

  var SCDash = {
    attach: function(p, c) {
      player = p;
      controls = c || {};
      var el = p.el;

      el.bind('trackinfo', function(e, o) { track = o; status = 'starting'; update(); });
      el.bind('fetchprogress', function(e, st) {
        // gst mode labels: "Starting..." while starting, '' once sound begins.
        if (st && typeof st.label === 'string') {
          if (st.label === '' && status === 'starting') { status = 'playing'; }
          update();
        }
      });
      el.bind('play', function() { if (status !== 'starting') { status = 'playing'; } update(); });
      el.bind('pause', function() { status = 'paused'; update(); });
      // 'finished' is followed straight away by the next track's 'trackinfo'
      // when there is one, so the dashboard only closes at the end of the queue.
      el.bind('finished', function() { status = 'idle'; setTimeout(update, 1500); });
      el.bind('loaderror', function() { status = 'idle'; setTimeout(update, 1500); });
    },

    // Called from dashboard.html.
    state: state,

    toggle: function() {
      if (!player || !player.sound) { return; }
      if (status === 'paused') { player.play(); } else { player.pause(); }
    },

    next: function() {
      if (controls.next) { controls.next(); }
    },

    prev: function() {
      if (controls.prev) { controls.prev(); }
    },

    openApp: function() {
      try { if (window.PalmSystem) { window.PalmSystem.activate(); } } catch (e) {}
    },

    /** The dashboard window is going away - by our close(), or a user swipe. */
    dashboardClosed: function(w) {
      if (w && w.scClosedByApp) { return; }     // we closed it
      if (w && dashWin && w !== dashWin) { return; }   // an older dashboard
      dashWin = null;
      log('swiped away - stopping playback');
      // A real stop, not a pause: a paused stream keeps the device's whole
      // audio sink suspended, which nobody would notice with the app hidden.
      if (player && player.sound) {
        player.sound.destruct();
        player.sound = null;
        player.paused = true;
        player.el.trigger('pause');   // in-app button back to "play"
      }
      status = 'idle';
    }
  };

  // The card is closing: take the dashboard with it (audio is stopped by
  // view.js's own unload handler).
  window.addEventListener('unload', function() { close(); }, false);

  window.SCDash = SCDash;

})(window);
