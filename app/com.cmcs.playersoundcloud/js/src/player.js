(function(window) {

  function Player(options) {
    $.extend(this, {
      selector      : '#player',
      width : 400,
      height: 400,
      volume : typeof storage.volume === 'number' ? storage.volume : 70, // in percent (0 is a real setting)
      soundManager  : {
        url : 'js/lib/sm2/swf/',
        flashVersion : 9,
        useFlashBlock : false
      },
      theme : {
        progress : {
          background : {
            color : 'rgba(0,0,0,1)',
            radius : 196
          },
          buffering : { // buffer bar
            radius: 110,
            color : "#b0b0b0"
          },
          playing : {
            radius: 196, // waveform highlighter height
            color: "#11db11"
          },
          bufferOverlay : { // buffer bar overlay
            radius: 110,
            color : "rgba(1, 0, 1, 0.5)"
          },
          inner : { // innermost circle
            radius : 105,
            color : 'black'
          }
        },
        waveform : {
          slices : 600, // number of slices to cut the sound cloud wave form into
          height : 100, // height of the waveform to render
          offset : 197, // translate this far off of the center
          color  : "rgba(0,0,0,1)", // color of the waveform
          background : "rgba(255,255,255,1)", // color behind the waveform
          replace : 'white', // initial color that the waveform replaces
          compositeOperations : {
            replace : 'source-over', // bottom of the stack
            background : 'source-out', // replace the waveform
            slice : 'destination-out',
          },
          outerWidth: 5 // skew the waveform slice so it is bigger on the outside of the circle
        },
        loading : {

          slices: 50, // total number of slices
          speed : 4, // fall speed of slices
          rate : 16, // time between slice changes
          fade : {
            hide : 700, // time to fade in in ms
            show : 100 // time to fade out in ms
          },
          inner: {
            radius : 50, // inner circle radius
            color : '#000', // inner circle color
          },
          slice : {
            radius : 200, // maximum size of the slices
            color : '#000', // slice color
          }
        }
      }
    }, options);

    this.controls = {};
    this.layers = [];
    this.render();
    this.bind();

    this.radius = this.width/2 - 3;
    this.center = this.width/2;

    $.extend(soundManager, this.soundManager);

    var current = this.init.length;
    while(current--) {
      this.init[current](this);
    }

    var that = this;
    setInterval(function() {
      that.tick();
    }, 1000/30);
  }

  Player.prototype = {
    width : 800,
    height : 800,
    fadeInSpeed : 100,
    fadeOutSpeed : 100,
    sound : null,
    init : [],
    render : function() {
      this.el = $(this.selector);
      this.el.addClass('container');
      this.resize();
    },
    resize : function(width, height) {
      this.width = parseInt(width || this.width, 10);
      this.height = parseInt(height || this.height, 10);
      this.el.css({
        width : this.width,
        height: this.height
      });
      this.el.trigger('resize', width);
    },

    bind : function() {
      $('.unselectable', this.el).live('dragstart', function(e) {
        e.preventDefault();
        e.stopImmediatePropagation();
        return false;
      });
    },

    onTrackInfo : function(o, fn) {
      var that = this;
      this.el.trigger('trackinfo', o);
      this.createSound(o, function() {
        that.el.trigger('loaded');
        if (fn) {
          fn();
        }
      });
    },

    load : function(id, fn) {
      if (this.sound) {
        this.sound.destruct();
        this.sound = null;
      }

      var that = this;
      this.el.trigger('loading');

      function handle(err, o) {
        if (err) {
          // Surface it rather than hanging on a spinner forever - the old code
          // had no error path at all, so a dead endpoint just spun.
          try { console.log('[Player] load failed: ' + err); } catch (e) {}
          that.el.trigger('loaderror', { error: err });
          return;
        }
        that.onTrackInfo(o, fn);
      }

      if (typeof id === 'object' && id !== null) {
        // Already have the full track object (the search path) - no lookup needed.
        this.track = id.id;
        handle(null, id);
      } else if (typeof id === 'number') {
        this.track = id;
        SCApi.track(id, handle);
      } else {
        SCApi.resolve(id, handle);
      }
    },

    createSound : function(o, fn) {
      var that = this;

      // gst mode: the service streams and plays the audio itself (SoundCloud
      // is AAC-only now, which <audio> can't play here). Mock/local sources
      // have no `kind` and still go through SoundManager2.
      if ((window.SCConfig || {}).STREAM_MODE === 'gst') {
        SCApi.streamSourceUrl(o, function(err, src) {
          if (err) {
            try { console.log('[Player] no stream source: ' + err); } catch (e) {}
            that.el.trigger('loaderror', { error: err });
            return;
          }
          if (src && src.kind && /^https?:/.test(src.url)) {
            that._createGstSound(o, src, fn);
          } else {
            o._resolved_stream_url = src.url;
            that._createSoundWithUrl(o, fn);
          }
        });
        return;
      }

      // The stream URL is resolved through SCApi's single seam (direct vs
      // plain-http relay) before SoundManager2 ever sees it.
      SCApi.streamUrl(o, function(st) {
        that.el.trigger('fetchprogress', st);
      }, function(err, url) {
        if (err) {
          try { console.log('[Player] no stream url: ' + err); } catch (e) {}
          that.el.trigger('loaderror', { error: err });
          return;
        }
        o._resolved_stream_url = url;
        that._createSoundWithUrl(o, fn);
      });
    },

    _createGstSound : function(o, src, fn) {
      var that = this;
      if (this.sound) { this.sound.destruct(); }

      this.sound = new GstSound({
        src: src,
        track: o,
        volume: this.volume,
        whileloading : function(value, total) {
          that.el.trigger('buffering', { value : value, total: total });
        },
        whileplaying : function() {
          that.el.trigger('playing', { value : this.position, total: o.duration });
        },
        onfinish : function() {
          that.el.trigger('finished');
        },
        onvolume : function(v) {
          if (that.volumeShow) { that.volumeShow(v); }
        },
        onstate : function(state) {
          // The first sound takes a few seconds (playlist, first segment,
          // gst startup) - say so rather than look hung.
          if (state === 'starting') { that.el.trigger('fetchprogress', { label: 'Starting\u2026' }); }
          if (state === 'playing')  { that.el.trigger('fetchprogress', { label: '' }); }
        },
        onerror : function(msg) {
          that.el.trigger('loaderror', { error: msg });
        }
      });
      if (fn) { fn(); }
      this.el.trigger('sound:created');
    },

    _createSoundWithUrl : function(o, fn) {
      var that = this;
      soundManager.onready(function() {
        that.el.trigger('soundmanager:ready');
        if (that.sound) {
          that.sound.destruct();
        }

        that.sound = soundManager.createSound({
          id : 'soundcloud-sound',
          url: o._resolved_stream_url,
          autoLoad: true,
          autoPlay: false,
          stream : true,
          volume: that.volume,
          whileloading : function() {
            that.el.trigger('buffering', { value : this.bytesLoaded, total: this.bytesTotal });
          },
          onfinish : function() {
            that.el.trigger('finished');
          },
          whileplaying : function() {
            that.el.trigger('playing', { value : this.position, total: o.duration })
          }
        });
        that.sound.meta = o;
        if (fn) {
          fn();
        }
        that.el.trigger('sound:created');
      });
    },

    tick : function() {
      var current = this.layers.length;
      while (current--) {
        this.layers[current].tick();
      }
    }
  };

  window.Player = Player;

})(window);;
