const chooseWindowBtn = document.getElementById("chooseWindowBtn");
const chooseScreenBtn = document.getElementById("chooseScreenBtn");
const startBtn = document.getElementById("startBtn");
const stopBtn = document.getElementById("stopBtn");

const fpsSelect = document.getElementById("fpsSelect");
const formatSelect = document.getElementById("formatSelect");
const formatHint = document.getElementById("formatHint");
const liveUrlInput = document.getElementById("liveUrlInput");
const liveKeyInput = document.getElementById("liveKeyInput");
const goLiveBtn = document.getElementById("goLiveBtn");
const stopLiveBtn = document.getElementById("stopLiveBtn");
const liveStatus = document.getElementById("liveStatus");
const webcamToggle = document.getElementById("webcamToggle");
const camFullToggle = document.getElementById("camFullToggle");
const bgModeSelect = document.getElementById("bgModeSelect");
const bgImageBtn = document.getElementById("bgImageBtn");
const bgHint = document.getElementById("bgHint");
const cameraSelect = document.getElementById("cameraSelect");
const cornerSelect = document.getElementById("cornerSelect");
const sizeRange = document.getElementById("sizeRange");
const sizeLabel = document.getElementById("sizeLabel");
const micSelect = document.getElementById("micSelect");
const micVolume = document.getElementById("micVolume");
const volLabel = document.getElementById("volLabel");
const sysAudioToggle = document.getElementById("sysAudioToggle");
const sysAudioHint = document.getElementById("sysAudioHint");

const recordingStatus = document.getElementById("recordingStatus");
const recTimer = document.getElementById("recTimer");

const setFolderBtn = document.getElementById("setFolderBtn");
const folderPathLabel = document.getElementById("folderPathLabel");
const resetFolderBtn = document.getElementById("resetFolderBtn");

const selectedLabel = document.getElementById("selectedLabel");
const canvas = document.getElementById("mixCanvas");
const logEl = document.getElementById("log");
const ctx = canvas.getContext("2d");

// modal UI
const modalBackdrop = document.getElementById("modalBackdrop");
const modalTitle = document.getElementById("modalTitle");
const refreshBtn = document.getElementById("refreshBtn");
const closeModalBtn = document.getElementById("closeModalBtn");
const filterInput = document.getElementById("filterInput");
const sourceGrid = document.getElementById("sourceGrid");

let pickerType = "window"; // "window" | "screen"
let allSources = [];
let selectedSource = null; // {id, name}

let displayStream = null;
let sysAudioStream = null;
let camStream = null;
let micStream = null;

let displayVideo = null;
let camVideo = null;

let animationHandle = null;
// Driving the canvas capture by hand. requestAnimationFrame stops in a window
// Chromium has decided not to paint, and automatic canvas capture rides on the
// same compositor, so a take made behind a fullscreen window recorded a handful
// of frames and then nothing. Timers keep running, so while recording we paint
// from a timer as well and push each frame into the capture track ourselves.
let paintTimer = null;
let captureTrack = null;
let captureFps = 30;
let lastPaintAt = 0;
// When the next frame is due, on a fixed schedule at captureFps. Measuring
// "a full frame since the last one" instead lost frames whenever the timer
// ticked coarsely: Windows fires a background timer about every 15.6 ms, so a
// tick at 31 ms was too early for a 33 ms frame and the next came at 47 ms,
// and a minimised take ran at about 23 fps with uneven spacing.
let nextCaptureAt = 0;
let paintCount = 0;
let captureCount = 0;
// Watching the real frame rate while recording. A take made with NoBS
// minimised came out at 1 fps and nothing said so until the editor; now the
// rate is checked every few seconds and a slump is flagged at once, in the
// log, in the window title (which shows on the taskbar) and as a notification.
const RATE_WINDOW_MS = 5000;
let rateCount = 0;
let rateAt = 0;
let lowRateWarned = false;
const baseTitle = document.title;
let recorder = null;
let recordedChunks = [];
// An MP4 take goes to disk a chunk a second as it records (main.js,
// "take-open"), so a long take never sits in memory. diskQueue keeps the
// appends in order; if one fails, the rest of the take is held in memory
// (recordedChunks) and written at stop.
let diskTake = null;
let diskQueue = Promise.resolve();
let diskFailed = false;
let diskBytes = 0;
// WebM can go to disk too when ffmpeg is on this machine to finish it at stop
// (main.js, "ffmpeg-status"). Checked once at startup.
let ffmpegAvailable = false;
let timerInterval = null;
let startTime = 0;
let outputFolder = null;
let usingDefaultFolder = true;

let audioCtx = null;
let gainNode = null;
let micLimiter = null;
let closePending = false;
let micShaper = null;
let micDest = null;
let homeDir = "";

// When the captured window closes, Chromium ends the track and there is nothing
// left to draw. Cutting the recording there throws away whatever is still being
// said over it, so the last good frame is kept and painted in its place until
// the user stops. frozenFrame holds that still; sourceGone says we are showing
// it rather than a live window.
let frozenFrame = null;
let sourceGone = false;
let lastFrameSnapshot = 0;

function formatPath(p) {
    if (!p) return "";
    if (homeDir && p.startsWith(homeDir)) {
        return "~" + p.slice(homeDir.length);
    }
    return p;
}

// System audio is only offered when the platform actually handed us a loopback track.
function updateSysAudioUi() {
    const available = !!sysAudioStream;
    sysAudioToggle.disabled = !available;
    if (!displayStream) {
        sysAudioHint.textContent = "(pick a source)";
    } else {
        sysAudioHint.textContent = available ? "" : "(not supported here)";
    }
}

// A soft-knee ceiling: transparent below -3dBFS, and mathematically unable to
// exceed 1.0 no matter how hard the input is driven. The compressor alone still
// let peaks through above 0dBFS, so this sits after it as the real backstop.
function makeCeilingCurve() {
    const n = 8192;
    const curve = new Float32Array(n);
    const knee = 0.7;
    for (let i = 0; i < n; i++) {
        const x = (i * 2) / (n - 1) - 1;
        const a = Math.abs(x);
        const y = a <= knee ? a : knee + (1 - knee) * Math.tanh((a - knee) / (1 - knee));
        curve[i] = (x < 0 ? -1 : 1) * y;
    }
    return curve;
}

function setMicGain(db) {
    if (!gainNode) return;
    gainNode.gain.value = Math.pow(10, db / 20);
    routeMicChain();
}

// Only engage the limiter when the user is actually boosting. At or below 0dB
// the mic passes straight through, so nothing changes for anyone happy today.
function routeMicChain() {
    if (!gainNode || !micDest) return;
    try { gainNode.disconnect(); } catch (e) { /* not connected yet */ }
    if (Number(micVolume.value) > 0 && micLimiter) gainNode.connect(micLimiter);
    else gainNode.connect(micDest);
}

function downloadBlob(blob, filename) {
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.style.display = "none";
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    setTimeout(() => {
        document.body.removeChild(a);
        window.URL.revokeObjectURL(url);
    }, 100);
    log(`Saved via download: ${filename}`);
}

function applyOutputFolder(folder, isDefault) {
    outputFolder = folder;
    usingDefaultFolder = isDefault;
    folderPathLabel.textContent = formatPath(folder) + (isDefault ? " (default)" : "");
    folderPathLabel.title = folder;
    resetFolderBtn.disabled = isDefault;
}

function log(msg) {
    logEl.textContent = `${new Date().toLocaleTimeString()}  ${msg}\n` + logEl.textContent;
}

function stopStream(stream) {
    if (!stream) return;
    for (const t of stream.getTracks()) t.stop();
}

function makeVideoEl(stream) {
    const v = document.createElement("video");
    v.srcObject = stream;
    v.muted = true;
    v.playsInline = true;
    v.autoplay = true;
    return v;
}

// True when the camera fills the frame and nothing from the screen is captured.
function updateStartEnabled() {
    // Camera-only needs no desktop source; that is the whole point of it.
    const noSource = cameraOnly() ? !camStream : !displayStream;
    startBtn.disabled = noSource;
    const live = window.liveStream && window.liveStream.isLive();
    goLiveBtn.disabled = noSource || live || !liveKeyInput.value.trim();
    stopLiveBtn.disabled = !live;
}

function cameraOnly() {
    return camFullToggle.checked;
}

// Draw a video into a rect, cropping the overflowing axis rather than squashing.
// The camera always goes through here: the background effect gets first
// refusal, and anything it cannot handle falls back to a plain cover-fit so
// the picture never simply disappears.
function drawCamera(video, x, y, w, h) {
    if (window.bgEffect && window.bgEffect.isActive()) {
        if (window.bgEffect.draw(ctx, video, x, y, w, h)) return;
    }
    drawCover(video, x, y, w, h);
}

function drawCover(video, x, y, w, h) {
    const vw = video.videoWidth || 1280;
    const vh = video.videoHeight || 720;
    const dstAspect = w / h;
    const srcAspect = vw / vh;

    let sx = 0, sy = 0, sw = vw, sh = vh;
    if (srcAspect > dstAspect) {
        sw = Math.round(vh * dstAspect);
        sx = Math.round((vw - sw) / 2);
    } else {
        sh = Math.round(vw / dstAspect);
        sy = Math.round((vh - sh) / 2);
    }
    ctx.drawImage(video, sx, sy, sw, sh, x, y, w, h);
}

function setCanvasSizeFromTrack() {
    const source = cameraOnly() ? camStream : displayStream;
    const track = source?.getVideoTracks()?.[0];
    const settings = track?.getSettings?.() || {};
    const fallbackVideo = cameraOnly() ? camVideo : displayVideo;
    const w = settings.width || fallbackVideo?.videoWidth || 1280;
    const h = settings.height || fallbackVideo?.videoHeight || 720;
    canvas.width = w;
    canvas.height = h;
    log(`Canvas: ${w}x${h}`);
}

function getOverlayRect() {
    const pct = Number(sizeRange.value) / 100;
    const pad = Math.round(Math.min(canvas.width, canvas.height) * 0.02);

    const ow = Math.round(canvas.width * pct);
    const oh = Math.round(ow * (9 / 16));

    let x = pad, y = pad;
    const corner = cornerSelect.value;
    if (corner.includes("r")) x = canvas.width - ow - pad;
    if (corner.includes("b")) y = canvas.height - oh - pad;

    return { x, y, w: ow, h: oh, r: Math.round(pad * 0.6) };
}

function roundRect(x, y, w, h, r) {
    ctx.beginPath();
    ctx.moveTo(x + r, y);
    ctx.arcTo(x + w, y, x + w, y + h, r);
    ctx.arcTo(x + w, y + h, x, y + h, r);
    ctx.arcTo(x, y + h, x, y, r);
    ctx.arcTo(x, y, x + w, y, r);
    ctx.closePath();
}

// Keep a recent copy of the screen content to fall back on. Taking it only
// once the track has ended is too late to rely on: the window is already gone
// and the frame that was on the canvas may have been cleared, so a stale-by-
// half-a-second still is the dependable version. It is copied before the
// webcam overlay is drawn, so the live overlay can be composited over it
// later rather than being baked in twice.
function rememberFrame() {
    const now = performance.now();
    if (now - lastFrameSnapshot < 500) return;
    lastFrameSnapshot = now;

    if (!frozenFrame || frozenFrame.width !== canvas.width || frozenFrame.height !== canvas.height) {
        frozenFrame = document.createElement("canvas");
        frozenFrame.width = canvas.width;
        frozenFrame.height = canvas.height;
    }
    frozenFrame.getContext("2d").drawImage(canvas, 0, 0);
}

/*
 * Streaming reads the canvas straight out of the draw loop. The frame is
 * already composited by the time we get here, so there is no second capture of
 * the screen and no extra copy of the picture.
 */
function afterPaint() {
    if (window.liveStream && window.liveStream.isLive()) {
        window.liveStream.pushFrame(canvas, performance.now());
    }

    const now = performance.now();
    lastPaintAt = now;
    paintCount++;

    // captureStream(0) hands over nothing until asked, which is what keeps a
    // recording alive while this window is not being composited.
    // Take the frame on the tick nearest its slot, then move the slot on by
    // one period. A long stall does not leave a backlog to burst through.
    const period = 1000 / captureFps;
    if (captureTrack && now >= nextCaptureAt - period / 2) {
        nextCaptureAt += period;
        if (nextCaptureAt < now) nextCaptureAt = now + period;
        try {
            captureTrack.requestFrame();
            captureCount++;
        } catch { }
    }

    // Cancel first: the timer below can paint too, and two live rAF handles
    // would double the loop as soon as the window comes back.
    if (animationHandle) cancelAnimationFrame(animationHandle);
    animationHandle = requestAnimationFrame(frameTick);
}

// The display's own pace drives the preview: 144 times a second on a fast
// monitor. While recording that redrew the whole 4K canvas about five times for
// every frame recorded, which made NoBS laggy and slow to stop. So while a take
// runs, a refresh only paints when a recorded frame is due; between takes the
// preview runs at the display's pace as before.
function frameTick() {
    if (paintTimer && performance.now() < nextCaptureAt - 500 / captureFps) {
        animationHandle = requestAnimationFrame(frameTick);
        return;
    }
    drawLoop();
}

function drawLoop() {
    ctx.clearRect(0, 0, canvas.width, canvas.height);

    if (cameraOnly()) {
        if (camVideo?.readyState >= 2) drawCamera(camVideo, 0, 0, canvas.width, canvas.height);
        afterPaint();
        return;
    }

    if (displayVideo?.readyState >= 2) {
        ctx.drawImage(displayVideo, 0, 0, canvas.width, canvas.height);
        rememberFrame();
    } else if (sourceGone && frozenFrame) {
        // The window is gone. Hold its last frame so the canvas keeps handing
        // MediaRecorder real frames; the webcam overlay below still draws live
        // on top of the still. Gated on sourceGone so a leftover still cannot
        // flash while a newly picked window is still coming up.
        ctx.drawImage(frozenFrame, 0, 0, canvas.width, canvas.height);
    }

    if (webcamToggle.checked && camVideo?.readyState >= 2) {
        const { x, y, w, h, r } = getOverlayRect();

        // drop shadow
        ctx.save();
        ctx.shadowBlur = 12;
        ctx.shadowOffsetY = 6;
        ctx.shadowColor = "rgba(0,0,0,0.35)";
        roundRect(x, y, w, h, r);
        ctx.fillStyle = "rgba(0,0,0,0.15)";
        ctx.fill();
        ctx.restore();

        // rounded clip
        ctx.save();
        roundRect(x, y, w, h, r);
        ctx.clip();

        drawCamera(camVideo, x, y, w, h);
        ctx.restore();
    }

    afterPaint();
}

async function listCameras() {
    const devices = await navigator.mediaDevices.enumerateDevices();
    const cams = devices.filter(d => d.kind === "videoinput");

    // keep current selection if possible
    const current = cameraSelect.value;
    cameraSelect.innerHTML = "";

    for (const cam of cams) {
        const opt = document.createElement("option");
        opt.value = cam.deviceId;
        opt.textContent = cam.label || `Camera ${cameraSelect.length + 1}`;
        cameraSelect.appendChild(opt);
    }
    if (current && cams.some(c => c.deviceId === current)) cameraSelect.value = current;
}

async function startWebcam() {
    await listCameras();
    const deviceId = cameraSelect.value;

    // Without an explicit size Chromium negotiates its own default, which is
    // 640x480 even on a 1080p camera. "ideal" asks for more and still succeeds
    // on cameras that cannot reach it, falling back to their best.
    const videoConstraints = {
        width: { ideal: 1920 },
        height: { ideal: 1080 }
    };
    if (deviceId) videoConstraints.deviceId = { exact: deviceId };

    camStream = await navigator.mediaDevices.getUserMedia({
        video: videoConstraints,
        audio: false
    });

    camVideo = makeVideoEl(camStream);
    await camVideo.play();
    if (cameraOnly()) setCanvasSizeFromTrack();
    if (!animationHandle) drawLoop();
    updateStartEnabled();
    // Say what the camera actually gave: "ideal" settles silently for less.
    const got = camStream.getVideoTracks()[0]?.getSettings?.() || {};
    const gw = got.width || camVideo.videoWidth, gh = got.height || camVideo.videoHeight;
    log(`Webcam started: ${gw}x${gh}.`);
    if (gw && gh && (gw < 1280 || gh < 720)) {
        log(`WARNING: the webcam is only ${gw}x${gh}. Close other apps using the camera, or pick another camera, before recording.`);
    }
}

async function listMicrophones() {
    const devices = await navigator.mediaDevices.enumerateDevices();
    const mics = devices.filter(d => d.kind === "audioinput");

    // keep current selection if possible
    const current = micSelect.value;
    micSelect.innerHTML = '<option value="">(None)</option>';

    for (const mic of mics) {
        const opt = document.createElement("option");
        opt.value = mic.deviceId;
        opt.textContent = mic.label || `Microphone ${micSelect.length}`;
        micSelect.appendChild(opt);
    }
    if (current) micSelect.value = current;
}

async function acquireDesktopStream(sourceId) {
    const fps = Number(fpsSelect.value);

    // Important: chromeMediaSource + chromeMediaSourceId is the desktopCapturer path
    const video = {
        mandatory: {
            chromeMediaSource: "desktop",
            chromeMediaSourceId: sourceId,
            maxFrameRate: fps
        }
    };

    // Loopback audio exists on Windows but not on Linux, and asking for it where it
    // is unsupported rejects the whole request - so retry without it.
    try {
        displayStream = await navigator.mediaDevices.getUserMedia({
            audio: {
                mandatory: {
                    chromeMediaSource: "desktop"
                }
            },
            video
        });
    } catch (e) {
        log(`Desktop audio unavailable (${e.name}); capturing video only.`);
        displayStream = await navigator.mediaDevices.getUserMedia({ audio: false, video });
    }

    // Extract audio track if present (system audio)
    const audioTracks = displayStream.getAudioTracks();
    if (audioTracks.length > 0) {
        log("System audio track found.");
        // We keep it in a separate stream/variable so we can mix it later
        sysAudioStream = new MediaStream(audioTracks);
        // Only the video track had an ended handler, so a loopback track that
        // died under us went unnoticed and the next take came out silently with
        // no audio at all.
        audioTracks[0].addEventListener("ended", () => {
            log("System audio track ended; re-pick the source to record sound again.");
            sysAudioStream = null;
            updateSysAudioUi();
        });
    } else {
        log("No system audio track.");
        sysAudioStream = null;
    }
    updateSysAudioUi();

    displayVideo = makeVideoEl(displayStream);
    await displayVideo.play();

    // if the source goes away, the track can end
    const track = displayStream.getVideoTracks()[0];
    track.onended = () => {
        // Mid-recording this used to call stopRecording(), which ended the take
        // at the instant the window shut - losing whatever was still being said
        // over it. Hold the last frame and keep going instead; only Stop ends a
        // recording now. The display stream is deliberately left running: on
        // Windows the loopback audio track lives in it, and stopping it here
        // would take system audio down with the dead video track.
        if (recorder && recorder.state !== "inactive") {
            sourceGone = true;
            displayVideo = null;
            selectedLabel.textContent = `Selected: ${selectedSource?.name || "(unknown)"} — closed, holding last frame`;
            log("Source closed mid-recording; holding its last frame. Audio is still recording — press Stop to finish.");
            return;
        }

        log("Source ended (window closed or capture stopped).");
        stopStream(displayStream);
        stopStream(sysAudioStream);
        displayStream = null;
        sysAudioStream = null;
        displayVideo = null;
        frozenFrame = null;
        sourceGone = false;
        updateSysAudioUi();
        updateStartEnabled();
        selectedLabel.textContent = "Selected: (none)";
        selectedSource = null;
    };

    setCanvasSizeFromTrack();
    if (!animationHandle) drawLoop();

    updateStartEnabled();
    log("Desktop stream ready.");
}

function modalOpen(type) {
    pickerType = type;
    modalTitle.textContent = type === "screen" ? "Choose screen" : "Choose window";
    filterInput.value = "";
    modalBackdrop.classList.remove("hidden");
    refreshSources();
    filterInput.focus();
}

function modalClose() {
    modalBackdrop.classList.add("hidden");
}

function renderSources() {
    const q = filterInput.value.trim().toLowerCase();
    const filtered = allSources.filter(s => s.name.toLowerCase().includes(q));

    sourceGrid.innerHTML = "";
    for (const s of filtered) {
        const card = document.createElement("div");
        card.className = "card";
        card.title = s.name;

        const img = document.createElement("img");
        img.className = "thumb";
        img.src = s.thumbnailDataUrl;

        const name = document.createElement("div");
        name.className = "name";
        name.textContent = s.name;

        const meta = document.createElement("div");
        meta.className = "meta";

        if (s.appIconDataUrl) {
            const icon = document.createElement("img");
            icon.className = "icon";
            icon.src = s.appIconDataUrl;
            meta.appendChild(icon);
        }

        const idSpan = document.createElement("span");
        idSpan.textContent = s.id;
        meta.appendChild(idSpan);

        card.appendChild(img);
        card.appendChild(name);
        card.appendChild(meta);

        card.addEventListener("dblclick", async () => {
            try {
                selectedSource = { id: s.id, name: s.name };
                selectedLabel.textContent = `Selected: ${s.name}`;
                modalClose();

                // tear down old display stream if any
                stopStream(displayStream);
                stopStream(sysAudioStream);
                displayStream = null;
                sysAudioStream = null;
                displayVideo = null;

                await acquireDesktopStream(s.id);
            } catch (e) {
                log(`Acquire error: ${String(e)}`);
            }
        });

        sourceGrid.appendChild(card);
    }

    log(`Sources: ${filtered.length}/${allSources.length} shown.`);
}

async function refreshSources() {
    try {
        log(`Listing ${pickerType} sources…`);
        allSources = await window.api.listSources(pickerType);
        renderSources();
    } catch (e) {
        log(`List sources error: ${String(e)}`);
    }
}

// Container choice. MediaRecorder picks the encoder from the MIME type, so this
// is the only lever on whether the GPU does the encoding: VP8 and VP9 are
// encoded on the CPU on most hardware - no NVIDIA card has ever had a VP9
// encoder - while H.264 is the format video encoders actually implement. MP4
// also seeks in players that will not scrub a WebM.
const FORMATS = {
    webm: {
        ext: "webm",
        label: "WebM",
        candidates: ["video/webm;codecs=vp9", "video/webm;codecs=vp8", "video/webm"]
    },
    mp4: {
        ext: "mp4",
        label: "MP4",
        /*
         * Main profile first, then High.
         *
         * Asking for baseline does produce a baseline stream, but WebCodecs
         * reports no H.264 baseline encoder on this machine at all - neither
         * hardware nor software - so MediaRecorder falls back to its own
         * bundled software encoder. That is what held Video Encode at 0% in
         * Task Manager while the GPU sat idle. Main and High both report
         * hardware support, and came out smaller at the same bitrate.
         *
         * The level digits are advisory: Chromium picks the real level from
         * the frame size, so asking for 4.0 does not cap the capture (a 720p
         * recording comes back labelled 3.1). Main is also what stream.js
         * asks the encoder for, so recording and streaming agree. Baseline
         * stays last for anything that supports neither.
         */
        candidates: [
            "video/mp4;codecs=avc1.4d0028",
            "video/mp4;codecs=avc1.640028",
            "video/mp4;codecs=avc1.42E01E",
            "video/mp4;codecs=avc1",
            "video/mp4"
        ]
    }
};

function chosenFormat() {
    const key = FORMATS[formatSelect.value] ? formatSelect.value : "webm";
    const format = FORMATS[key];
    return {
        key,
        ext: format.ext,
        label: format.label,
        mimeType: format.candidates.find(t => MediaRecorder.isTypeSupported(t)) || ""
    };
}

// Whether this Chromium can mux MP4 at all is a runtime question, so the option
// is disabled up front rather than left to fail when Start is pressed.
function updateFormatUi() {
    const option = formatSelect.querySelector('option[value="mp4"]');
    const ok = FORMATS.mp4.candidates.some(t => MediaRecorder.isTypeSupported(t));
    if (option) option.disabled = !ok;
    if (!ok && formatSelect.value === "mp4") formatSelect.value = "webm";
    formatHint.textContent = ok ? "" : "(MP4 unavailable)";
}

/*
 * Builds the microphone and system-audio graph, once.
 *
 * This is the part of the app that exists because other capture tools upset
 * some microphones: nothing here opens a device in exclusive mode or installs a
 * hook, it is plain getUserMedia with the browser's own processing switched off,
 * feeding a gain stage and a limiter. So it is built in exactly one place, and
 * recording and streaming both attach to the same destination rather than each
 * opening the device and fighting over it.
 *
 * Kept alive once created, for the same reason the teardown further down was
 * removed: the destination node feeds a live track that a recorder or a stream
 * may still be holding.
 */
let audioGraph = null;

async function ensureAudioGraph(useSysAudio) {
    // Reuse the graph only while its track is alive. A track from a closed
    // AudioContext never produces a sample, and MediaRecorder's MP4 muxer then
    // waits on the audio and stops writing video after a second or two.
    if (audioGraph && (!audioGraph.track || audioGraph.track.readyState === "live")) {
        return audioGraph.track;
    }
    audioGraph = null;
    let audioTrack = null;

    if (micSelect.value || useSysAudio) {
        if (!audioCtx) audioCtx = new AudioContext();
        const dest = audioCtx.createMediaStreamDestination();

        // 1. Mic path
        if (micSelect.value) {
            try {
                micStream = await navigator.mediaDevices.getUserMedia({
                    audio: { deviceId: { exact: micSelect.value }, echoCancellation: false, noiseSuppression: false },
                    video: false
                });
                log("Microphone started.");

                const micSource = audioCtx.createMediaStreamSource(micStream);
                micDest = dest;
                gainNode = audioCtx.createGain();

                // Quiet Windows inputs need far more than the old +20dB ceiling,
                // but raw gain that high clips hard on peaks.
                micLimiter = audioCtx.createDynamicsCompressor();
                micLimiter.threshold.value = -6;
                micLimiter.knee.value = 0;
                micLimiter.ratio.value = 20;
                micLimiter.attack.value = 0.003;
                micLimiter.release.value = 0.25;

                micShaper = audioCtx.createWaveShaper();
                micShaper.curve = makeCeilingCurve();
                micShaper.oversample = "4x";

                micLimiter.connect(micShaper);
                micShaper.connect(dest);

                micSource.connect(gainNode);
                setMicGain(Number(micVolume.value));

            } catch (e) {
                log(`Mic error: ${String(e)}`);
            }
        }

        // 2. System Audio path
        if (useSysAudio) {
            try {
                const sysSource = audioCtx.createMediaStreamSource(sysAudioStream);
                // Connect directly to dest
                sysSource.connect(dest);
                log("System audio mixed.");
            } catch (e) {
                log(`Sys audio mix error: ${String(e)}`);
            }
        }

        if (dest.stream.getAudioTracks().length > 0) {
            audioTrack = dest.stream.getAudioTracks()[0];
        }
    }

    audioGraph = { track: audioTrack };
    return audioTrack;
}

async function startRecording() {
    if (cameraOnly()) {
        if (!camStream) {
            log("Camera only is on but no camera is running.");
            return;
        }
    } else if (!displayStream) {
        return;
    }

    // We no longer strictly require a microphone, as system audio might be sufficient.
    // However, if neither is present, it will be a silent video.

    const useSysAudio = !!sysAudioStream && sysAudioToggle.checked;

    // Nothing selected means a silent video, which is easy to do by accident
    // and only discovered after the fact.
    if (!micSelect.value && !useSysAudio) {
        const detail = sysAudioStream
            ? 'No microphone is selected, and System audio is switched off.'
            : 'No microphone is selected, and this platform provides no system audio.';
        const proceed = await window.api.confirmSilentRecording(detail);
        if (!proceed) {
            log('Start cancelled: the recording would have had no sound.');
            return;
        }
        log('Recording with no audio source, as confirmed.');
    }

    const fps = Number(fpsSelect.value);

    // ensure draw loop running
    if (!animationHandle) drawLoop();

    let audioTrack = await ensureAudioGraph(useSysAudio);

    // 0 means "only the frames I ask for". Automatic capture is tied to the
    // compositor, which stops for a window Chromium is not painting.
    const canvasStream = canvas.captureStream(0);
    captureFps = fps;
    captureTrack = canvasStream.getVideoTracks()[0] || null;
    nextCaptureAt = 0;
    paintCount = 0;
    captureCount = 0;
    if (paintTimer) clearInterval(paintTimer);
    // Paint only when a frame is due (the same test afterPaint makes), and
    // tick finely enough that a due frame is never more than a tick late.
    paintTimer = setInterval(() => {
        if (performance.now() >= nextCaptureAt - 500 / captureFps) drawLoop();
    }, Math.max(4, Math.round(1000 / fps / 4)));

    // Mix tracks: Canvas Video + Processed Audio (if any)
    const combinedTracks = [
        ...canvasStream.getVideoTracks(),
        ...(audioTrack ? [audioTrack] : [])
    ];
    const combinedStream = new MediaStream(combinedTracks);

    recordedChunks = [];

    const format = chosenFormat();

    // An MP4 take is written to disk as it records. If the folder cannot be
    // opened, the take is held in memory and saved at stop, as before.
    diskTake = null;
    diskQueue = Promise.resolve();
    diskFailed = false;
    diskBytes = 0;
    const toDisk = format.key === "mp4" || (format.key === "webm" && ffmpegAvailable);
    if (format.key === "webm" && !ffmpegAvailable) {
        log("WebM without ffmpeg: this take is held in memory until stop, which a long take " +
            "can outgrow. Use MP4, or install ffmpeg, for long takes.");
    }
    if (toDisk && outputFolder) {
        const filename = `nobs-${new Date().toISOString().replace(/[:.]/g, "-")}.${format.ext}`;
        try {
            diskTake = await window.api.takeOpen({ folder: outputFolder, filename });
            log(`Writing to ${formatPath(diskTake.path)} as it records.`);
        } catch (e) {
            diskTake = null;
            log(`Could not open ${outputFolder} for writing (${e}); holding this take in memory until stop.`);
        }
    }

    // 3 Mbps suited the 720p window this was written against and starves
    // anything larger: at 3840x2088 it is about a hundredth of a bit per pixel,
    // so the file is labelled 4K and looks like a bad stream. Scale with the
    // picture. About 0.1 bits per pixel per frame holds up for screen capture
    // of moving video, which is the hard case; a still desktop costs far less
    // because the encoder spends nothing on frames that do not change.
    const pixelRate = canvas.width * canvas.height * fps;
    const videoBitsPerSecond = Math.min(50_000_000, Math.max(3_000_000, Math.round(pixelRate * 0.1)));

    recorder = new MediaRecorder(combinedStream, {
        mimeType: format.mimeType,
        videoBitsPerSecond
    });

    recorder.ondataavailable = (e) => {
        if (!e.data || e.data.size === 0) return;
        const chunk = e.data;
        if (!diskTake) { recordedChunks.push(chunk); return; }
        const take = diskTake;
        diskQueue = diskQueue.then(async () => {
            if (diskFailed) { recordedChunks.push(chunk); return; }
            try {
                diskBytes = await window.api.takeAppend(take.id, await chunk.arrayBuffer());
            } catch (err) {
                diskFailed = true;
                recordedChunks.push(chunk);
                log(`WARNING: could not write to ${formatPath(take.path)} (${err}). ` +
                    `Holding the rest of the take in memory until stop.`);
            }
        });
    };

    // MediaRecorder stops itself on an encoder or muxer error and says so only
    // through this event; without a handler the take just came out short.
    recorder.onerror = (e) => {
        const err = e && e.error;
        log(`WARNING: recorder error${err ? ` (${err.name}: ${err.message})` : ""}. ` +
            `The take stops here.`);
    };

    recorder.onstop = async () => {
        try {
            const duration = Date.now() - startTime;

            if (diskTake) {
                // Already on disk: write anything held back, then fix the header
                // and add the seek index in place. Nothing big is read back.
                const take = diskTake;
                diskTake = null;
                await diskQueue;
                if (recordedChunks.length) {
                    try {
                        for (const chunk of recordedChunks) {
                            diskBytes = await window.api.takeAppend(take.id, await chunk.arrayBuffer());
                        }
                        recordedChunks = [];
                        log("Wrote the part of the take held in memory.");
                    } catch (err) {
                        log(`WARNING: could not write the end of the take (${err}). ` +
                            `The file holds everything up to the first failed write.`);
                    }
                }
                log("Finalising container...");
                const res = await window.api.takeFinish(take.id, {
                    mp4: format.key === "mp4",
                    webm: format.key === "webm"
                });
                const st = res.stats;
                if (res.fixError) log(`Container fix error: ${res.fixError}`);
                if (res.remuxed) log("Container: finished by ffmpeg (stream copy, no re-encode).");
                if (st && !st.skipped) {
                    const wallSeconds = duration / 1000;
                    const video = st.tracks.find(t => t.handler === "vide");
                    const sound = st.tracks.find(t => t.handler === "soun");
                    log(`Container: ${st.moofs} fragments, ${(st.seconds || 0).toFixed(1)}s` +
                        `${st.patched.length ? ", durations corrected" : ""}` +
                        `${st.addedMfra ? ", seek index added" : ""}.`);
                    if (wallSeconds > 3 && (!video || video.seconds < wallSeconds / 2)) {
                        log(`WARNING: only ${(video ? video.seconds : 0).toFixed(1)}s of video over ` +
                            `${wallSeconds.toFixed(1)}s of recording ` +
                            `(${paintCount} paints, ${captureCount} frames offered).`);
                    }
                    if (audioTrack && wallSeconds > 3 && (!sound || sound.seconds < wallSeconds / 2)) {
                        log(`WARNING: only ${(sound ? sound.seconds : 0).toFixed(1)}s of sound over ` +
                            `${wallSeconds.toFixed(1)}s of recording.`);
                    }
                } else if (st && st.skipped) {
                    log(`Container left as recorded (${st.skipped}); it still plays in most players.`);
                }
                log(`Saved: ${res.path} (${(res.bytes / 1e6).toFixed(0)} MB)`);
                return;
            }

            let blob = new Blob(recordedChunks, { type: recorder.mimeType || format.mimeType || "video/webm" });

            try {
                // Each container leaves MediaRecorder broken in its own way:
                // WebM without a duration or a seek index, MP4 with its media
                // duration written in the wrong units. Both are repaired here.
                if (format.key === "webm" && window.webmRemux) {
                    log("Finalising container...");
                    const fixed = await window.webmRemux.remuxBlob(blob, duration);
                    blob = fixed.blob;
                    if (fixed.stats) {
                        log(`Container: ${fixed.stats.clusters} clusters, ${fixed.stats.cuePoints} cue points, ${(duration / 1000).toFixed(1)}s.`);
                    }
                } else if (format.key === "mp4" && window.mp4Fixup) {
                    log("Finalising container...");
                    const fixed = await window.mp4Fixup.fixBlob(blob);
                    blob = fixed.blob;
                    if (fixed.stats && fixed.stats.patched) {
                        const first = fixed.stats.details[0];
                        log(`Container: media duration corrected to ${first.seconds.toFixed(1)}s.`);
                        // A take far shorter than the time it ran means the canvas
                        // stopped handing frames to the recorder part way through.
                        // Say so now: this used to save quietly and only look wrong
                        // later, in the editor.
                        const wallSeconds = duration / 1000;
                        if (wallSeconds > 3 && first.seconds < wallSeconds / 2) {
                            log(`WARNING: only ${first.seconds.toFixed(1)}s captured over ` +
                                `${wallSeconds.toFixed(1)}s of recording ` +
                                `(${paintCount} paints, ${captureCount} frames offered). ` +
                                `Keep the NoBS window visible while recording.`);
                        }
                    } else {
                        log(`Container: MP4 needed no duration fix.`);
                    }
                }
            } catch (e) {
                log(`Container fix error: ${e}`);
            }

            const filename = `nobs-${new Date().toISOString().replace(/[:.]/g, "-")}.${format.ext}`;
            try {
                // The renderer has no path module, so main joins folder + filename
                // with the right separator for the platform.
                const arrayBuffer = await blob.arrayBuffer();
                const savedPath = await window.api.writeFile({ folder: outputFolder, filename, arrayBuffer });
                log(`Saved: ${savedPath}`);
            } catch (e) {
                // Never lose a recording because the folder went away.
                log(`Could not write to ${outputFolder} (${e}); downloading instead.`);
                downloadBlob(blob, filename);
            }
        } catch (err) {
            log(`Save failed: ${String(err)}`);
        } finally {
            // The blob is muxed and written, so the graph that fed it can go.
            releaseAudioChain();

            // A source that closed mid-recording was kept alive only so the
            // take could finish over its last frame. Now it can be let go.
            if (sourceGone) {
                stopStream(displayStream);
                stopStream(sysAudioStream);
                displayStream = null;
                sysAudioStream = null;
                displayVideo = null;
                frozenFrame = null;
                sourceGone = false;
                selectedSource = null;
                selectedLabel.textContent = "Selected: (none)";
                updateSysAudioUi();
                updateStartEnabled();
                log("Closed source released. Pick a window or screen for the next take.");
            }

            // Only now is the file actually on disk, so only now is it safe to
            // let a pending close go through.
            window.api.setRecordingState(false);
            if (closePending) {
                closePending = false;
                window.api.readyToClose();
            }
        }
    };

    // MediaRecorder's MP4 muxer only finalises the movie header when it hands
    // over the whole recording in one blob. Ask it for periodic chunks instead
    // and the file arrives with mvhd duration 0 and no mfra index, so Media
    // Foundation can show neither a length nor a scrub position. Costs nothing
    // to avoid: the chunks are accumulated and written at stop either way.
    // A take going to disk is fragmented anyway, and mp4-finalise.js adds the
    // index and durations at stop, so it can take chunks like WebM does.
    if (format.key === "mp4" && !diskTake) recorder.start(); else recorder.start(1000);
    window.api.setRecordingState(true);

    startBtn.disabled = true;
    stopBtn.disabled = false;
    chooseWindowBtn.disabled = true;
    chooseScreenBtn.disabled = true;

    log(`Recording started (${format.mimeType || "default"} @ ${fps}fps, ` +
        `${canvas.width}x${canvas.height}, ${(videoBitsPerSecond / 1e6).toFixed(1)} Mbps).`);

    // Start Visual Timer
    recordingStatus.classList.remove("hidden");
    startTime = Date.now();
    recTimer.textContent = "00:00";
    timerInterval = setInterval(() => {
        const diff = Date.now() - startTime;
        const totalSecs = Math.floor(diff / 1000);
        const m = Math.floor(totalSecs / 60).toString().padStart(2, "0");
        const s = (totalSecs % 60).toString().padStart(2, "0");
        recTimer.textContent = `${m}:${s}`;
        watchCaptureRate();
    }, 1000);
}

// Compare the frames actually offered over the last few seconds with the
// target. Below half is a slump worth shouting about; back above 80% clears it.
function watchCaptureRate() {
    const now = performance.now();
    if (!rateAt) { rateAt = now; rateCount = captureCount; return; }
    if (now - rateAt < RATE_WINDOW_MS) return;
    const rate = ((captureCount - rateCount) * 1000) / (now - rateAt);
    rateAt = now;
    rateCount = captureCount;
    if (rate < captureFps / 2 && !lowRateWarned) {
        lowRateWarned = true;
        const shown = rate.toFixed(1);
        log(`WARNING: recording at ${shown} fps, not ${captureFps}. ` +
            `Is the NoBS window minimised? Restore it and leave it behind what you are recording.`);
        document.title = `⚠ ${shown} fps - ${baseTitle}`;
        try {
            new Notification("NoBS is recording at " + shown + " fps", {
                body: "Is the NoBS window minimised? Restore it and leave it behind what you are recording."
            });
        } catch { }
    } else if (lowRateWarned && rate >= captureFps * 0.8) {
        lowRateWarned = false;
        log(`Frame rate back to ${rate.toFixed(1)} fps.`);
        document.title = baseTitle;
    }
}

function stopRecording() {
    if (!recorder || recorder.state === "inactive") return;
    recorder.stop();

    clearInterval(timerInterval);
    recordingStatus.classList.add("hidden");

    stopBtn.disabled = true;
    updateStartEnabled();
    chooseWindowBtn.disabled = false;
    chooseScreenBtn.disabled = false;

    log("Recording stopped.");
    // The take's real frame rate, so a slump is on record even if the live
    // warning was missed.
    const elapsed = (Date.now() - startTime) / 1000;
    if (elapsed > 0) {
        const rate = captureCount / elapsed;
        log(`Frames: ${captureCount} over ${elapsed.toFixed(1)}s = ${rate.toFixed(1)} fps ` +
            `(target ${captureFps}).`);
        if (elapsed > 3 && rate < captureFps / 2) {
            log(`WARNING: this take averaged ${rate.toFixed(1)} fps. ` +
                `Keep the NoBS window open (not minimised) while recording.`);
        }
    }
    document.title = baseTitle;
    lowRateWarned = false;
    rateAt = 0;
    if (paintTimer) { clearInterval(paintTimer); paintTimer = null; }
    captureTrack = null;

    // The mic and the AudioContext used to be torn down right here, a line
    // after recorder.stop(). The destination node they feed is a live track in
    // the stream MediaRecorder is still muxing, and stop() only queues the
    // flush - so the graph was being pulled out from under it. MP4 makes that
    // sharpest, since the whole file arrives in a single blob at stop. Both are
    // released from onstop now, once the blob is in hand.
}

// Release the capture devices. Called from onstop, never before it: see above.
function releaseAudioChain() {
    stopStream(micStream);
    micStream = null;

    // The graph's track dies with the context below, so the next take must
    // build a new one. Leaving this set made every take after the first come
    // out as a second or two of video and no sound.
    audioGraph = null;

    if (audioCtx) {
        audioCtx.close();
        audioCtx = null;
        gainNode = null;
        micLimiter = null;
        micShaper = null;
        micDest = null;
    }
}

// --- UI wiring ---
chooseWindowBtn.addEventListener("click", () => modalOpen("window"));
chooseScreenBtn.addEventListener("click", () => modalOpen("screen"));
closeModalBtn.addEventListener("click", modalClose);
refreshBtn.addEventListener("click", refreshSources);
filterInput.addEventListener("input", renderSources);

startBtn.addEventListener("click", async () => {
    try {
        if (webcamToggle.checked && !camStream) await startWebcam();
        await startRecording();
    } catch (e) {
        log(`Start error: ${String(e)}`);
    }
});

stopBtn.addEventListener("click", () => {
    try {
        stopRecording();
    } catch (e) {
        log(`Stop error: ${String(e)}`);
    }
});

function updateBgUi() {
    const mode = bgModeSelect.value;
    bgImageBtn.disabled = mode !== "image";
    if (mode === "none") {
        bgHint.textContent = "";
    } else if (window.bgEffect && window.bgEffect.lastError) {
        bgHint.textContent = "(unavailable)";
    } else if (mode === "image" && !window.bgEffect.hasBackgroundImage()) {
        bgHint.textContent = "(pick an image)";
    } else {
        bgHint.textContent = "";
    }
}

bgModeSelect.addEventListener("change", async () => {
    const mode = bgModeSelect.value;
    window.bgEffect.mode = mode;
    updateBgUi();

    if (mode === "none") {
        log("Background effect off.");
        return;
    }

    bgHint.textContent = "(starting...)";
    const ok = await window.bgEffect.start();
    if (!ok) {
        log(`Background effect unavailable: ${window.bgEffect.lastError}`);
        bgModeSelect.value = "none";
        window.bgEffect.mode = "none";
        updateBgUi();
        return;
    }
    log(`Background effect: ${mode}.`);
    if (mode === "image" && !window.bgEffect.hasBackgroundImage()) {
        await pickBackgroundImage();
    }
    updateBgUi();
});

async function pickBackgroundImage() {
    try {
        const picked = await window.api.chooseImage();
        if (!picked) return;
        const ok = await window.bgEffect.setBackgroundImage(picked.url);
        log(ok ? `Background image: ${picked.path}` : `Could not load ${picked.path}`);
    } catch (e) {
        log(`Background image error: ${String(e)}`);
    }
    updateBgUi();
}

bgImageBtn.addEventListener("click", pickBackgroundImage);

camFullToggle.addEventListener("change", async () => {
    const on = camFullToggle.checked;

    // Corner and size describe the overlay rectangle, which does not exist when
    // the camera is the whole frame. The webcam itself cannot be turned off here.
    cornerSelect.disabled = on || !webcamToggle.checked;
    sizeRange.disabled = on || !webcamToggle.checked;
    webcamToggle.disabled = on;

    if (on && !camStream) {
        // This mode needs a camera, so start one rather than record a black frame.
        webcamToggle.checked = true;
        cameraSelect.disabled = false;
        try {
            await startWebcam();
        } catch (e) {
            log(`Webcam error: ${String(e)}`);
            camFullToggle.checked = false;
            webcamToggle.disabled = false;
            cornerSelect.disabled = !webcamToggle.checked;
            sizeRange.disabled = !webcamToggle.checked;
            updateStartEnabled();
            return;
        }
    }

    log(on ? "Camera only: the screen is not captured." : "Camera only off: back to screen capture.");

    setCanvasSizeFromTrack();
    if (!animationHandle) drawLoop();
    updateStartEnabled();
});

webcamToggle.addEventListener("change", async () => {
    const enabled = webcamToggle.checked;
    cameraSelect.disabled = !enabled;
    cornerSelect.disabled = !enabled || cameraOnly();
    sizeRange.disabled = !enabled || cameraOnly();

    if (!enabled) {
        stopStream(camStream);
        camStream = null;
        camVideo = null;
        updateStartEnabled();
        log("Webcam disabled.");
        return;
    }

    try {
        await startWebcam();
    } catch (e) {
        log(`Webcam error: ${String(e)}`);
        webcamToggle.checked = false;
    }
});

cameraSelect.addEventListener("change", async () => {
    if (!webcamToggle.checked) return;
    stopStream(camStream);
    camStream = null;
    camVideo = null;
    await startWebcam();
});

micVolume.addEventListener("input", () => {
    const db = Number(micVolume.value);
    const label = db > 0 ? `+${db}dB` : `${db}dB`;
    volLabel.textContent = label;

    setMicGain(db);
});

sizeRange.addEventListener("input", () => {
    sizeLabel.textContent = `${sizeRange.value}%`;
});

setFolderBtn.addEventListener("click", async () => {
    try {
        const folder = await window.api.chooseFolder(outputFolder);
        if (folder) {
            applyOutputFolder(folder, false);
            log(`Output folder set: ${folder}`);
            await window.api.saveSettings({ outputFolder: folder });
        }
    } catch (e) {
        log(`Folder selection error: ${String(e)}`);
    }
});

resetFolderBtn.addEventListener("click", async () => {
    try {
        // Clearing the setting makes main fall back to the platform default.
        await window.api.saveSettings({ outputFolder: null });
        const resolved = await window.api.resolveOutputFolder();
        applyOutputFolder(resolved.folder, resolved.isDefault);
        log(`Output folder reset to default: ${resolved.folder}`);
    } catch (e) {
        log(`Folder reset error: ${String(e)}`);
    }
});

// cleanup
window.addEventListener("beforeunload", () => {
    try {
        if (recorder && recorder.state !== "inactive") recorder.stop();
    } catch { }
    stopStream(displayStream);
    stopStream(sysAudioStream);
    stopStream(camStream);
    if (animationHandle) cancelAnimationFrame(animationHandle);
});

// The lists are built once at startup, so without this a headset plugged in
// mid-session never shows up.
// The window's close button is intercepted in the main process while a
// recording is running; this is the "Save and close" branch coming back.
window.api.onStopAndSave(() => {
    if (!recorder || recorder.state === "inactive") {
        window.api.readyToClose();
        return;
    }
    closePending = true;
    log("Closing: finishing the recording first...");
    stopRecording();
});

// Stop sent from the main process after a display crash, when the window may
// be blank and the Stop button out of reach.
window.api.onStopRecording(() => {
    if (!recorder || recorder.state === "inactive") return;
    log("Stopping: the display crashed.");
    stopRecording();
});

navigator.mediaDevices.addEventListener("devicechange", async () => {
    try {
        await listCameras();
        await listMicrophones();
        updateStartEnabled();
        updateBgUi();
        log("Device list refreshed.");
    } catch (e) {
        log(`Device refresh error: ${String(e)}`);
    }
});

sysAudioToggle.addEventListener("change", async () => {
    await window.api.saveSettings({ systemAudio: sysAudioToggle.checked });
    log(`System audio ${sysAudioToggle.checked ? "enabled" : "disabled"}.`);
});

/*
 * The stream key is a password: it goes from the box to the socket and is never
 * logged, saved, or put in an error message. The URL is saved, since it is not
 * a secret and is tedious to retype.
 */
goLiveBtn.addEventListener("click", async () => {
    const url = liveUrlInput.value.trim();
    const streamKey = liveKeyInput.value.trim();
    if (!url || !streamKey) return;

    goLiveBtn.disabled = true;
    liveStatus.textContent = "(connecting...)";
    try {
        const useSysAudio = sysAudioToggle.checked && !sysAudioToggle.disabled;
        const audioTrack = await ensureAudioGraph(useSysAudio);
        if (!audioTrack) log("Going live without audio: no microphone or system audio selected.");

        // The canvas is sized from the source, so stream whatever it is now.
        await window.liveStream.start({
            url,
            streamKey,
            width: canvas.width,
            height: canvas.height,
            fps: Number(fpsSelect.value),
            videoBitrate: 4_500_000,
            audioBitrate: 128_000,
            audioSampleRate: audioCtx ? audioCtx.sampleRate : 48000,
            channels: 2,
            audioTrack,
            onStatus: onLiveStatus
        });
        await window.api.saveSettings({ liveUrl: url });
        log(`Live: ${canvas.width}x${canvas.height} @ ${fpsSelect.value}fps.`);
    } catch (e) {
        // Never interpolate the key into anything, and the url is safe to show.
        liveStatus.textContent = "(failed)";
        log(`Could not go live: ${String(e && e.message ? e.message : e)}`);
    }
    updateStartEnabled();
});

stopLiveBtn.addEventListener("click", async () => {
    stopLiveBtn.disabled = true;
    await window.liveStream.stop("stopped by you");
    updateStartEnabled();
});

liveKeyInput.addEventListener("input", updateStartEnabled);

function onLiveStatus(update) {
    const s = update.stats || {};
    liveStatus.textContent = window.liveStream.isLive()
        ? `(live - ${s.framesSent || 0} frames, ${s.framesDropped || 0} dropped)`
        : "";
    if (update.message) log(`Stream: ${update.message}`);
    if (update.fatal) log("Stream stopped.");
    updateStartEnabled();
}

// Events from the socket, which lives in the main process.
window.api.onStreamEvent((payload) => {
    if (!payload) return;
    if (payload.type === "backlog") {
        window.liveStream.setSocketBacklog(payload.bytes);
        return;
    }
    if (payload.type === "status") {
        log(`Stream: ${payload.code}${payload.description ? " - " + payload.description : ""}`);
        return;
    }
    if (payload.type === "error") {
        log(`Stream error: ${payload.message}`);
        window.liveStream.stop("connection failed");
        return;
    }
    if (payload.type === "closed") {
        if (window.liveStream.isLive()) window.liveStream.stop("connection closed by the server");
        updateStartEnabled();
    }
});

formatSelect.addEventListener("change", async () => {
    updateFormatUi();
    await window.api.saveSettings({ format: formatSelect.value });
    const picked = chosenFormat();
    log(`Format: ${picked.label} (${picked.mimeType || "no supported codec"}).`);
});

// helpful: request device labels by doing a quick enumerate after permissions
(async () => {
    try {
        // Stopped straight away: left running, this stream held the camera open
        // at Chromium's 640x480 default, and startWebcam's 1080p request then
        // shared that capture instead of reopening the camera at a new size.
        const probe = await navigator.mediaDevices.getUserMedia({ video: true, audio: false });
        probe.getTracks().forEach(t => t.stop());
    } catch {
        // user may deny; it's fine
    }
    try {
        // Load Home Dir
        homeDir = await window.api.getHomePath();

        // Load Settings
        const settings = await window.api.getSettings();
        if (settings && typeof settings.systemAudio === "boolean") {
            sysAudioToggle.checked = settings.systemAudio;
        }
        if (settings && FORMATS[settings.format]) {
            formatSelect.value = settings.format;
        }
        if (settings && settings.liveUrl) {
            liveUrlInput.value = settings.liveUrl;
        }
        updateFormatUi();
        try {
            const ff = await window.api.ffmpegStatus();
            ffmpegAvailable = !!(ff && ff.found);
            log(ffmpegAvailable
                ? `ffmpeg found (${ff.version}): WebM takes go to disk as they record.`
                : "ffmpeg not found: WebM takes are held in memory until stop. MP4 is unaffected.");
        } catch (e) {
            log(`ffmpeg check failed: ${String(e)}`);
        }
        const resolved = await window.api.resolveOutputFolder();
        applyOutputFolder(resolved.folder, resolved.isDefault);
        if (resolved.rejected) {
            log(`Saved folder is not available on this machine: ${resolved.rejected}`);
        }
        log(`Output folder: ${resolved.folder}${resolved.isDefault ? " (default)" : ""}`);

        await listCameras();
        await listMicrophones();
        if (webcamToggle.checked) {
            // enable controls since we removed 'disabled' in HTML but the handler manages state
            cameraSelect.disabled = false;
            cornerSelect.disabled = false;
            sizeRange.disabled = false;
            await startWebcam();
        }
    } catch { }
})();
