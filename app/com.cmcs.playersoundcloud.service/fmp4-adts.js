/*
 * fmp4-adts.js - repackage SoundCloud's fragmented-MP4 AAC HLS as raw ADTS.
 *
 * WHY: since 2026-10 almost every SoundCloud track is offered only as AAC in
 * fragmented MP4 over HLS - an init.mp4 (EXT-X-MAP) plus dataNNN.m4s pieces.
 * This device can't play that through <audio> (the stock media server fails on
 * AAC/MP4), but gst-launch-0.10 ... decodebin decodes ADTS AAC fed through a
 * pipe, as mlbatbat11's radio service shows on this same hardware. ADTS is just
 * the AAC frames with a 7-byte header each, so it can be written to gst's stdin
 * piece by piece with no container to keep track of.
 *
 * This is a repackaging, not a transcode: the AAC frames are copied unchanged.
 * Each .m4s converts on its own given the config read once from init.mp4, so a
 * player can stream piece by piece.
 *
 * ENGINE: the service runs on webOS's Node 0.4. No Buffer.readUInt32BE (0.5.5),
 * no Buffer.concat (0.8), no let/const/arrow functions. Bytes are read by hand.
 *
 * ERRORS: public functions never throw. An uncaught exception in this service
 * kills it silently (only a LunaSysMgr "recv: 104" line in /var/log/messages),
 * so failures come back as { error: '...' }.
 */

var Fmp4Adts = (function () {

	function u8(b, o)  { return b[o]; }
	function u16(b, o) { return (b[o] << 8) | b[o + 1]; }
	// >>> 0 keeps values >= 2^31 positive (a plain << would go negative).
	function u32(b, o) { return ((b[o] << 24) >>> 0) + ((b[o + 1] << 16) | (b[o + 2] << 8) | b[o + 3]); }
	function fourcc(b, o) { return String.fromCharCode(b[o], b[o + 1], b[o + 2], b[o + 3]); }

	// Calls fn(type, start, headerLen, end) for each box in [start, end).
	function eachBox(b, start, end, fn) {
		var p = start;
		while (p + 8 <= end) {
			var size = u32(b, p), type = fourcc(b, p + 4), hdr = 8;
			if (size === 1) {
				// 64-bit largesize. Anything over 2^32 is far beyond a 10 s piece.
				if (u32(b, p + 8) !== 0) { throw new Error('box ' + type + ' too large'); }
				size = u32(b, p + 12); hdr = 16;
			} else if (size === 0) {
				size = end - p;
			}
			if (size < hdr || p + size > end) { throw new Error('truncated box ' + type + ' at ' + p); }
			if (fn(type, p, hdr, p + size) === false) { return; }
			p += size;
		}
	}

	function findBox(b, start, end, type) {
		var hit = null;
		eachBox(b, start, end, function (t, s, h, e) {
			if (t === type) { hit = { start: s, body: s + h, end: e }; return false; }
		});
		return hit;
	}

	function findPath(b, start, end, path) {
		var box = { body: start, end: end };
		for (var i = 0; i < path.length && box; i++) { box = findBox(b, box.body, box.end, path[i]); }
		return box;
	}

	// MPEG-4 descriptor length: 1-4 bytes, 7 bits each, high bit = more follows.
	function descLen(b, p) {
		var len = 0, n = 0, c;
		do { c = b[p + n]; len = (len << 7) | (c & 0x7f); n++; } while ((c & 0x80) && n < 4);
		return { len: len, n: n };
	}

	// Walks esds down to DecoderSpecificInfo (tag 5): the AudioSpecificConfig.
	function audioSpecificConfig(b, p, end) {
		p += 4; // esds is a full box: version + flags
		if (b[p] !== 0x03) { throw new Error('esds: no ES_Descriptor'); }
		p += 1 + descLen(b, p + 1).n;
		var flags = b[p + 2];
		p += 3;
		if (flags & 0x80) { p += 2; }               // streamDependenceFlag
		if (flags & 0x40) { p += 1 + b[p]; }        // URL_Flag
		if (flags & 0x20) { p += 2; }               // OCRstreamFlag
		if (b[p] !== 0x04) { throw new Error('esds: no DecoderConfigDescriptor'); }
		p += 1 + descLen(b, p + 1).n + 13;          // fixed DecoderConfig fields
		if (b[p] !== 0x05) { throw new Error('esds: no DecoderSpecificInfo'); }
		var dl = descLen(b, p + 1);
		p += 1 + dl.n;
		if (p + dl.len > end) { throw new Error('esds: truncated AudioSpecificConfig'); }
		return b.slice(p, p + dl.len);
	}

	// Reads an AudioSpecificConfig into what an ADTS header can carry.
	function parseAsc(asc) {
		var bit = 0;
		function read(n) {
			var v = 0;
			for (var i = 0; i < n; i++, bit++) { v = (v << 1) | ((asc[bit >> 3] >> (7 - (bit & 7))) & 1); }
			return v;
		}
		function objType() { var t = read(5); return t === 31 ? 32 + read(6) : t; }

		var aot = objType();
		var freqIndex = read(4);
		if (freqIndex === 15) { throw new Error('explicit sample rate - ADTS has no field for it'); }
		var channels = read(4);
		// HE-AAC (SBR=5, PS=29) with explicit signalling: the core is plain
		// AAC at the base rate. ADTS carries the core, and decoders find SBR/PS
		// in the frames themselves (implicit signalling).
		if (aot === 5 || aot === 29) {
			var ext = read(4);
			if (ext === 15) { read(24); }
			aot = objType();
		}
		if (aot < 1 || aot > 4) { throw new Error('audio object type ' + aot + ' cannot be expressed in ADTS'); }
		if (channels === 0) { throw new Error('channel config 0 (program config element) not supported'); }
		return { profile: aot - 1, freqIndex: freqIndex, channels: channels, objectType: aot };
	}

	/*
	 * parseInit(initBuf) -> { profile, freqIndex, channels, objectType,
	 *                         defaultSampleSize } | { error }
	 */
	function parseInit(buf) {
		try {
			var stsd = findPath(buf, 0, buf.length, ['moov', 'trak', 'mdia', 'minf', 'stbl', 'stsd']);
			if (!stsd) { return { error: 'init: no moov/trak/.../stsd' }; }
			// stsd: version+flags(4) + entry_count(4), then sample entries.
			var entry = null;
			eachBox(buf, stsd.body + 8, stsd.end, function (t, s, h, e) {
				entry = { type: t, body: s + h, end: e }; return false;
			});
			if (!entry) { return { error: 'init: empty stsd' }; }
			if (entry.type === 'enca') { return { error: 'init: encrypted audio (enca)' }; }
			if (entry.type !== 'mp4a') { return { error: 'init: sample entry is ' + entry.type + ', not mp4a' }; }
			// AudioSampleEntry fixed fields are 28 bytes, then child boxes.
			var esds = findBox(buf, entry.body + 28, entry.end, 'esds');
			if (!esds) { return { error: 'init: mp4a has no esds' }; }
			var cfg = parseAsc(audioSpecificConfig(buf, esds.body, esds.end));

			cfg.defaultSampleSize = 0;
			var trex = findPath(buf, 0, buf.length, ['moov', 'mvex', 'trex']);
			// trex: version+flags, track_ID, desc index, duration, SIZE, flags
			if (trex) { cfg.defaultSampleSize = u32(buf, trex.body + 16); }
			return cfg;
		} catch (e) {
			return { error: 'init: ' + e.message };
		}
	}

	// 7-byte ADTS header, MPEG-4, no CRC. frameLen includes the header.
	function writeHeader(out, o, cfg, frameLen) {
		out[o]     = 0xFF;
		out[o + 1] = 0xF1;
		out[o + 2] = (cfg.profile << 6) | (cfg.freqIndex << 2) | (cfg.channels >> 2);
		out[o + 3] = ((cfg.channels & 3) << 6) | (frameLen >> 11);
		out[o + 4] = (frameLen >> 3) & 0xFF;
		out[o + 5] = ((frameLen & 7) << 5) | 0x1F;
		out[o + 6] = 0xFC;
	}

	// Collects [offset, size] for every sample in one moof.
	function moofSamples(buf, moof, cfg, samples) {
		eachBox(buf, moof.body, moof.end, function (t, s, h, e) {
			if (t !== 'traf') { return; }
			var tfhd = findBox(buf, s + h, e, 'tfhd');
			if (!tfhd) { throw new Error('traf without tfhd'); }
			var tf = u32(buf, tfhd.body) & 0xFFFFFF, q = tfhd.body + 8; // skip flags + track_ID
			var base = moof.start, defSize = cfg.defaultSampleSize;
			if (tf & 0x01) {
				if (u32(buf, q) !== 0) { throw new Error('base_data_offset too large'); }
				base = u32(buf, q + 4); q += 8;
			}
			if (tf & 0x02) { q += 4; }                       // sample_description_index
			if (tf & 0x08) { q += 4; }                       // default_sample_duration
			if (tf & 0x10) { defSize = u32(buf, q); q += 4; }
			// 0x20 default_sample_flags is irrelevant; 0x20000 (base is moof)
			// is already the default above.

			var next = base;
			eachBox(buf, s + h, e, function (tt, ts, th, te) {
				if (tt !== 'trun') { return; }
				var p = ts + th, fl = u32(buf, p) & 0xFFFFFF, count = u32(buf, p + 4);
				p += 8;
				var off = next;
				if (fl & 0x001) { off = base + (u32(buf, p) | 0); p += 4; } // data_offset is signed
				if (fl & 0x004) { p += 4; }                                // first_sample_flags
				for (var i = 0; i < count; i++) {
					if (fl & 0x100) { p += 4; }                            // duration
					var size = defSize;
					if (fl & 0x200) { size = u32(buf, p); p += 4; }
					if (fl & 0x400) { p += 4; }                            // flags
					if (fl & 0x800) { p += 4; }                            // composition offset
					if (!size) { throw new Error('sample ' + i + ' has no size'); }
					samples.push([off, size]);
					off += size;
				}
				next = off;
			});
		});
	}

	/*
	 * remuxSegment(m4sBuf, cfg) -> { data: Buffer, frames: n } | { error }
	 * cfg is parseInit()'s result. Data is ADTS frames, ready to append.
	 */
	function remuxSegment(buf, cfg) {
		try {
			var samples = [];
			eachBox(buf, 0, buf.length, function (t, s, h, e) {
				if (t === 'moof') { moofSamples(buf, { start: s, body: s + h, end: e }, cfg, samples); }
			});
			if (!samples.length) { return { error: 'segment: no samples (no moof/trun)' }; }

			var total = 0, i;
			for (i = 0; i < samples.length; i++) {
				var sz = samples[i][1];
				if (samples[i][0] < 0 || samples[i][0] + sz > buf.length) {
					return { error: 'segment: sample ' + i + ' lies outside the data' };
				}
				if (sz + 7 > 0x1FFF) { return { error: 'segment: frame ' + i + ' too big for ADTS (' + sz + ')' }; }
				total += sz + 7;
			}
			var out = new Buffer(total), o = 0;
			for (i = 0; i < samples.length; i++) {
				writeHeader(out, o, cfg, samples[i][1] + 7);
				buf.copy(out, o + 7, samples[i][0], samples[i][0] + samples[i][1]);
				o += samples[i][1] + 7;
			}
			return { data: out, frames: samples.length };
		} catch (e) {
			return { error: 'segment: ' + e.message };
		}
	}

	return { parseInit: parseInit, remuxSegment: remuxSegment };
}());

if (typeof module !== 'undefined' && module.exports) { module.exports = Fmp4Adts; }
