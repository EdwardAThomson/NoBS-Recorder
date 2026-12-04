const { app, BrowserWindow, ipcMain, dialog, desktopCapturer } = require("electron");
const fs = require("fs");
const path = require("path");
const { pathToFileURL } = require("url");
const { RtmpPublisher } = require("./rtmp-client");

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

    win.loadFile(path.join(__dirname, "renderer", "index.html"));
}

app.whenReady().then(createWindow);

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
});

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
