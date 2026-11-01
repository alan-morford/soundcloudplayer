$(function() {
  window.useHTML5Audio = true;
  var storage = window.storage = JSON.parse(localStorage.getItem('state') || '{ "tracks" : [] }');

  // A state blob saved by the old group-based build will still be sitting in
  // localStorage on any device that ran 4.3.3. Drop the dead key rather than
  // let it drive anything - the old $.each(storage.groups) guard called
  // reset(), which reloads, which re-reads the same bad state: a reload loop.
  if (storage.groups) {
    delete storage.groups;
  }

  // Track records gained fields (urn, access, mock flags) that playback needs.
  // A playlist saved before that would resolve streams wrongly and be very
  // confusing to debug, so retire it rather than half-migrate it.
  // The queue starts empty every launch. This is a streaming app: the buffer
  // is transient, so restoring a queue whose audio is long gone only produced
  // rows that had to be re-fetched anyway.
  storage.tracks = [];
  storage.current = null;
  storage.position = 0;
  storage.schema = 4;
  if (!storage.tracks) {
    storage.tracks = [];
  }

  var save = function() {
    localStorage.removeItem('state');
    localStorage.setItem('state', JSON.stringify(storage));
  };

  window.reset = function() {
    storage = {
      tracks : []
    };
    save();
    window.location.reload();
  };

  $('.reset').click(function(e) {
    e.preventDefault();
    e.stopImmediatePropagation();
    reset();
  })

  var player = window.player = new Player({});

  var trackById = function(id) {
    for (var i = 0; i < storage.tracks.length; i++) {
      if (String(storage.tracks[i].id) === String(id)) { return storage.tracks[i]; }
    }
    return null;
  };

  $('#playlist ul.queue a.play-track').live('click', function(e) {
    e.preventDefault();
    e.stopImmediatePropagation();

    $('#playlist ul.queue .active').removeClass('active');
    $(this).addClass('active');
    // Pass the track object, never the bare id. The id path goes back to the
    // API for a lookup we don't need and, outside "public" mode, can't do -
    // it failed with HTTP 429 against the unauthenticated public API while
    // the full record was already sitting in storage.
    var track = trackById($(this).attr('data-track-id'));
    if (!track) {
      $('.search-status').text('Track not found in playlist.');
      return false;
    }
    player.load(track, player.play);
    return false;
  });

  $('#playlist #buttons li').click(function(e) {
    e.preventDefault();
    e.stopImmediatePropagation();
    window.location.hash = $(this).find('a').attr('href');

    if ($(this).is('.playlist')) {
      scrollToTrack(0);
    }
    return false;
  });

  $('#playlist #buttons li a').click(function(e) {
    e.preventDefault();
  });

  var navigate = function() {
    $('#playlist .content > *').hide();

    var loc = 'playlist';
    if (window.location.hash.length > 1) {
      loc = window.location.hash.replace('#', '');
    }

    if (loc === 'playlist' && $('#playlist ul.queue li').length === 0) {
      window.location.hash = '#search';
      loc = 'search';
    }

    $('#playlist .content .' + loc).show();
    $('#playlist .content .' + loc).find(':input:first').focus();
    $('#playlist #buttons li.selected').removeClass('selected');
    $('#playlist #buttons li.' + loc).addClass('selected');

    // Every pane is display:none when iScroll measures #wrapper at startup, and
    // swapping panes changes the scroller's height. Without this the new pane
    // inherits the old one's scroll extent - a long pane (about, help) then
    // stops short or will not move at all.
    if (window.myScroll) { window.myScroll.refresh(); }
  };

  player.el.bind('finished', function() {
    $('#playlist .content a.active').parent().next('li').find('a').click()
  });

  // Track artwork in the empty space under the round player: centred on the
  // circle, as large as fits between it and the bottom of the screen (the
  // circle itself is 400px; ~300px is what's left below it on a 768px panel).
  // A track with no artwork shows nothing.
  var ART_GAP = 12;
  var artwork = $('#artwork');
  var artToken = 0;
  var artLoader = null;   // the in-flight Image - see tryLoad
  // True once the current track's image has loaded. Kept apart from
  // visibility: the keyboard shrinks the card, fitArtwork() then hides the art
  // for lack of room, and it has to come back when the keyboard goes away.
  var artReady = false;

  var placeArtwork = function() {
    if (artReady && fitArtwork()) { artwork.show(); }
  };

  var fitArtwork = function() {
    // Measured from where the player really is, not assumed at (0,0): #ui is
    // a .ui-box with 10px padding, and #player (no top/left of its own) sits
    // inside it, while #artwork's top/left count from the padding edge. The
    // first build assumed 0 and came out 10px left of the circle's centre.
    var pos = player.el.position();
    var top = pos.top + player.height + ART_GAP;
    var size = Math.min(player.width, $('#ui').innerHeight() - top - ART_GAP);
    if (size < 80) { artwork.hide(); return false; }   // no room worth using
    artwork.css({
      top: top,
      left: Math.round(pos.left + (player.width - size) / 2),
      width: size,
      height: size
    });
    return true;
  };

  var showArtwork = function(track) {
    var token = ++artToken;
    artReady = false;
    artwork.hide();
    var url = track && track.artwork_url;
    if (!url) { return; }
    url = String(url).replace(/^http:/, 'https:');
    // artwork_url is the 100px "-large" image; t300x300 is an exact fit here.
    var big = url.replace('-large.', '-t300x300.');

    // The loader is held in artLoader rather than only a local, so an old
    // WebKit can't garbage-collect a detached Image mid-load (onload would
    // then never fire).
    var tryLoad = function(src, fallback, retried) {
      var img = artLoader = new Image();
      img.onload = function() {
        if (token !== artToken) { return; }   // a newer track got there first
        artLoader = null;
        artwork.attr('src', src);
        artReady = true;
        placeArtwork();
      };
      img.onerror = function() {
        if (token !== artToken) { return; }
        if (fallback) { tryLoad(fallback, null, retried); return; }
        // Both sizes failed. Try again once, a moment later, in case the first
        // HTTPS connection to the image CDN failed while the app was starting.
        try { console.log('[artwork] load failed: ' + src); } catch (e) {}
        if (!retried) {
          setTimeout(function() {
            if (token === artToken) { tryLoad(big, big !== url ? url : null, true); }
          }, 1500);
        }
      };
      img.src = src;
    };
    tryLoad(big, big !== url ? url : null, false);
  };

  player.el.bind('trackinfo', function(e, data) { showArtwork(data); });
  $(window).bind('resize', placeArtwork);

  // Notification-area controls while the card is minimized (js/sc-dashboard.js).
  var nextTrackLink = function() {
    return $('#playlist .content a.active').parent().next('li').find('a');
  };
  var prevTrackLink = function() {
    return $('#playlist .content a.active').parent().prev('li').find('a');
  };
  if (window.SCDash) {
    SCDash.attach(player, {
      next: function() { nextTrackLink().click(); },
      hasNext: function() { return nextTrackLink().length > 0; },
      prev: function() { prevTrackLink().click(); },
      hasPrev: function() { return prevTrackLink().length > 0; }
    });
  }

  var appendTrackTimer;
  var updateTrackCount = function() {
    $('#buttons .playlist .count').text($('#playlist ul.queue li').length);
    $('#buttons .playlist .count').addClass('active');
    clearTimeout(appendTrackTimer);
    appendTrackTimer = setTimeout(function() {
      $('#buttons .playlist .count').removeClass('active');
    }, 2000);
  };

  var appendTrack = function(track) {
    var
    matches = track.title.match(/((^.*) - )?(.*)/),
    artist = track.username,
    title = track.title;

    if (matches[2]) {
      artist = matches[2];
      title = matches[3];
    }

    // Duration is shown because it is also the buffering cost: the whole
    // track is downloaded before playback starts, and SoundCloud search is
    // full of hour-plus DJ mixes that would mean minutes of waiting.
    var mins = '';
    if (track.duration) {
      var total = Math.round(track.duration / 1000);
      mins = ' <span class="dur">' + Math.floor(total / 60) + ':' +
             (total % 60 < 10 ? '0' : '') + (total % 60) + '</span>';
    }

    var tag = track.preview ? ' <span class="tag">preview</span>' : '';

    $('#playlist ul.queue').append(
      '<li><a class="play-track" href="#" data-track-id="' + track.id + '">' +
      artist + ' - ' + title + mins + tag + '</a></li>');

    updateTrackCount();
  };

  var tracklist = {};
  $.each(storage.tracks, function(idx, track) {
    tracklist[track.id] = true;
    appendTrack(track);
  });

  $('.search-query').bind('keydown', function(e) {
    e.stopPropagation();
    $(this).removeClass('error');
    if (e.keyCode === 13) {
      $('.do-search').click();
    }
  });

  var searching = false;
  var lastQuery = '';
  var nextPage = null;
  var searchMode = 'tracks';      // 'tracks' | 'playlists' | 'users' | 'genres'

  // SoundCloud has no artist field: /search/tracks is a free-text match over
  // the title the uploader typed, their username and the tags. Measured over
  // 30 live results, 18 matched in the title, 2 in the username and 10 in
  // neither (tag or description). So an artist name does work here, but it
  // surfaces re-uploads and edits - searching "aphex twin" returns nightcore
  // and slowed versions by other accounts, and the one hit from the real
  // account was DRM. The users tab is the actual artist lookup, which is why
  // that is the only hint that says "artist". The tab is labelled "artists"
  // but the mode, the .mode-users class and SCApi.searchUsers keep the name
  // SoundCloud uses for the entity, so the code still matches the API.
  var MODE_HINTS = {
    tracks:    'Search for a track.',
    playlists: 'Search playlists by title.',
    users:     'Search for an artist by name.'
  };

  // The tab handler below is otherwise the only thing that writes this, so on
  // a cold launch the hint stayed blank until you switched tabs and came back.
  // tracks is the tab that starts selected, so seed it here.
  $('.search-status').text(MODE_HINTS[searchMode] || '');

  // A mode tab is an <a>, so tapping one takes focus off the query field and
  // webOS pulls the on-screen keyboard down with it. Whether that is wanted
  // depends on whether the tab switch left anything on screen to read - see
  // the three branches below.
  //
  // Deferred to a timer on purpose: the blur that follows the tap lands after
  // the click handler returns, so focusing inline would just be undone.
  var focusQueryField = function() {
    setTimeout(function() { $('.search-query').focus(); }, 0);
  };

  $('.search-mode a').bind('click', function(e) {
    e.preventDefault();
    searchMode = $(this).is('.mode-playlists') ? 'playlists'
               : $(this).is('.mode-users')     ? 'users'   // tab reads "artists"
               : $(this).is('.mode-genres')    ? 'genres'
               : 'tracks';
    $('.search-mode a').removeClass('selected');
    $(this).addClass('selected');

    // No keyboard here: genres is a list to pick from, not something you type
    // at, and the keyboard would cover half of it.
    if (searchMode === 'genres') { showGenres(); return false; }

    // Re-run the current query in the new mode rather than making the user
    // retype it. No keyboard either - results are on their way and the point
    // of the switch is to read them.
    if ($.trim($('.search-query').val()) !== '') { $('.do-search').click(); return false; }

    // No query to re-run: clear whatever the previous mode left behind rather
    // than leaving, say, a genre list sitting under the "users" tab.
    clearResults();
    resultsById = {}; resultUsersById = {}; playlistsById = {};
    $('.search-status').text(MODE_HINTS[searchMode] || '');
    if (window.refreshResultsScroll) { window.refreshResultsScroll(); }

    // Nothing left on screen and nothing pending, so the next thing the user
    // does is type. Put the caret back rather than making them tap the field
    // again to get the keyboard they already had.
    focusQueryField();
    return false;
  });

  // One wording for both drop reasons, so the list length is never a mystery.
  var skippedNote = function(split) {
    var bits = [];
    if (split.blocked)  { bits.push(split.blocked + ' unplayable'); }
    if (split.previews) { bits.push(split.previews + ' preview-only'); }
    return bits.length ? ' (' + bits.join(', ') + ' skipped)' : '';
  };

  var clearResults = function() {
    $('#playlist .search .results').empty();
  };

  // Results are candidates, not queue entries. Tapping one is what puts it in
  // the queue - nothing is queued or played without the user asking.
  var appendResultTrack = function(track) {
    var mins = '';
    if (track.duration) {
      var total = Math.round(track.duration / 1000);
      mins = ' <span class="dur">' + Math.floor(total / 60) + ':' +
             (total % 60 < 10 ? '0' : '') + (total % 60) + '</span>';
    }
    var tag = track.preview ? ' <span class="tag">preview</span>' : '';

    resultsById[track.id] = track;
    $('#playlist .search .results').append(
      '<li><a class="add-track" href="#" data-track-id="' + track.id + '">' +
      track.username + ' - ' + track.title + mins + tag + '</a></li>');
  };

  var appendResultUser = function(u) {
    resultUsersById[u.id] = u;
    $('#playlist .search .results').append(
      '<li><a class="open-user" href="#" data-user-id="' + u.id + '">' +
      u.title + ' <span class="count">' + u.trackCount + ' tracks</span></a></li>');
  };

  var resultsById = {};
  var resultUsersById = {};

  // Tap a result -> append to the queue and play it.
  $('#playlist .search .results a.add-track').live('click', function(e) {
    e.preventDefault();
    e.stopImmediatePropagation();

    var track = resultsById[$(this).attr('data-track-id')];
    if (!track) { return false; }

    var isNew = !tracklist[track.id];
    if (isNew) {
      storage.tracks.push(track);
      tracklist[track.id] = true;
      appendTrack(track);
      save();
    }
    $(this).addClass('queued');

    // Append, don't hijack. Adding a track while something is playing must not
    // interrupt it - it only starts playback if the queue was idle.
    var playing = $('#playlist ul.queue a.active').length > 0;
    if (playing) {
      $('.search-status').text('Added "' + track.title + '" to the playlist.');
    } else {
      window.location.hash = '#playlist';
      $('#playlist ul.queue a[data-track-id="' + track.id + '"]').click();
    }
    return false;
  });

  // Genres are a fixed list, so switching to the mode shows them at once -
  // no query needed.
  var showGenres = function() {
    clearResults();
    resultsById = {}; resultUsersById = {};

    var g = SCApi.GENRES;
    for (var i = 0; i < g.length; i++) {
      $('#playlist .search .results').append(
        '<li class="genre"><a class="open-genre" href="#" data-genre="' + g[i].slug + '">' +
        g[i].name + '</a></li>');
    }
    $('.no-results').hide();
    $('.search-status').text('Pick a genre for the latest uploads.');
    if (window.refreshResultsScroll) { window.refreshResultsScroll(); }
  };

  $('#playlist .search .results a.open-genre').live('click', function(e) {
    e.preventDefault();
    e.stopImmediatePropagation();

    var slug = $(this).attr('data-genre');
    var genre = null;
    for (var i = 0; i < SCApi.GENRES.length; i++) {
      if (SCApi.GENRES[i].slug === slug) { genre = SCApi.GENRES[i]; }
    }
    if (!genre) { return false; }

    $('.search-status').text('Loading ' + genre.name + '...');
    SCApi.genreTracks(genre, {}, function(err, data) {
      if (err) { $('.search-status').text('Could not load genre: ' + err); return; }

      var split = SCApi.partitionPlayable((data && data.collection) || []);
      clearResults();
      for (var k = 0; k < split.playable.length; k++) { appendResultTrack(split.playable[k]); }

      $('.search-status').text(genre.name + ' - ' + split.playable.length +
        ' recent track' + (split.playable.length === 1 ? '' : 's') + skippedNote(split) + ' - tap to play.');
      if (window.refreshResultsScroll) { window.refreshResultsScroll(); }
    });
    return false;
  });

  // Tap a user -> list their uploads as results.
  $('#playlist .search .results a.open-user').live('click', function(e) {
    e.preventDefault();
    e.stopImmediatePropagation();

    var u = resultUsersById[$(this).attr('data-user-id')];
    if (!u) { return false; }

    $('.search-status').text('Loading ' + u.username + '...');
    SCApi.userTracks(u, {}, function(err, data) {
      if (err) { $('.search-status').text('Could not load user: ' + err); return; }

      var split = SCApi.partitionPlayable((data && data.collection) || []);
      clearResults();
      for (var i = 0; i < split.playable.length; i++) { appendResultTrack(split.playable[i]); }

      $('.search-status').text(u.username + ' - ' + split.playable.length +
        ' track' + (split.playable.length === 1 ? '' : 's') + skippedNote(split));
      if (window.refreshResultsScroll) { window.refreshResultsScroll(); }
    });
    return false;
  });

  // A playlist row: tapping it swaps the list for that playlist's tracks.
  var appendPlaylist = function(pl) {
    $('#playlist .search .results').append(
      '<li><a class="open-playlist" href="#" data-playlist-id="' + pl.id + '">' +
      pl.username + ' - ' + pl.title +
      ' <span class="count">' + pl.trackCount + ' tracks</span></a></li>');
  };

  var playlistsById = {};

  $('#playlist .search .results a.open-playlist').live('click', function(e) {
    e.preventDefault();
    e.stopImmediatePropagation();

    var pl = playlistsById[$(this).attr('data-playlist-id')];
    if (!pl) { return false; }

    $('.search-status').text('Opening "' + pl.title + '"...');

    SCApi.playlistTracks(pl, function(err, tracks) {
      if (err) { $('.search-status').text('Could not open playlist: ' + err); return; }

      // policy MONETIZE tracks 404 on stream resolve - no anonymous stream
      // exists. Drop them rather than leaving rows that can never play.
      var split = SCApi.partitionPlayable(tracks);
      tracks = split.playable;

      if (!tracks.length) {
        $('.search-status').text('Nothing playable in "' + pl.title + '" - ' +
          split.blocked + ' unplayable, ' + split.previews +
          ' preview-only. Major-label playlists are mostly restricted; ' +
          'try searching tracks instead.');
        window.location.hash = '#search';
        return;
      }

      // Append, don't take over. This used to clearQueue() first, which wiped
      // whatever was already queued - including a track mid-buffer that the
      // user was waiting on. Same rule as tapping a single result: adding
      // never interrupts what is playing.
      var playing = $('#playlist ul.queue a.active').length > 0;
      var firstAdded = null;
      var added = 0;

      for (var i = 0; i < tracks.length; i++) {
        // tracklist is the dedupe guard - re-opening a playlist, or one that
        // overlaps what is already queued, must not double up rows.
        if (tracklist[tracks[i].id]) { continue; }
        storage.tracks.push(tracks[i]);
        tracklist[tracks[i].id] = true;
        appendTrack(tracks[i]);
        if (!firstAdded) { firstAdded = tracks[i]; }
        added++;
      }
      save();

      var dupes = tracks.length - added;
      $('.search-status').text(pl.title + ' - added ' + added + ' track' +
        (added === 1 ? '' : 's') +
        (dupes ? ' (' + dupes + ' already queued)' : '') + skippedNote(split));

      // Something is already playing (or buffering): leave it be, stay put.
      if (playing || !firstAdded) { return; }

      window.location.hash = '#playlist';
      $('#playlist ul.queue a[data-track-id="' + firstAdded.id + '"]').click();
    });
    return false;
  });

  var runSearch = function(query, nextHref) {
    if (searching) { return; }
    searching = true;
    $('.search-status').text(nextHref ? 'Loading more...' : 'Searching...');

    // A search that never calls back used to leave "Searching..." on screen
    // forever with no clue why. Never let that happen silently again.
    var watchdog = setTimeout(function() {
      if (!searching) { return; }
      searching = false;
      $('.search-status').text('Search timed out - no response.');
    }, 30000);

    var searcher = (searchMode === 'playlists') ? SCApi.searchPlaylists
                 : (searchMode === 'users')     ? SCApi.searchUsers
                 : SCApi.search;

    searcher(query, { next_href : nextHref }, function(err, data) {
      clearTimeout(watchdog);
      searching = false;

      if (err) {
        $('.search-status').text('Search failed: ' + err);
        return;
      }

      var results = (data && data.collection) || [];
      lastQuery = query;
      nextPage = (data && data.next_href) || null;

      if (!nextHref) { clearResults(); resultsById = {}; resultUsersById = {}; }
      $('.no-results').hide();

      if (searchMode === 'users') {
        for (var u = 0; u < results.length; u++) { appendResultUser(results[u]); }
        $('.search-status').text(results.length
          ? 'Found ' + results.length + ' user' + (results.length === 1 ? '' : 's') + ' - tap one to see their tracks.'
          : 'No users found for "' + query + '".');
        return;
      }

      if (searchMode === 'playlists') {
        for (var p = 0; p < results.length; p++) {
          playlistsById[results[p].id] = results[p];
          appendPlaylist(results[p]);
        }
        $('.search-status').text(results.length
          ? 'Found ' + results.length + ' playlist' + (results.length === 1 ? '' : 's') + ' - tap one to open it.'
          : 'No playlists found for "' + query + '".');
        return;
      }

      // tracks
      var split = SCApi.partitionPlayable(results);
      for (var i = 0; i < split.playable.length; i++) { appendResultTrack(split.playable[i]); }

      $('.search-status').text(split.playable.length
        ? 'Found ' + split.playable.length + ' track' +
          (split.playable.length === 1 ? '' : 's') + skippedNote(split) + ' - tap to play.'
        : ((split.blocked || split.previews)
            ? 'Nothing playable for "' + query + '"' + skippedNote(split) + '.'
            : 'Nothing found for "' + query + '".'));
    });
  };

  $('.do-search').bind('click', function(e) {
    e.preventDefault();
    var query = $.trim($('.search-query').val());
    if (query === '' && SCApi.mode() !== 'mock') {
      $('.search-query').addClass('error');
      return false;
    }
    runSearch(query, null);
    return false;
  });

  player.el.bind('playing', function(e, data) {
    storage.position = data.value;
    save();
  });

  // Warm the cache for whatever plays next while the current track is playing.
  // A full track takes ~8-9s to pull down on this device (measured), so without
  // this every track change would stall; with it, only the first track of a
  // session ever waits.
  var prefetchNext = function() {
    var next = $('#playlist ul.queue a.active').parent().next('li').find('a');
    if (!next.length) { return; }
    var track = trackById(next.attr('data-track-id'));
    if (track) { SCApi.prefetch(track); }
  };

  // This is a streaming app: at most the playing track and the next one are
  // held on disk. Whatever we were playing before gets dropped as we move on.
  var lastPlayed = null;

  player.el.bind('trackinfo', function(e, data) {
    storage.current = data.id;
    scrollToTrack();
    save();

    if (lastPlayed && String(lastPlayed.id) !== String(data.id)) {
      SCApi.release(lastPlayed);
    }
    lastPlayed = trackById(data.id) || { id: data.id };

    prefetchNext();
  });

  // Leaving the app should not leave a buffer behind either. webOS fires
  // unload when the card is closed; the service also sweeps at startup, so a
  // battery pull is covered too.
  $(window).bind('unload', function() {
    if (window.SCApi && SCApi.clearBuffer) { SCApi.clearBuffer(); }
  });

  // The download happens before there is any sound, so say so - otherwise the
  // app just looks hung for those seconds.
  // Buffering is a playback concern - it belongs with the queue, not under
  // the search box where it looked out of place.
  // Percent, not kilobytes - the only thing the user actually wants to know is
  // how close this is to playing. It reaches 100% exactly as playback starts.
  player.el.bind('fetchprogress', function(e, st) {
    // gst mode streams rather than downloading first, so it reports a label
    // ("Starting...") instead of a percentage.
    if (st && typeof st.label === 'string') {
      $('.playlist-status').text(st.label);
      return;
    }
    var pct = (st && typeof st.percent === 'number') ? st.percent : 0;
    $('.playlist-status').text('Buffering ' + pct + '%');
  });

  player.el.bind('loaded', function() { $('.playlist-status').text(''); });

  // A track that cannot be streamed must not stall the queue - skip to the
  // next one. Bounded so a playlist of dead tracks can't loop forever, and
  // the message goes on the playlist pane where the user is actually looking.
  var skipCount = 0;
  player.el.bind('loaderror', function(e, data) {
    var current = $('#playlist ul.queue a.active');
    var next = current.parent().next('li').find('a');

    $('.playlist-status').text('Playback failed: ' + (data && data.error));
    current.addClass('failed');

    if (next.length && skipCount < 5) {
      skipCount++;
      next.click();
    } else {
      skipCount = 0;
    }
  });

  player.el.bind('trackinfo', function() { skipCount = 0; });

  player.el.bind('loaded', scrollToTrack);

  var scrollToTrack = function() {
    var current = $('#playlist ul.queue a.active');
    var scroller = current.parents('.playlist');

    var coff = current.offset();
    var poff = current.parents('ul').offset();

    if (coff && poff) {
      scroller.animate({
        scrollTop : (coff.top - poff.top) - scroller.height()*.25
      }, 200);
    }
  };

  player.el.bind('volume', function(e, volume) {
    storage.volume = volume;
    player.volume = volume;
    save();
  });

  // The old build refilled the playlist from every saved group each time a
  // track finished. With groups gone, the equivalent is paging deeper into the
  // current search via next_href - and only when we're near the end of the
  // list, so a long playlist doesn't keep fetching.
  player.el.bind('finished', function() {
    var total = $('#playlist ul.queue li').length;
    var idx = $('#playlist ul.queue li').index($('#playlist ul.queue a.active').parent());

    if (nextPage && total - idx <= 3) {
      runSearch(lastQuery, nextPage);
    }
  });

  $(window).bind('keydown', function(e) {
    switch (e.keyCode) {
      case 39: // right arrow (next track)
        $('#playlist .content a.active').parent().next('li').find('a').click()
      break;

      case 37: // left arrow (previous track)
        $('#playlist .content a.active').parent().prev('li').find('a').click()
      break;

      case 32:
        player.el.find('.controls .pause:visible, .controls .play:visible').click()
      break;

      case 221: // right bracket (jump forward)
        player.progress(player.progress() + 500)
      break;

      case 219: // left bracket (jump backward)
        player.progress(player.progress() - 500)
      break;

      case 191: // '/' for showing the help screen
        if (e.shiftKey) {
          window.location.hash = "#help";
        }

      break;

    }
  });

  var urlHash = false;
  setInterval(function() {
    if (urlHash !== window.location.hash) {
      urlHash = window.location.hash;
      navigate();
    }
  }, 50);

  if (window.location.toString().indexOf('developer=true') > -1) {
    $('.developer').fadeIn();
  }

  // No resume-on-launch: the queue starts empty every run (the audio buffer is
  // transient, so a restored queue would point at files that no longer exist),
  // and nothing plays until the user taps something.
  $(window).load(function() {
    if (!$('#playlist ul.queue li').length) {
      window.location.hash = '#search';
    }
  });

});