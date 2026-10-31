/*
 * sc-updater.js - launch-time update check against this project's GitHub
 * releases, like MLB At Bat 11's checkForUpdate (views/Main.js there):
 *
 *   GitHub "latest release" -> compare its tag with appinfo.json's version ->
 *   if newer and it has an .ipk attached, show the release notes ->
 *   "Update" hands the .ipk URL to Preware, which downloads and installs it.
 *
 * Differences from MLB At Bat's: no Enyo here, so the popup is plain HTML
 * (#update-popup in index.html), and its changelog scrolls with iScroll -
 * index.html's global touchmove preventDefault makes overflow:auto inert.
 *
 * The GitHub call goes through the audio service's curl (httpRequest), as MLB
 * At Bat's does: there, a direct WebKit XHR to api.github.com never worked,
 * while curl from the same device answered in under a second.
 *
 * Silent on any failure (offline, rate limit, no release, no .ipk): an update
 * check must never get in the way of playing music. Failures are logged.
 */
(function(window) {

  var CHECK_DELAY_MS = 4000;   // after launch, so it never competes with startup
  var PREWARE_ID = 'org.webosinternals.preware';

  var pendingUrl = null;
  var changelogScroll = null;

  function log(msg) { try { console.log('[SCUpdate] ' + msg); } catch (e) {} }
  function cfg() { return window.SCConfig || {}; }

  /** The installed version, read from appinfo.json - the one place it lives. */
  function localVersion(cb) {
    var xhr = new XMLHttpRequest();
    xhr.onreadystatechange = function() {
      if (xhr.readyState !== 4) { return; }
      // file:// answers with status 0, so judge by the body.
      try { cb(JSON.parse(xhr.responseText).version || null); }
      catch (e) { cb(null); }
    };
    try { xhr.open('GET', 'appinfo.json', true); xhr.send(null); }
    catch (e) { cb(null); }
  }

  /** Numeric per-segment compare, so 4.10.0 beats 4.9.0. */
  function isNewer(remote, local) {
    var r = String(remote).split('.'), l = String(local).split('.');
    for (var i = 0; i < Math.max(r.length, l.length); i++) {
      var rv = parseInt(r[i], 10) || 0, lv = parseInt(l[i], 10) || 0;
      if (rv > lv) { return true; }
      if (rv < lv) { return false; }
    }
    return false;
  }

  /**
   * Release notes are GitHub markdown. A small, escaped-first subset covers how
   * this project writes them: **bold** section lines, "- " bullets, `code`.
   */
  function formatChangelog(md) {
    var html = String(md)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/\r\n/g, '\n');
    html = html
      .replace(/^##+\s*(.*)$/gm, '<strong>$1</strong>')
      .replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>')
      .replace(/`([^`]+)`/g, '<code>$1</code>');
    var out = [], lines = html.split('\n');
    for (var i = 0; i < lines.length; i++) {
      var line = lines[i];
      if (/^-\s+/.test(line)) { out.push('<div class="bullet">&bull; ' + line.replace(/^-\s+/, '') + '</div>'); }
      else if (line.replace(/\s+/g, '') === '') { out.push('<div class="gap"></div>'); }
      else { out.push('<div>' + line + '</div>'); }
    }
    return out.join('');
  }

  /** Raw Luna call for services other than our own (SCApi.service is ours only). */
  function luna(uri, params, cb) {
    if (!window.PalmServiceBridge) { cb('no PalmServiceBridge'); return; }
    var bridge = new PalmServiceBridge(), done = false;
    bridge.onservicecallback = function(text) {
      if (done) { return; }
      done = true;
      var msg = null;
      try { msg = JSON.parse(text); } catch (e) {}
      if (!msg || msg.returnValue === false) { cb((msg && msg.errorText) || 'call failed: ' + text); return; }
      cb(null, msg);
    };
    try { bridge.call(uri, JSON.stringify(params || {})); }
    catch (e) { done = true; cb('call threw: ' + e); }
  }

  var MAX_BOX_HEIGHT = 560;

  /**
   * Fit the box to the window. With the on-screen keyboard up the window is
   * only ~400px tall, and a fixed 560px box lost its title off the top and
   * its buttons behind the keyboard (seen on the Go: the app focuses search
   * on launch, so the keyboard is often up when the check comes back).
   */
  function fitBox() {
    var box = document.querySelector('#update-popup .update-box');
    if (!box) { return; }
    var h = Math.max(240, Math.min(MAX_BOX_HEIGHT, window.innerHeight - 40));
    box.style.height = h + 'px';
    box.style.marginTop = (-Math.round(h / 2)) + 'px';
    if (changelogScroll) { changelogScroll.refresh(); }
  }

  function showPopup(remote, local, notes) {
    var popup = document.getElementById('update-popup');
    if (!popup) { return; }
    // Nothing to type in a modal: drop the keyboard the search field raised.
    try { if (document.activeElement && document.activeElement.blur) { document.activeElement.blur(); } } catch (e) {}
    document.getElementById('update-version').textContent =
      'Version ' + remote + ' is available. You have ' + local + '.';
    document.getElementById('update-changelog').innerHTML = formatChangelog(notes);
    popup.style.display = 'block';
    fitBox();

    // iScroll measures on creation, so only once the popup is visible.
    if (window.iScroll) {
      if (!changelogScroll) {
        changelogScroll = new iScroll('update-changelog-wrap', { scrollbarClass: 'myScrollbar' });
      } else {
        changelogScroll.refresh();
        changelogScroll.scrollTo(0, 0, 0);
      }
    }
  }

  function hidePopup() {
    var popup = document.getElementById('update-popup');
    if (popup) { popup.style.display = 'none'; }
  }

  function install() {
    hidePopup();
    if (!pendingUrl) { return; }
    var url = pendingUrl;
    log('handing ' + url + ' to Preware');
    // Same contract as MLB At Bat: applicationManager "open" with
    // type:"install" tells Preware to fetch and install that .ipk itself.
    luna('palm://com.palm.applicationManager/open',
      { id: PREWARE_ID, params: { type: 'install', file: url } },
      function(err) {
        if (err) {
          // No Preware: let the browser fetch it instead, and stay open.
          log('Preware launch failed (' + err + '), opening in browser');
          luna('palm://com.palm.applicationManager/open', { target: url }, function() {});
          return;
        }
        // Preware is about to replace this app's files - give it a moment to
        // come forward, then close (which also stops playback cleanly).
        setTimeout(function() { window.close(); }, 2000);
      });
  }

  function check() {
    var repo = cfg().UPDATE_REPO;
    if (!repo || !window.SCApi || !SCApi.service) { return; }

    localVersion(function(local) {
      if (!local) { log('could not read appinfo.json version'); return; }
      SCApi.service('httpRequest', {
        url: 'https://api.github.com/repos/' + repo + '/releases/latest',
        headers: { 'Accept': 'application/vnd.github+json', 'User-Agent': 'SoundCloudPlayer-webOS' }
      }, function(err, res) {
        if (err) { log('check failed: ' + err); return; }
        var rel;
        try { rel = JSON.parse(res.body); } catch (e) { log('unparseable reply'); return; }
        if (!rel || !rel.tag_name) { log('no release tag in reply'); return; }

        var remote = String(rel.tag_name).replace(/^v/i, '');
        if (!isNewer(remote, local)) { log('up to date (' + local + ', latest ' + remote + ')'); return; }

        var assets = rel.assets || [], ipk = null;
        for (var i = 0; i < assets.length && !ipk; i++) {
          if (/\.ipk$/i.test(assets[i].name || '')) { ipk = assets[i]; }
        }
        // Nothing for "Update" to install - don't prompt.
        if (!ipk) { log(remote + ' has no .ipk attached'); return; }

        pendingUrl = ipk.browser_download_url;
        log('update available: ' + local + ' -> ' + remote);
        showPopup(remote, local, rel.body || '');
      });
    });
  }

  window.SCUpdater = { check: check, isNewer: isNewer, formatChangelog: formatChangelog };

  function wire() {
    var cancel = document.getElementById('update-cancel');
    var ok = document.getElementById('update-confirm');
    if (cancel) { cancel.addEventListener('click', hidePopup, false); }
    if (ok) { ok.addEventListener('click', install, false); }
    // The keyboard coming or going resizes the window.
    window.addEventListener('resize', function() {
      var popup = document.getElementById('update-popup');
      if (popup && popup.style.display === 'block') { fitBox(); }
    }, false);
    setTimeout(check, CHECK_DELAY_MS);
  }

  if (document.readyState === 'complete' || document.readyState === 'interactive') { wire(); }
  else { document.addEventListener('DOMContentLoaded', wire, false); }

})(window);
