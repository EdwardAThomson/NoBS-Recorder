const { app, BrowserWindow, ipcMain, dialog, desktopCapturer, Menu, shell, crashReporter } = require("electron");
const fs = require("fs");
const path = require("path");
const { pathToFileURL } = require("url");
const { RtmpPublisher } = require("./rtmp-client");
const { finalise } = require("./mp4-finalise");
const { spawn, spawnSync } = require("child_process");

// Chromium's setuid sandbox commonly fails on Linux desktops; Windows/macOS keep it on.
if (process.platform === "linux") app.commandLine.appendSwitch("no-sandbox");

// Windows marks a fully covered window as occluded and Chromium then stops
// painting it. The preview canvas is what feeds captureStream, so a take made
// while something covers NoBS - a browser gone fullscreen, say - records a
// second or two and then nothing, while the app still reports success.
// webPreferences.backgroundThrottling:false does not cover native occlusion.
app.commandLine.appendSwitch("disable-features", "CalculateNativeWinOcclusion");
app.commandLine.appendSwitch("disable-backgrounding-occluded-windows");
// A minimised window is not occluded, it is backgrounded, and Chromium then
// runs its timers once a second. The paint timer is what feeds the recording,
// so a 32-minute take made with NoBS minimised came out at exactly 1 fps.
app.commandLine.appendSwitch("disable-background-timer-throttling");
app.commandLine.appendSwitch("disable-renderer-backgrounding");

// When the window crashes or hangs, the reason goes in incidents.log next to
// settings.json, and Chromium's crash dumps stay in the Crashpad folder there.
// Nothing is uploaded.
crashReporter.start({ uploadToServer: false });
const INCIDENT_LOG = path.join(app.getPath("userData"), "incidents.log");

function logIncident(message) {
    const line = `${new Date().toISOString()}  v${app.getVersion()}  ${message}\n`;
    console.error("Incident:", message);
    try { fs.appendFileSync(INCIDENT_LOG, line); } catch { /* nowhere better to put it */ }
}

let mainWindow = null;
// Mirrors the renderer's recorder state so the close handler, which cannot wait
// on an async round trip, already knows the answer.
let isRecording = false;
let closeApproved = false;

async function confirmCloseWhileRecording(win) {
    const { response } = await dialog.showMessageBox(win, {
        type: "warning",
        buttons: ["Keep recording", "Save and close", "Discard and close"],
        defaultId: 0,
        cancelId: 0,
        title: "Recording in progress",
        message: "A recording is still running.",
        detail: "Closing now would throw away everything captured so far."
    });

    if (response === 0) return;
    if (response === 1) {
        // The renderer still has to assemble, remux and write the file; it calls
        // back on "ready-to-close" once that has finished or failed.
        win.webContents.send("stop-and-save");
        return;
    }
    closeApproved = true;
    win.close();
}

function createWindow() {
    const win = new BrowserWindow({
        width: 1180,
        height: 800,
        webPreferences: {
            contextIsolation: true,
            nodeIntegration: false,
            sandbox: true,
            preload: path.join(__dirname, "preload.js"),
            backgroundThrottling: false
        }
    });

    mainWindow = win;
    // Belt and braces with the webPreferences flag and the switches above.
    win.webContents.setBackgroundThrottling(false);

    win.on("close", (e) => {
        if (closeApproved || !isRecording) return;
        e.preventDefault();
        confirmCloseWhileRecording(win);
    });

    win.on("closed", () => {
        mainWindow = null;
    });

    // The page has crashed: the window goes blank and Stop can't be pressed.
    // Finish the take from here, say where it went and why, and offer a reload.
    win.webContents.on("render-process-gone", async (_e, details) => {
        if (details.reason === "clean-exit") return;
        logIncident(`window crashed: ${details.reason}, exit code ${details.exitCode}`);
        stopPublisher();
        isRecording = false;
        const saved = await rescueTakes();
        if (win.isDestroyed()) return;
        const { response } = await dialog.showMessageBox(win, {
            type: "error",
            title: "NoBS Recorder crashed",
            message: saved.length ? "The window crashed. Your recording was saved." : "The window crashed.",
            detail: (saved.length ? saved.join("\n") + "\n\n" : "") +
                `Reason: ${details.reason} (exit code ${details.exitCode}).\nLogged in ${INCIDENT_LOG}`,
            buttons: ["Reload", "Close NoBS"],
            defaultId: 0,
            cancelId: 0
        });
        if (win.isDestroyed()) return;
        if (response === 0) win.webContents.reload();
        else { closeApproved = true; win.close(); }
    });

    // The page is stuck: the window freezes or goes white. Offer to cut the take
    // short rather than wait. Crashing the page on purpose hands it to the
    // handler above, which saves the take.
    let hangDialogOpen = false;
    win.on("unresponsive", async () => {
        logIncident("window stopped responding");
        if (hangDialogOpen || !isRecording) return;
        hangDialogOpen = true;
        const { response } = await dialog.showMessageBox(win, {
            type: "warning",
            title: "NoBS Recorder is not responding",
            message: "The window has stopped responding during a recording.",
            detail: "Wait to see if it recovers, or save what has been recorded so far and reload.",
            buttons: ["Wait", "Save and reload"],
            defaultId: 0,
            cancelId: 0
        });
        hangDialogOpen = false;
        if (response === 1 && !win.isDestroyed()) {
            logIncident("chose to save and reload while unresponsive");
            win.webContents.forcefullyCrashRenderer();
        }
    });
    win.on("responsive", () => logIncident("window responding again"));

    win.loadFile(path.join(__dirname, "renderer", "index.html"));
}

// Electron's default menu has an empty Help menu in packaged builds, so the
// menu is built here: the usual File, Edit, View and Window menus, plus Help.
const REPO_URL = "https://github.com/EdwardAThomson/NoBS-Recorder";

function buildMenu() {
    const template = [
        { role: "fileMenu" },
        { role: "editMenu" },
        { role: "viewMenu" },
        { role: "windowMenu" },
        {
            role: "help",
            submenu: [
                { label: "NoBS Recorder on GitHub", click: () => shell.openExternal(REPO_URL) },
                { label: "Report a Problem", click: () => shell.openExternal(`${REPO_URL}/issues`) },
                { label: "Open Crash Log Folder", click: () => shell.openPath(app.getPath("userData")) },
                { type: "separator" },
                {
                    label: "About NoBS Recorder",
                    click: () => dialog.showMessageBox(mainWindow, {
                        type: "info",
                        title: "About NoBS Recorder",
                        message: `NoBS Recorder ${app.getVersion()}`,
                        detail: `Window and screen recording, with an optional webcam overlay.\n\n` +
                            `Electron ${process.versions.electron}\n` +
                            `Chromium ${process.versions.chrome}\n\n${REPO_URL}`,
                        buttons: ["OK"]
                    })
                }
            ]
        }
    ];
    Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

app.whenReady().then(() => {
    buildMenu();
    createWindow();
});

// The GPU process draws the window. When it dies, the page lives on and keeps
// recording, but the window can stay blank, so Stop can't be pressed. Offer
// Stop from here. If the page can't finish the take within a minute, crash it
// on purpose so the window's crash handler finishes it instead.
let gpuDialogOpen = false;
app.on("child-process-gone", async (_e, details) => {
    logIncident(`${details.type} process gone: ${details.reason}, exit code ${details.exitCode}` +
        (details.name ? `, ${details.name}` : ""));
    if (details.type !== "GPU" || gpuDialogOpen || !isRecording) return;
    const win = mainWindow;
    if (!win || win.isDestroyed()) return;
    gpuDialogOpen = true;
    const { response } = await dialog.showMessageBox(win, {
        type: "warning",
        title: "NoBS Recorder display crashed",
        message: "The part of NoBS that draws the window crashed. The recording is still running.",
        detail: "If the window is blank, Stop can't be pressed there. Stop and save from here, " +
            "and the window reloads afterwards.",
        buttons: ["Stop and save", "Keep recording"],
        defaultId: 0,
        cancelId: 1
    });
    gpuDialogOpen = false;
    if (response !== 0 || win.isDestroyed()) return;
    logIncident("chose to stop and save after the GPU process died");
    win.webContents.send("stop-recording");
    const deadline = Date.now() + 60000;
    const check = setInterval(() => {
        if (win.isDestroyed()) { clearInterval(check); return; }
        if (takes.size === 0 && !isRecording) {
            clearInterval(check);
            win.webContents.reload();
        } else if (Date.now() > deadline) {
            clearInterval(check);
            logIncident("the page did not finish the take within a minute; crashing it to save the take");
            win.webContents.forcefullyCrashRenderer();
        }
    }, 500);
});

app.on("window-all-closed", () => {
    if (process.platform !== "darwin") app.quit();
});

ipcMain.handle("list-sources", async (_evt, { type }) => {
    // type: "window" | "screen"
    const types = type === "screen" ? ["screen"] : ["window"];

    const sources = await desktopCapturer.getSources({
        types,
        thumbnailSize: { width: 320, height: 180 },
        fetchWindowIcons: true
    });

    return sources
        .filter(s => s.name !== "NoBS Recorder") // Prevent self-capture loop
        .map((s) => ({
            id: s.id,
            name: s.name,
            thumbnailDataUrl: s.thumbnail.toDataURL(),
            appIconDataUrl: s.appIcon ? s.appIcon.toDataURL() : null
        }));
});

function isDirectory(p) {
    try {
        return !!p && fs.statSync(p).isDirectory();
    } catch (e) {
        return false;
    }
}

// Recordings land in the platform's Videos folder unless the user picks
// somewhere else. app.getPath resolves this per-OS: the XDG videos dir on
// Linux, the Videos known folder on Windows. Some minimal Linux setups have
// no XDG dirs configured at all, hence the fallback.
function defaultOutputFolder() {
    try {
        return app.getPath("videos");
    } catch (e) {
        return app.getPath("home");
    }
}

ipcMain.handle("choose-folder", async (_evt, { defaultPath } = {}) => {
    const options = { properties: ["openDirectory", "createDirectory"] };
    if (isDirectory(defaultPath)) options.defaultPath = defaultPath;
    const { canceled, filePaths } = await dialog.showOpenDialog(options);
    return canceled ? null : filePaths[0];
});

// Settings Persistence
const SETTINGS_FILE = path.join(app.getPath("userData"), "settings.json");

function readSettings() {
    try {
        if (fs.existsSync(SETTINGS_FILE)) {
            return JSON.parse(fs.readFileSync(SETTINGS_FILE, "utf-8"));
        }
    } catch (e) {
        console.error("Error reading settings:", e);
    }
    return {};
}

ipcMain.handle("get-settings", async () => readSettings());

ipcMain.handle("save-settings", async (_evt, patch) => {
    try {
        // Merge, so saving one setting does not wipe the others.
        const merged = { ...readSettings(), ...patch };
        fs.writeFileSync(SETTINGS_FILE, JSON.stringify(merged, null, 2));
        return true;
    } catch (e) {
        console.error("Error saving settings:", e);
        return false;
    }
});

ipcMain.on("recording-state", (_evt, recording) => {
    isRecording = !!recording;
    if (isRecording) scheduleTestCrash();
});

// For testing the crash handling: `npm start -- --test-crash-after=20` crashes
// the window 20 s into each take; --test-gpu-crash-after=20 crashes the GPU
// process instead.
function testSwitch(name) {
    const arg = process.argv.find(a => a.startsWith(`--${name}=`));
    return Number(arg ? arg.split("=")[1] : app.commandLine.getSwitchValue(name)) || 0;
}

function scheduleTestCrash() {
    const page = testSwitch("test-crash-after");
    const gpu = testSwitch("test-gpu-crash-after");
    if (page > 0) setTimeout(() => {
        if (mainWindow && !mainWindow.isDestroyed() && isRecording) {
            logIncident("test: crashing the window");
            mainWindow.webContents.forcefullyCrashRenderer();
        }
    }, page * 1000);
    if (gpu > 0) setTimeout(() => {
        if (!isRecording) return;
        logIncident("test: crashing the GPU process");
        const w = new BrowserWindow({ show: false });
        w.loadURL("chrome://gpucrash").catch(() => { }).finally(() => setTimeout(() => w.destroy(), 2000));
    }, gpu * 1000);
}

ipcMain.on("ready-to-close", () => {
    closeApproved = true;
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.close();
});

ipcMain.handle("choose-image", async () => {
    const { canceled, filePaths } = await dialog.showOpenDialog({
        title: "Choose a background image",
        properties: ["openFile"],
        filters: [{ name: "Images", extensions: ["jpg", "jpeg", "png", "webp", "gif", "bmp"] }]
    });
    if (canceled || !filePaths.length) return null;
    // The renderer needs a URL it can hand to an <img>, not a bare path.
    return { path: filePaths[0], url: pathToFileURL(filePaths[0]).href };
});

ipcMain.handle("get-home-path", () => app.getPath("home"));

/*
 * Live streaming. The socket lives here because the renderer has no net access;
 * the renderer encodes and packages, and sends FLV tag bodies down.
 *
 * One stream at a time, deliberately. Two would mean two encoders competing for
 * the same GPU and no way to tell which one wilted.
 */
let publisher = null;
let backlogTimer = null;

function streamEvent(payload) {
    if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send("stream-event", payload);
    }
}

function stopPublisher() {
    if (backlogTimer) { clearInterval(backlogTimer); backlogTimer = null; }
    if (publisher) {
        const leaving = publisher;
        publisher = null;
        try { leaving.close(); } catch (e) { /* going away regardless */ }
    }
}

ipcMain.handle("stream-connect", async (_evt, { url, streamKey }) => {
    if (publisher) throw new Error("already streaming");
    const client = new RtmpPublisher({ url, streamKey });

    // A socket error after connect would otherwise be unobservable here.
    client.on("error", (err) => streamEvent({ type: "error", message: err.message }));
    client.on("close", () => {
        if (publisher === client) { stopPublisher(); streamEvent({ type: "closed" }); }
    });
    client.on("status", (s) => streamEvent({ type: "status", code: s.code, description: s.description }));

    await client.connect();
    publisher = client;

    // The renderer decides whether to drop frames, so it needs to know how far
    // behind the socket is. Polling beats a message per frame.
    backlogTimer = setInterval(() => {
        if (publisher) streamEvent({ type: "backlog", bytes: publisher.bufferedBytes });
    }, 500);
    return true;
});

ipcMain.on("stream-metadata", (_evt, info) => {
    if (!publisher) return;
    try { publisher.sendMetadata(info || {}); }
    catch (err) { streamEvent({ type: "error", message: "metadata failed: " + err.message }); }
});

ipcMain.on("stream-send", (_evt, kind, timestampMs, buffer) => {
    if (!publisher) return;
    try {
        const body = Buffer.from(buffer);
        if (kind === "video") publisher.sendVideo(timestampMs, body);
        else publisher.sendAudio(timestampMs, body);
    } catch (err) {
        streamEvent({ type: "error", message: "send failed: " + err.message });
        stopPublisher();
    }
});

ipcMain.handle("stream-stop", async () => {
    stopPublisher();
    return true;
});


ipcMain.handle("confirm-silent-recording", async (_evt, { detail }) => {
    const { response } = await dialog.showMessageBox({
        type: "warning",
        buttons: ["Cancel", "Record anyway"],
        defaultId: 0,
        cancelId: 0,
        title: "No audio source",
        message: "This recording will have no sound.",
        detail: detail
    });
    return response === 1;
});

ipcMain.handle("resolve-output-folder", () => {
    const saved = readSettings().outputFolder;

    // A settings file that travelled between machines carries a path that does
    // not exist here. Never try to create it: a Linux "/home/me/Videos" would
    // be created as "C:\home\me\Videos" on Windows. Fall back instead.
    if (isDirectory(saved)) return { folder: saved, isDefault: false, rejected: null };

    const fallback = defaultOutputFolder();
    try {
        fs.mkdirSync(fallback, { recursive: true });
    } catch (e) {
        console.error("Could not create default output folder:", e);
    }
    return { folder: fallback, isDefault: true, rejected: saved || null };
});

ipcMain.handle("choose-save-path", async () => {
    console.log("IPC: choose-save-path called");
    try {
        const { canceled, filePath } = await dialog.showSaveDialog({
            title: "Save recording",
            defaultPath: `nobs-${new Date().toISOString().replace(/[:.]/g, "-")}.webm`,
            filters: [{ name: "WebM Video", extensions: ["webm"] }]
        });
        console.log(`IPC: dialog result - canceled: ${canceled}, filePath: ${filePath}`);
        return canceled ? null : filePath;
    } catch (e) {
        console.error("IPC: choose-save-path error:", e);
        throw e;
    }
});

// Takes written to disk while they record (mp4-finalise.js says why). The
// renderer opens a take, appends each second's chunk as MediaRecorder hands it
// over, and finishes it at stop. The file is "<name>.part" until then, so a take
// cut off by a crash is easy to spot, and still holds everything up to the
// crash: `node mp4-finalise.js FILE --apply` finishes it by hand.
const takes = new Map();
let nextTakeId = 1;

ipcMain.handle("take-open", async (_evt, { folder, filename }) => {
    fs.mkdirSync(folder, { recursive: true });
    const target = path.join(folder, filename);
    const part = target + ".part";
    const fd = fs.openSync(part, "w");
    const id = nextTakeId++;
    // The container is kept so a take can be finished here without the
    // renderer, if the window crashes mid-take.
    const ext = path.extname(filename).toLowerCase();
    takes.set(id, { fd, part, target, bytes: 0, mp4: ext === ".mp4", webm: ext === ".webm" });
    return { id, path: part };
});

ipcMain.handle("take-append", async (_evt, id, arrayBuffer) => {
    const take = takes.get(id);
    if (!take) throw new Error(`no open take ${id}`);
    const buf = Buffer.from(arrayBuffer);
    let done = 0;
    while (done < buf.length) {
        done += fs.writeSync(take.fd, buf, done, buf.length - done, take.bytes + done);
    }
    take.bytes += buf.length;
    return take.bytes;
});

// ffmpeg, if this machine has it: settings.ffmpegPath, or "ffmpeg" on the PATH.
// NoBS does not ship it. With it, a WebM take is finished by a stream copy
// (no re-encode) that writes the duration and seek index MediaRecorder leaves
// out, reading the take from disk as it goes. Without it, WebM takes are held
// in memory and repaired at stop as before, which long takes can outgrow.
let ffmpegInfo = null;

function findFfmpeg() {
    if (ffmpegInfo) return ffmpegInfo;
    const configured = readSettings().ffmpegPath;
    for (const candidate of [configured, "ffmpeg"].filter(Boolean)) {
        try {
            const r = spawnSync(candidate, ["-hide_banner", "-version"], { encoding: "utf-8", timeout: 5000, windowsHide: true });
            if (r.status === 0) {
                ffmpegInfo = { found: true, path: candidate, version: (r.stdout.split("\n")[0] || "").trim() };
                return ffmpegInfo;
            }
        } catch { /* not this one */ }
    }
    ffmpegInfo = { found: false };
    return ffmpegInfo;
}

ipcMain.handle("ffmpeg-status", async () => findFfmpeg());

// Copies the streams of `from` into a finished file at `to`. Resolves with
// ffmpeg's error text on failure, or null on success.
function ffmpegCopy(from, to) {
    return new Promise((resolve) => {
        const ff = findFfmpeg();
        if (!ff.found) { resolve("ffmpeg not found"); return; }
        let err = "";
        const p = spawn(ff.path, ["-hide_banner", "-v", "error", "-y", "-i", from, "-c", "copy", to],
            { windowsHide: true });
        p.stderr.on("data", (d) => { if (err.length < 4000) err += d; });
        p.on("error", (e) => resolve(String(e)));
        p.on("close", (code) => resolve(code === 0 ? null : (err.trim() || `ffmpeg exited with ${code}`)));
    });
}

ipcMain.handle("take-finish", async (_evt, id, { mp4, webm }) => finishTake(id, { mp4, webm }));

async function finishTake(id, { mp4, webm }) {
    const take = takes.get(id);
    if (!take) throw new Error(`no open take ${id}`);
    takes.delete(id);
    fs.closeSync(take.fd);
    let stats = null;
    let fixError = null;
    if (mp4) {
        try { stats = finalise(take.part, { apply: true }); }
        catch (e) { fixError = String(e); }
    }
    if (webm) {
        // The copy goes to the final name; the raw take is removed only once
        // the copy has succeeded, so a failed copy still leaves the recording.
        const failed = await ffmpegCopy(take.part, take.target);
        if (!failed) {
            try { fs.unlinkSync(take.part); } catch { }
            return { path: take.target, bytes: take.bytes, stats: null, remuxed: true, fixError: null };
        }
        try { fs.unlinkSync(take.target); } catch { }
        fixError = `ffmpeg copy failed: ${failed}`;
    }
    // A failed rename keeps the recording under its .part name rather than lose it.
    let saved = take.target;
    try { fs.renameSync(take.part, take.target); }
    catch (e) { saved = take.part; fixError = (fixError ? fixError + "; " : "") + `rename failed: ${e}`; }
    return { path: saved, bytes: take.bytes, stats, fixError };
}

// Finishes every take still open, for when the window has died and cannot.
// Everything up to the crash is already on disk, one second at a time.
async function rescueTakes() {
    const results = [];
    for (const [id, take] of [...takes]) {
        try {
            const r = await finishTake(id, { mp4: take.mp4, webm: take.webm });
            results.push(r.path + (r.fixError ? ` (${r.fixError})` : ""));
            logIncident(`saved take ${r.path}, ${Math.round(r.bytes / 1048576)} MB${r.fixError ? ", " + r.fixError : ""}`);
        } catch (e) {
            results.push(`${take.part} (could not finish: ${e})`);
            logIncident(`could not finish take ${take.part}: ${e}`);
        }
    }
    return results;
}

ipcMain.handle("write-file", async (_evt, { filePath, folder, filename, arrayBuffer }) => {
    // The renderer has no path module, so it may pass folder + filename and let us join.
    const target = filePath || path.join(folder, filename);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    console.log(`IPC: write-file called for ${target}, size: ${arrayBuffer.byteLength}`);
    try {
        const buffer = Buffer.from(arrayBuffer);
        fs.writeFileSync(target, buffer);
        console.log("IPC: write-file success");
        return target;
    } catch (e) {
        console.error("IPC: write-file error:", e);
        throw e;
    }
});
