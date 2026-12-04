# NoBS Recorder in C++: plan

Written 4 Dec 2026, against the Electron app at v0.1.1 (master 7fd664c plus the uncommitted disk-writing work).

## Why

The Electron app records through Chromium: a canvas, `captureStream`, and `MediaRecorder`. On 4 Dec that failed four ways in one evening:

1. A take made with NoBS minimised came out at 1 fps, because Chromium throttles timers in a background window.
2. Every take after the first came out as a second or two with no sound, because a dead audio track was reused.
3. A long 4K take could not be saved, because the whole take sat in memory as one Blob and Chromium could not read it back.
4. The app was laggy and slow to stop.

All four are patched now. But each patch works around how Chromium chooses to run a window, and the next Chromium change can break them again.

A native app captures, encodes and writes on its own threads. Nothing about the window (minimised, covered, behind a fullscreen game) touches the recording, and the file is written as it goes.

## Starting point: perfect parity

The C++ app ships when it does everything the Electron app does (the checklist below), with the same defaults and limits. The known bugs at the end are fixed, not copied. Anything new waits until parity is reached.

## Choices

| Area | Pick | Why | Alternative |
|---|---|---|---|
| Language and build | C++20, MSVC, CMake, vcpkg | Ed's daily setup (Voxelholm) | |
| Screen and window capture | Windows.Graphics.Capture (C++/WinRT) | Captures windows and monitors as GPU textures; works when NoBS is minimised and over fullscreen games; what OBS uses | Desktop Duplication (monitor only) |
| Compositing | Direct3D 11 | Screen, webcam and mask are already GPU textures; the preview uses the same device | |
| Encode and mux | FFmpeg libraries (LGPL, shared DLLs): libavcodec with hardware H.264 (`h264_nvenc`, `h264_amf`, `h264_qsv`, `h264_mf` as fallback), libavformat for MP4, WebM and RTMP | One library for all three outputs. Fragmented MP4 (`frag_keyframe+empty_moov`) is written to disk as it records and survives a crash. Replaces `mp4-finalise.js`, `webm-remux.js` and `rtmp-client.js` | Media Foundation only: no WebM, no RTMP |
| Audio capture | WASAPI: loopback on the default output device (system-wide, as now) and mic capture | Native and low latency; both stamped on the same clock (QPC) as video | |
| Audio processing | Own mixer and DSP: gain, compressor, tanh ceiling with 4x oversampling; libswresample to 48 kHz | Small, and must match the current numbers exactly | |
| Webcam | Media Foundation `IMFSourceReader` | Native, gives D3D textures, device enumeration and hot-plug | |
| Segmentation | ONNX Runtime with DirectML, using the same selfie segmenter converted from `.tflite` to ONNX | Runs on any Windows GPU, off the render thread; MediaPipe C++ needs Bazel and is painful on Windows | TFLite C API with GPU delegate |
| Interface | Dear ImGui on the same D3D11 device, with native Win32 dialogs (folder, file, message boxes) | The preview is a texture already, the footprint is tiny, and Ed knows it from game work | Qt: more native look, much heavier, licence to manage |
| Settings | nlohmann/json, same file and keys | Reads an existing `settings.json`, so nothing is lost on switching | |
| Notifications | Tray icon balloon (`Shell_NotifyIcon`) | Works without an AppUserModelID; replaces the HTML Notification | WinRT toast |
| Packaging | NSIS installer (per-user, directory changeable) and portable zip, x64, unsigned (as now) | Same targets as electron-builder | WiX |

Threads: **capture** (one per source) → **compositor** (paces frames to the fps setting on a waitable timer) → **encoder and muxer** → **disk**. Audio has its own **WASAPI threads** feeding a mixer. The **UI thread** only reads state. Pacing uses QPC and a high-resolution waitable timer, so a minimised or covered window cannot slow anything.

## Parity checklist

From a full read of the current code. Numbers are the current behaviour. Tick each one when it's built **and** tested against the Electron app side by side.

### 1. Sources
- [ ] "Choose window" and "Choose screen" open one picker each (no tabs).
- [ ] Picker list:
  - 320x180 thumbnails, the app icon at 16x16, the name (also the tooltip) and the source id
  - cards at least 220 px wide
  - dialog size min(1100 px, 96% wide) by min(720 px, 92% high)
- [ ] Leave NoBS's own window out of the list; screens are not filtered.
- [ ] Double-click selects; a single click does nothing.
- [ ] "Filter by name…" box: case-insensitive, live, cleared and focused on open. Log "Sources: X/Y shown."
- [ ] Refresh and Close buttons. No Escape key, no click-outside (a later improvement is fine).
- [ ] "Selected: <name>" label, or "(none)". Both choose buttons are locked while recording.
- [ ] Capture at the fps chosen at pick time.
- [ ] Source closes while idle: stop, clear the selection, disable Start, log it.
- [ ] Source closes mid-take:
  - hold the last frame (kept at most every 500 ms, before the webcam is drawn), with the live webcam still drawn on top
  - keep system audio running
  - label "Selected: <name> — closed, holding last frame"
  - only Stop ends the take; afterwards release it and log "Closed source released…"

### 2. Video
- [ ] Canvas at the source's native size, else 1280x720. In camera-only mode, the camera's size. Log "Canvas: WxH".
- [ ] The source is stretched to the canvas (current behaviour); see the known bugs.
- [ ] FPS 15 / 30 / 60, default 30.
- [ ] Formats:
  - **MP4 (H.264):** Main profile first, then High, then Baseline
  - **WebM (VP9):** then VP8
  - disable MP4 with "(MP4 unavailable)" when there is no H.264 encoder
- [ ] Video bitrate = clamp(w × h × fps × 0.1, 3 Mbps, 50 Mbps).
- [ ] Composite order: clear, screen (or the held frame), webcam overlay.
- [ ] Frames on a fixed schedule at the fps setting, with no burst after a stall.
- [ ] Live frame-rate check every 5 s:
  - below half the fps: log a warning, set the title to "⚠ X fps - NoBS Recorder", and send a notification
  - clear it when the rate is back to at least 80%
  - in the native app this should never fire; keep it as a guard
- [ ] At stop, log "Frames: N over Ts = X fps (target F)", and warn if the average is below half.

### 3. Webcam
- [ ] Camera dropdown (unnamed ones become "Camera N"). Keep the choice on refresh; changing it restarts the camera.
- [ ] Ask for 1920x1080. Log "Webcam started: WxH", and warn below 1280x720.
- [ ] "Webcam overlay" tickbox, on by default, starts the camera at launch. Off stops the camera. Start with the overlay on starts the camera first.
- [ ] Corner: TR / TL / BR / BL, default bottom-left. Size slider 10–40%, default 34%, live.
- [ ] Geometry:
  - width = canvas width × size; height = width × 9/16
  - padding = round(2% of the smaller canvas side)
  - corner radius = round(padding × 0.6)
  - cover-fit, centre crop
- [ ] Shadow: blur 12, offset y 6, rgba(0,0,0,0.35); fill rgba(0,0,0,0.15) under a rounded rect.
- [ ] Camera only:
  - the camera fills the frame at its own size; Corner, Size and the overlay tickbox are disabled
  - starts the camera if needed and reverts if that fails
  - Start needs no screen source
  - tooltip text as now

### 4. Background
- [ ] Modes None / Blur / Image. The segmenter starts lazily on the first non-None mode, GPU first with CPU fallback. A failure lasts the session and shows "(unavailable)".
- [ ] Hints: "(starting...)", "(pick an image)", "(unavailable)". Image with no image picked opens the file picker; the "Choose" link is enabled only in Image mode.
- [ ] Image types: jpg, jpeg, png, webp, gif, bmp; cover-fit. Check whether an animated GIF animates today, and match it.
- [ ] Blur radius = max(4, round(14 × draw width / 1280)) px, over the full frame.
- [ ] Segment at 480 px wide, aspect matched, with monotonic timestamps. Hard mask (person = category 0), upscaled bilinearly.
- [ ] Applies to the overlay and to camera only. If the effect can't draw, show the plain camera.

### 5. Audio
- [ ] Mic dropdown with "(None)" first (unnamed ones become "Microphone N"). Opened at Start or Go Live only.
- [ ] No echo cancellation and no noise suppression. Note that automatic gain is Chromium's default today; decide whether to match it.
- [ ] Vol slider −30 to +40 dB, step 1, default 0, label "+NdB", live mid-take.
- [ ] Above 0 dB only:
  - compressor: threshold −6 dB, knee 0, ratio 20, attack 3 ms, release 250 ms
  - then the ceiling: y = x up to 0.7, then 0.7 + 0.3·tanh((|x|−0.7)/0.3), with 4x oversampling
- [ ] System audio: system-wide WASAPI loopback.
  - tickbox default on, saved as `systemAudio`
  - disabled until a source is picked; hints "(pick a source)" / "(not supported here)"
  - if the loopback ends, log it and disable the tickbox
- [ ] Mix: mic chain + system audio (no gain, no limiter on system audio) into one track, shared by recording and streaming.
- [ ] No mic and no system audio → a dialog before recording:
  - title "No audio source", "This recording will have no sound."
  - buttons "Cancel" (default) / "Record anyway"
  - detail text as now
  - Go Live without audio only logs.

### 6. Recording
- [ ] Start checks the source and the silence guard, then logs "Recording started (codec @ fps, WxH, X Mbps)" and locks the pickers.
- [ ] Timer: red dot (#e00, 10 px, 1 s blink to 0.4) and "MM:SS"; minutes don't roll into hours.
- [ ] Stop logs the frame stats and resets the title. Start re-enables only once the file is saved (a fix; see the known bugs).
- [ ] Output folder:
  - default is Videos, else home, created if missing
  - a saved folder missing on this machine is never created: fall back and log it
  - "Output Folder" button (a dialog that can create folders) and a "Reset" link (disabled on the default)
  - label with "~" for home, " (default)", the full path as tooltip, ellipsis at 150 px
- [ ] File name: `nobs-<ISO UTC with : and . as ->.mp4|webm`, named at start.
- [ ] Written to disk as it records, as `<name>.part`, then renamed at stop. A crash leaves a playable file.
- [ ] Log "Saved: path (N MB)". Warn when the video or sound is under half the wall time.
- [ ] Close while recording:
  - title "Recording in progress", "A recording is still running."
  - detail "Closing now would throw away everything captured so far."
  - buttons "Keep recording" (default) / "Save and close" / "Discard and close"
  - Discard deletes the `.part` file (a fix)

### 7. Live streaming
- [ ] "Live URL" field, default `rtmp://a.rtmp.youtube.com/live2`, saved as `liveUrl` after a successful Go Live.
- [ ] "Key" field (password), never saved or logged.
- [ ] Go Live / Stop Live buttons and a status line: "(connecting...)", "(live - N frames, M dropped)", "(failed)".
- [ ] Go Live needs a source (or a camera in camera-only mode) and a key. Streaming can run while recording.
- [ ] RTMP and RTMPS (TLS), default ports 1935 / 443.
- [ ] Video H.264 Main at 4.5 Mbps, keyframe every 2 s, at the canvas size and fps. Audio AAC-LC at 128 kbps, stereo, 48 kHz.
- [ ] Drop frames when the encoder queue is over 6 or the send backlog is over 2 MiB.
- [ ] Metadata as now (encoder "NoBS Recorder").
- [ ] Log server statuses as "Stream: code - description". On an error or a server close, stop and say why.

### 8. Settings
- [ ] Same file, `%APPDATA%\NoBS Recorder\settings.json` (the packaged name), merged on save.
- [ ] Keys: `outputFolder`, `systemAudio`, `format`, `liveUrl`, `ffmpegPath` (no longer needed; ignore it).
- [ ] Not saved today: fps, mic, gain, camera, overlay, camera only, corner, size, background, key. Keep it that way for parity.

### 9. Interface
- [ ] Window 1180x800, titled "NoBS Recorder".
- [ ] Header (title and subtitle), then a top row: Choose window, Choose screen, Output Folder, Reset, folder label, Start, recording indicator, Stop.
- [ ] Controls row in the current order: FPS, Format, Mic, Vol, System audio, Camera only, Webcam overlay, Camera, Background + Choose, Corner, Size. Tooltips on the same controls.
- [ ] Live row; "Selected" row.
- [ ] Preview (2/3 width) and Log (1/3) panes. Log is newest first, "HH:MM:SS  message", and not saved.
- [ ] Device hot-plug refreshes the camera and mic lists.
- [ ] Light theme, system font. Electron's menu shortcuts (reload, devtools) don't carry over; nothing to port.

### 10. Platforms and packaging
- [ ] Windows x64: NSIS installer (not one-click, per-user, directory changeable, shortcut "NoBS Recorder") and portable.
- [ ] Linux (AppImage, deb; X11; no system audio): see decision 2.
- [ ] macOS: not built today; nothing to port.

## Phases

Each phase is usable on its own, and ends with its tests passing. Time is rough, in working sessions with AI.

**Phase 0: skeleton (1 session).** CMake + vcpkg project; an ImGui window with the full layout (controls inactive); log pane; settings read and written. *Done when:* it builds clean, opens, shows the existing `settings.json` values, and saves them back unchanged.

**Phase 1: screen and audio to MP4 on disk (3–4 sessions).** This replaces what failed on 4 Dec. It covers:
- **Sources:** all of section 1, including the held last frame.
- **Video:** section 2 for MP4: hardware H.264, fps, the bitrate rule, fragmented MP4 to `.part`.
- **Audio:** all of section 5, the whole mic chain and loopback.
- **Recording:** all of section 6.
- The settings and folder parts of section 9.

*Tests:*
- **Long takes:** a 30-minute 4K60 take with NoBS minimised, and another with NoBS behind a fullscreen game. Frame count within 0.5% of fps × duration, and no frame held longer than 2 frame times.
- **Sync:** audio and video in sync within one frame at the start and end of a 30-minute take (a flash and beep test).
- **Two takes in a row** both complete.
- **Memory** stays flat over a 30-minute take.
- **Crash:** kill the process mid-take, and the `.part` file plays up to the kill.
- **Mic chain:** the limiter and ceiling outputs match the Electron app on the same input file within 0.5 dB.

**Phase 2: WebM (1 session).** VP9, then VP8 (libvpx), with Opus. *Tests:* the phase 1 checks for WebM. VP9 at 4K60 in software may not keep up; measure it, and fall back to VP8 or say so in the UI.

**Phase 3: webcam (2 sessions).** All of section 3: overlay geometry, shadow, cover-fit, camera only, hot-plug. *Tests:* a side-by-side still against the Electron app at the same settings, matching within a few pixels; a camera unplugged mid-take doesn't stop the recording.

**Phase 4: background (2 sessions).** All of section 4, with ONNX Runtime + DirectML on its own thread, at most once per recorded frame. *Tests:* masks match the Electron app's on a reference clip; recording frame rate is unaffected at 4K60 with blur on.

**Phase 5: live streaming (2 sessions).** All of section 7 through libavformat's RTMP/RTMPS, with a second encoder fed from the same composite. *Tests:* a 30-minute stream to a private YouTube event while recording; drop counts reported; stop and start without restarting the app.

**Phase 6: packaging and parity sign-off (1–2 sessions).** Installer and portable builds. Walk the whole checklist side by side with the Electron app, then retire it.

**Phase 7: Linux, if wanted (3+ sessions).** PipeWire screencast portal for capture, VA-API or software encoding, PipeWire audio. Linux system audio would be new; today's app has none there.

Phase 1 alone is a better recorder than today's for Ed's own use (screen, game sound and mic). The rest brings it level with the Electron app.

## Known bugs: fix, don't copy

- Stopping a recording while live closes the shared audio, so the stream goes silent. → One audio graph, owned by whoever is still using it.
- After Stop Live, the mic stays open until the next recording stops. → Close it when nothing uses it.
- Between takes, live frames are sent only from screen refreshes, so a minimised window freezes the stream. → The compositor runs on its own timer always.
- Start re-enables before the save finishes. → Re-enable after the file is closed.
- "Discard and close" leaves a `.part` file. → Delete it.
- A failed WebM copy saves the raw file. → Not needed: libavformat writes a finished file.
- A window resized mid-take is stretched. → Letterbox to the canvas aspect (or keep it; decision 6).
- Camera only, Format and FPS can change mid-take. → Lock them while recording.
- The overlay is always 16:9 and the shadow isn't scaled to the canvas. → Scale the shadow; keep 16:9.
- Segmentation runs on every paint, on the UI thread. → Own thread, capped.
- The Vol tooltip says the limiter starts above about +20 dB; it starts above 0 dB. → Fix the text.
- No gain or limiter on system audio, and automatic gain is left on. → Decision 4.
- The log grows without limit. → Keep the last 2,000 lines on screen.
- Streaming bitrate is fixed at 4.5 Mbps at any resolution. → Keep it for parity, then scale it (later).
- Stale docs (README says WebM only, ROADMAP numbers). → Rewrite the docs for the native app.

## Decisions for Ed

1. **Interface:** Dear ImGui (recommended: light, fast, familiar) or Qt (a more native look, heavier)?
2. **Linux:** part of parity (phase 7 before retiring Electron), or Windows first and Linux later?
3. **FFmpeg licence:** LGPL shared DLLs (recommended; no GPL parts such as x264) are fine for an unsigned free tool. Confirm you're happy shipping them.
4. **Mic automatic gain:** match Chromium's default (on) for parity, or turn it off, as the rest of the chain assumes?
5. **Keep Electron alive** until phase 6, fixing only show-stoppers there?
6. **A window resized mid-take:** keep stretching it (parity) or letterbox it (a fix)?
7. **Later, not parity:** per-app audio (Windows 10 2004+ can capture one process's sound), HDR capture, an audio meter, 1080p scaling from the roadmap.

## Risks

- **Hardware encoder availability:** NVENC, AMF and QuickSync differ per machine. `h264_mf` is the safety net; test on Ed's machine first.
- **Converting the segmenter:** the `.tflite` to ONNX conversion needs checking for identical masks. If it drifts, use the TFLite C API instead.
- **Windows.Graphics.Capture:** shows a yellow border on Windows 10 (it can be turned off on Windows 11). Protected or overlay content captures as black, as it does now.
- **A/V sync over long takes:** the WASAPI and capture clocks must both be mapped to QPC. This is the test most likely to need work.
- **Scope creep:** parity first. Every improvement waits for phase 6 unless it's in "Known bugs".
