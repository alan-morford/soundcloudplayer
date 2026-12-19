(function(window) {

  /*
   * GstSound - stands in for a SoundManager2 sound when audio plays through
   * the service's gst-launch pipeline (SCConfig.STREAM_MODE "gst").
   *
   * Why: since 2026-10 SoundCloud serves almost everything as AAC in
   * fragmented MP4, which this device's <audio> cannot play. The service
   * repackages it and plays it with gst-launch instead (see SCAudioService.js).
   *
   * The player's layers only ever touch player.sound through this surface:
   * play / pause / resume / paused, position / setPosition, volume /
   * setVolume, meta, destruct, plus the whileplaying / whileloading /
   * onfinish callbacks. Keeping exactly that shape is what lets the play
   * button, progress ring, scrubbing and volume work unchanged.
   *
   * Position: the service reports it on each poll; between polls it is
   * advanced locally so the progress ring (drawn at 30 fps) moves smoothly.
   */

  var POLL_MS = 500;
  var TICK_MS = 100;
  var SEEK_DEBOUNCE_MS = 350;   // scrubbing fires setPosition on every mousemove

  function log(msg) { try { console.log('[GstSound] ' + msg); } catch (e) {} }

  function GstSound(opts) {
    this.opts = opts;
    this.src = opts.src;
    this.meta = opts.track;
    this.volume = opts.volume;
    this.systemVolume = true;   // the volume bar is display-only (see setVolume)
    this.position = 0;
    this.paused = false;
    this.playState = 0;
    this._started = false;
    this._dead = false;
    this._finished = false;
    this._state = 'idle';
    this._gen = null;
    this._base = 0;
    this._baseAt = 0;
    this._lastSent = -1;
  }

  GstSound.prototype = {

    _svc : function(method, params, cb) {
      SCApi.service(method, params || {}, cb || function() {});
    },

    _duration : function() { return (this.meta && this.meta.duration) || 0; },

    play : function() {
      if (this._dead) { return; }
      if (this._started) {
        if (this.paused) { this.resume(); }
        else if (this._state === 'ended') { this._finished = false; this.setPosition(0); }
        return;
      }
      this._started = true;
      this.playState = 1;
      this._setState('starting');

      var that = this;
      this._svc('streamPlay', {
        trackId: String(this.meta.id),
        url: this.src.url,
        kind: this.src.kind,
        startMs: this.position,
        durationMs: this._duration()
      }, function(err, st) {
        if (that._dead) { return; }
        if (err) { that._fail('could not start stream: ' + err); return; }
        that._gen = st.gen;
        that._apply(st);
      });
      this._startTimers();
    },

    pause : function() {
      if (!this._started || this.paused || this._dead) { return; }
      this.paused = true;
      this._svc('streamPause');
    },

    resume : function() {
      if (!this.paused || this._dead) { return; }
      this.paused = false;
      this._base = this.position;
      this._baseAt = new Date().getTime();
      this._svc('streamResume');
    },

    setPosition : function(ms) {
      ms = Math.max(0, Math.min(parseInt(ms, 10) || 0, this._duration()));
      this.position = ms;
      this._base = ms;
      this._baseAt = new Date().getTime();
      if (!this._started || this._dead) { return; }

      var that = this;
      this._seeking = true;
      clearTimeout(this._seekTimer);
      this._seekTimer = setTimeout(function() {
        that._finished = false;
        that._svc('streamSeek', { ms: ms }, function(err, st) {
          if (that._dead) { return; }
          that._seeking = false;
          if (err) { that._fail('seek failed: ' + err); return; }
          that._gen = st.gen;
          that._apply(st);
        });
      }, SEEK_DEBOUNCE_MS);
    },

    // The volume is the system media volume (the hardware keys and their
    // HUD) and an app can't set it - see SCAudioService.js _watchSystemVolume.
    // So this only records the value; _apply follows the system's.
    setVolume : function(v) {
      this.volume = Math.max(0, Math.min(100, parseInt(v, 10) || 0));
    },

    destruct : function() {
      if (this._dead) { return; }
      this._dead = true;
      this._stopTimers();
      clearTimeout(this._seekTimer);
      // gen + trackId so a stop that reaches the service late can't kill
      // the NEXT track's stream, which may already have started.
      if (this._started) {
        this._svc('streamStop', { gen: this._gen, trackId: String(this.meta.id) });
      }
    },

    /* ------------------------------------------------------------ internals */

    _startTimers : function() {
      var that = this;
      this._pollTimer = setInterval(function() { that._poll(); }, POLL_MS);
      this._tickTimer = setInterval(function() { that._tick(); }, TICK_MS);
    },

    _stopTimers : function() {
      clearInterval(this._pollTimer);
      clearInterval(this._tickTimer);
    },

    _poll : function() {
      if (this._dead || this._seeking) { return; }
      var that = this;
      this._svc('streamStatus', {}, function(err, st) {
        if (that._dead || that._seeking) { return; }
        if (err) { return; }   // one missed poll is not a failure
        // Created synchronously by streamPlay, so 'none' after a start means
        // the service process restarted and the stream is gone for good.
        if (st.state === 'none' && that._gen !== null) {
          that._fail('the audio service restarted');
          return;
        }
        if (that._gen !== null && st.gen !== that._gen) { return; }   // stale
        that._apply(st);
      });
    },

    _apply : function(st) {
      var now = new Date().getTime();
      // The volume bar follows the hardware keys.
      if (typeof st.systemVolume === 'number' && st.systemVolume !== this.volume) {
        this.volume = st.systemVolume;
        if (this.opts.onvolume) { this.opts.onvolume.call(this, st.systemVolume); }
      }
      if (st.segmentsTotal && st.segmentsSent !== this._lastSent && this.opts.whileloading) {
        this._lastSent = st.segmentsSent;
        this.opts.whileloading.call(this, st.segmentsSent, st.segmentsTotal);
      }

      switch (st.state) {
        case 'starting':
          this._setState('starting');
          break;
        case 'playing':
          this._setState('playing');
          if (!this.paused) {
            this._base = st.positionMs;
            this._baseAt = now;
            this.position = st.positionMs;
          }
          if (this.opts.whileplaying) { this.opts.whileplaying.call(this); }
          break;
        case 'paused':
          this._setState('paused');
          this.position = st.positionMs;
          break;
        case 'ended':
          this._setState('ended');
          this.position = this._duration();
          if (!this._finished) {
            this._finished = true;
            this.playState = 0;
            if (this.opts.onfinish) { this.opts.onfinish.call(this); }
          }
          break;
        case 'error':
          this._fail(st.errorText || 'stream failed');
          break;
      }
    },

    _tick : function() {
      if (this._dead || this.paused || this._state !== 'playing') { return; }
      var p = this._base + (new Date().getTime() - this._baseAt);
      this.position = Math.min(p, this._duration());
    },

    _setState : function(s) {
      if (s === this._state) { return; }
      this._state = s;
      if (this.opts.onstate) { this.opts.onstate.call(this, s); }
    },

    _fail : function(msg) {
      if (this._dead) { return; }
      log('failed: ' + msg);
      this._stopTimers();
      this._dead = true;
      this._svc('streamStop', { gen: this._gen, trackId: String(this.meta.id) });
      if (this.opts.onerror) { this.opts.onerror.call(this, msg); }
    }
  };

  window.GstSound = GstSound;

})(window);
