/*
 * Finishes a fragmented MP4 that MediaRecorder wrote to disk a second at a
 * time, without ever loading the file into memory.
 *
 * Recording a whole take into one Blob and fixing it at stop worked for short
 * takes, but a 30-minute 4K take is several gigabytes and Chromium could not
 * read it back (NotReadableError): the take was lost. So the recorder now asks
 * for a chunk every second and the main process appends each to the file as it
 * arrives. What MediaRecorder leaves undone in that mode is done here:
 *
 *  - The durations in moov are wrong or zero: mvhd and tkhd say 0, and mdhd is
 *    written in milliseconds over a 30000 timescale (see renderer/mp4-fixup.js).
 *    Each is set from the sum of the sample durations in the fragments.
 *  - There is no mfra, the index Media Foundation needs to show a length and
 *    seek. One is built from the fragments and appended.
 *
 * Only box headers, moov and each moof (a few KB each) are read; the media data
 * is never touched. Durations are patched in place (fixed-width fields), so no
 * offset in the file moves. Anything unexpected means leave the file as it is:
 * a fragmented MP4 without these fixes still plays in most players.
 *
 * Also runs from the command line to inspect a file:  node mp4-finalise.js FILE
 */
const fs = require("fs");

const CONTAINERS = new Set(["moov", "trak", "mdia", "minf", "stbl", "mvex", "moof", "traf", "edts", "dinf"]);
const NON_SYNC = 0x00010000;

function u32(buf, p) { return buf.readUInt32BE(p); }
function u64(buf, p) { return buf.readUInt32BE(p) * 4294967296 + buf.readUInt32BE(p + 4); }
function w64(buf, p, v) {
    const hi = Math.floor(v / 4294967296);
    buf.writeUInt32BE(hi, p);
    buf.writeUInt32BE(v - hi * 4294967296, p + 4);
}

function readAt(fd, pos, len) {
    const buf = Buffer.alloc(len);
    let got = 0;
    while (got < len) {
        const n = fs.readSync(fd, buf, got, len - got, pos + got);
        if (n === 0) break;
        got += n;
    }
    return got === len ? buf : buf.subarray(0, got);
}

// Top-level boxes of the file, from their headers alone.
function topBoxes(fd, fileSize) {
    const out = [];
    let pos = 0;
    while (pos + 8 <= fileSize) {
        const h = readAt(fd, pos, 16);
        let size = u32(h, 0);
        const type = h.toString("latin1", 4, 8);
        let head = 8;
        if (size === 1) { size = u64(h, 8); head = 16; }
        else if (size === 0) size = fileSize - pos;
        if (size < head || pos + size > fileSize) {
            out.push({ type, start: pos, size: fileSize - pos, truncated: true });
            break;
        }
        out.push({ type, start: pos, size, head });
        pos += size;
    }
    return out;
}

// Boxes inside an in-memory buffer (moov or a moof), each with its parent chain.
function innerBoxes(buf) {
    const out = [];
    (function walk(start, end, path) {
        let pos = start;
        while (pos + 8 <= end) {
            let size = u32(buf, pos);
            const type = buf.toString("latin1", pos + 4, pos + 8);
            let head = 8;
            if (size === 1) { size = u64(buf, pos + 8); head = 16; }
            else if (size === 0) size = end - pos;
            if (size < head || pos + size > end) return;
            const box = { type, start: pos, data: pos + head, end: pos + size, path };
            out.push(box);
            if (CONTAINERS.has(type)) walk(pos + head, pos + size, path.concat([type]));
            pos += size;
        }
    })(0, buf.length, []);
    return out;
}

const inside = (b, outer) => b.start > outer.start && b.end <= outer.end;
const parent = (b) => b.path[b.path.length - 1];

// The tracks and duration fields moov declares, and the trex defaults.
function readMoov(moov) {
    const all = innerBoxes(moov);
    const mvhd = all.find(b => b.type === "mvhd");
    if (!mvhd) return null;
    const mv = moov[mvhd.data];
    const info = {
        mvhd: { version: mv, timescale: u32(moov, mvhd.data + 4 + (mv === 1 ? 16 : 8)) },
        mehd: null,
        tracks: {}
    };
    info.mvhd.durPos = mvhd.data + 4 + (mv === 1 ? 16 : 8) + 4;
    const mehd = all.find(b => b.type === "mehd");
    if (mehd) info.mehd = { version: moov[mehd.data], durPos: mehd.data + 4 };

    for (const trak of all.filter(b => b.type === "trak")) {
        const kids = all.filter(b => inside(b, trak));
        const tkhd = kids.find(b => b.type === "tkhd" && parent(b) === "trak");
        const mdhd = kids.find(b => b.type === "mdhd" && parent(b) === "mdia");
        const hdlr = kids.find(b => b.type === "hdlr" && parent(b) === "mdia");
        if (!tkhd || !mdhd) continue;
        const tv = moov[tkhd.data];
        const id = u32(moov, tkhd.data + 4 + (tv === 1 ? 16 : 8));
        const mdv = moov[mdhd.data];
        const tsPos = mdhd.data + 4 + (mdv === 1 ? 16 : 8);
        info.tracks[id] = {
            id,
            handler: hdlr ? moov.toString("latin1", hdlr.data + 8, hdlr.data + 12) : "",
            tkhd: { version: tv, durPos: tkhd.data + 4 + (tv === 1 ? 16 : 8) + 4 + 4 },
            mdhd: { version: mdv, timescale: u32(moov, tsPos), durPos: tsPos + 4 },
            trex: null,
            total: 0,
            entries: []
        };
    }
    for (const trex of all.filter(b => b.type === "trex")) {
        const id = u32(moov, trex.data + 4);
        if (info.tracks[id]) {
            info.tracks[id].trex = {
                duration: u32(moov, trex.data + 12),
                flags: u32(moov, trex.data + 20)
            };
        }
    }
    return info;
}

function readDur(buf, f) { return f.version === 1 ? u64(buf, f.durPos) : u32(buf, f.durPos); }
// Within a twentieth of a second is right enough: only a wrong field is touched.
function close(a, b, timescale) { return Math.abs(a - b) < timescale / 20; }
function writeDur(buf, f, v) {
    if (f.version === 1) { w64(buf, f.durPos, v); return true; }
    if (v > 4294967295) return false;
    buf.writeUInt32BE(v, f.durPos);
    return true;
}

// Adds one moof's sample durations to its tracks, and notes where a reader can
// start decoding (a fragment whose first sample is a sync sample).
function readMoof(moof, offset, info) {
    const all = innerBoxes(moof);
    for (const traf of all.filter(b => b.type === "traf")) {
        const kids = all.filter(b => inside(b, traf) && parent(b) === "traf");
        const tfhd = kids.find(b => b.type === "tfhd");
        if (!tfhd) continue;
        const track = info.tracks[u32(moof, tfhd.data + 4)];
        if (!track) continue;
        const tf = u32(moof, tfhd.data) & 0xFFFFFF;
        let p = tfhd.data + 8;
        if (tf & 0x01) p += 8;                       // base_data_offset
        if (tf & 0x02) p += 4;                       // sample_description_index
        let defDur = track.trex ? track.trex.duration : 0;
        let defFlags = track.trex ? track.trex.flags : 0;
        if (tf & 0x08) { defDur = u32(moof, p); p += 4; }
        if (tf & 0x10) p += 4;                       // default_sample_size
        if (tf & 0x20) { defFlags = u32(moof, p); }

        const tfdt = kids.find(b => b.type === "tfdt");
        const baseTime = tfdt ? (moof[tfdt.data] === 1 ? u64(moof, tfdt.data + 4) : u32(moof, tfdt.data + 4)) : null;

        let firstFlags = null;
        for (const trun of kids.filter(b => b.type === "trun")) {
            const rf = u32(moof, trun.data) & 0xFFFFFF;
            let q = trun.data + 4;
            const count = u32(moof, q); q += 4;
            if (rf & 0x01) q += 4;                   // data_offset
            let first = null;
            if (rf & 0x04) { first = u32(moof, q); q += 4; }
            const stride = ((rf & 0x100) ? 4 : 0) + ((rf & 0x200) ? 4 : 0) +
                ((rf & 0x400) ? 4 : 0) + ((rf & 0x800) ? 4 : 0);
            if (q + count * stride > trun.end) return false;  // truncated: do not guess
            for (let s = 0; s < count; s++) {
                let r = q + s * stride;
                track.total += (rf & 0x100) ? u32(moof, r) : defDur;
                if (rf & 0x100) r += 4;
                if (rf & 0x200) r += 4;
                if (firstFlags === null) {
                    firstFlags = first !== null && s === 0 ? first : ((rf & 0x400) ? u32(moof, r) : defFlags);
                }
            }
        }
        if (baseTime !== null && firstFlags !== null && !(firstFlags & NON_SYNC)) {
            track.entries.push({ time: baseTime, offset });
        }
    }
    return true;
}

// mfra: one tfra per track (full box version 1: 64-bit time and offset, and
// one-byte traf/trun/sample numbers), then mfro giving mfra's size.
function buildMfra(info) {
    const tfras = [];
    // Index the video, as Chromium's own mfra does: seeking lands on a video
    // sync point and the audio follows. Any track if there is no video.
    const all = Object.values(info.tracks);
    const video = all.filter(t => t.handler === "vide");
    for (const t of (video.length ? video : all)) {
        if (!t.entries.length) continue;
        const size = 8 + 4 + 4 + 4 + 4 + t.entries.length * 19;
        const b = Buffer.alloc(size);
        b.writeUInt32BE(size, 0); b.write("tfra", 4, "latin1");
        b.writeUInt32BE(0x01000000, 8);              // version 1, flags 0
        b.writeUInt32BE(t.id, 12);
        b.writeUInt32BE(0, 16);                      // 1-byte traf/trun/sample numbers
        b.writeUInt32BE(t.entries.length, 20);
        let p = 24;
        for (const e of t.entries) {
            w64(b, p, e.time); w64(b, p + 8, e.offset);
            b[p + 16] = 1; b[p + 17] = 1; b[p + 18] = 1;
            p += 19;
        }
        tfras.push(b);
    }
    if (!tfras.length) return null;
    const body = Buffer.concat(tfras);
    const total = 8 + body.length + 16;
    const head = Buffer.alloc(8);
    head.writeUInt32BE(total, 0); head.write("mfra", 4, "latin1");
    const mfro = Buffer.alloc(16);
    mfro.writeUInt32BE(16, 0); mfro.write("mfro", 4, "latin1");
    mfro.writeUInt32BE(0, 8);
    mfro.writeUInt32BE(total, 12);
    return Buffer.concat([head, body, mfro]);
}

// Reads the file and works out what to change. With apply, makes the change.
function finalise(file, { apply = true } = {}) {
    const fd = fs.openSync(file, apply ? "r+" : "r");
    try {
        const fileSize = fs.fstatSync(fd).size;
        const top = topBoxes(fd, fileSize);
        const stats = { size: fileSize, boxes: top.length, moofs: 0, truncated: false, hadMfra: false, tracks: [], patched: [], addedMfra: false };
        if (!top.length || top[0].type !== "ftyp") { stats.skipped = "not an MP4"; return stats; }
        const moovBox = top.find(b => b.type === "moov");
        if (!moovBox) { stats.skipped = "no moov"; return stats; }
        stats.hadMfra = top.some(b => b.type === "mfra");
        const last = top[top.length - 1];
        if (last.truncated) {
            // A take cut off mid-box (a crash, a full disk): drop the partial box
            // so the file ends on a whole one.
            stats.truncated = true;
            if (apply) fs.ftruncateSync(fd, last.start);
            top.pop();
        }

        const moov = readAt(fd, moovBox.start, moovBox.size);
        const info = readMoov(moov);
        if (!info) { stats.skipped = "no mvhd"; return stats; }

        for (const box of top) {
            if (box.type !== "moof") continue;
            stats.moofs++;
            if (!readMoof(readAt(fd, box.start, box.size), box.start, info)) {
                stats.skipped = "unreadable fragment";
                return stats;
            }
        }

        let movie = 0;
        for (const t of Object.values(info.tracks)) {
            const was = readDur(moov, t.mdhd);
            const seconds = t.mdhd.timescale ? t.total / t.mdhd.timescale : 0;
            stats.tracks.push({ id: t.id, handler: t.handler, timescale: t.mdhd.timescale, mdhdWas: was, total: t.total, seconds, syncPoints: t.entries.length });
            if (!t.total || !t.mdhd.timescale) continue;
            const inMovie = Math.round(t.total * info.mvhd.timescale / t.mdhd.timescale);
            movie = Math.max(movie, inMovie);
            const mts = info.mvhd.timescale;
            if (!close(was, t.total, t.mdhd.timescale) && writeDur(moov, t.mdhd, t.total)) stats.patched.push(`mdhd ${t.id}`);
            if (!close(readDur(moov, t.tkhd), inMovie, mts) && writeDur(moov, t.tkhd, inMovie)) stats.patched.push(`tkhd ${t.id}`);
        }
        const mts = info.mvhd.timescale;
        if (movie && !close(readDur(moov, info.mvhd), movie, mts) && writeDur(moov, info.mvhd, movie)) stats.patched.push("mvhd");
        if (movie && info.mehd && !close(readDur(moov, info.mehd), movie, mts) && writeDur(moov, info.mehd, movie)) stats.patched.push("mehd");
        stats.seconds = info.mvhd.timescale ? movie / info.mvhd.timescale : 0;

        if (apply && stats.patched.length) fs.writeSync(fd, moov, 0, moov.length, moovBox.start);
        if (!stats.hadMfra) {
            const mfra = buildMfra(info);
            if (mfra) {
                if (apply) fs.writeSync(fd, mfra, 0, mfra.length, fs.fstatSync(fd).size);
                stats.addedMfra = true;
            }
        }
        return stats;
    } finally {
        fs.closeSync(fd);
    }
}

module.exports = { finalise, _test: { topBoxes, innerBoxes, readMoov, readMoof, buildMfra, readAt } };

if (require.main === module) {
    const file = process.argv[2];
    const apply = process.argv.includes("--apply");
    console.log(JSON.stringify(finalise(file, { apply }), null, 1));
}
