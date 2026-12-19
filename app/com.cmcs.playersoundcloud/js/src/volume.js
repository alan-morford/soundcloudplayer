(function(proto) {

  function Volume(player) {
    var that = this;
    this.player = player;
    this.render();
    this.bind();

    player.volumeControl = function(v) {
      if (typeof v !== 'undefined') {
        v = parseInt(v, 10);
        if (v < 0) {
          v = 0;
        } else if (v > 100) {
          v = 100;
        }
        if (player.sound) {
          player.sound.setVolume(v);
        }
        player.el.trigger('volume', v);
        player.volume = v;
        that.update(v);
        return v;
      }
      return player.volume;
    };

    // The system volume moved (hardware keys): show and remember it without
    // sending it back to the sound.
    player.volumeShow = function(v) {
      player.volume = v;
      player.el.trigger('volume', v);
      that.update(v);
    };
  }

  Volume.prototype = {
    render : function() {
      if (!this.el) {
        this.el = $('<div></div>');
        this.el.addClass('volume');
        this.el.addClass('unselectable');

        for (var i=0; i<10; i++) {
          this.el.append('<div class="bar"></div>');
        }
        this.player.el.append(this.el);
        this.el.hide();
      }

      this.el.css({
        left  : this.player.center-this.el.width()/2,
        top   : this.player.center+this.player.radius/3.25
      });


    },
    bind : function() {
      var that = this;
      this.player.el.bind('loaded', function() {
        that.el.css('display', 'block');
        that.el.css('opacity', 0.9);
        that.update(that.player.sound.volume);
      });

      this.player.el.bind('loading', function() {
        that.el.css('display', 'none');
      });


      var move = function(e) {
        var
        volumeWidth = that.el.width(),
        volumeOffset = that.el.offset(),
        x = e.clientX - (volumeOffset.left - window.scrollX),
        volume = (x/volumeWidth)*100;

        // A GstSound plays at the system volume (the hardware keys), which
        // an app can't set: the bar only shows it there.
        if (that.player.sound && that.player.sound.systemVolume) { return false; }

        // Through volumeControl, not sound.setVolume: it also records
        // player.volume (what the next track is created with) and fires the
        // 'volume' event that persists it.
        that.player.volumeControl(volume);
        return false;
      }

      $('.bar', this.el).bind('mousemove', this.animate);
      $('.bar', this.el).bind('click', this.animate);

      this.el.bind('click', move);
      this.el.bind('mousedown', function() {
        that.el.bind('mousemove', move);
        that.el.one('mouseup', function() {
          that.el.unbind('mousemove', move);
        });
        return false;
      });

    },

    animate : function() {
      if (!$(this).is('.animating')) {
        var originalHeight = $(this).height();
        $(this).addClass('animating');
        $(this).animate({ 'margin-top' : '-=15', height: '+=15', opacity: 1 }, 150, 'linear', function() {
          $(this).animate({ 'margin-top' : '+=15', height: '-=15', opacity: 0.9 }, 150, 'linear', function() {
            $(this).removeClass('animating');
            $(this).height(originalHeight);
          });
        });
      }
    },
    update : function(volume) {
      $('.bar', this.el).each(function(k) {
        if (k<volume/10) {
          $(this).addClass('active');
        } else {
          $(this).removeClass('active');
        }
      });
    }
  };

  proto.init.push(function(player) {
    new Volume(player);
  });

})(Player.prototype);;
