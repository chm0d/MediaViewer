// A drive that stops responding ties up one file worker per read. The default of 4
// would let one bad drive freeze the whole site. Must be set before any file access.
process.env.UV_THREADPOOL_SIZE ||= "32";

const http = require("http");
const fs = require("fs");
const fsp = require("fs/promises");
const os = require("os");
const path = require("path");
const crypto = require("crypto");
const zlib = require("zlib");
const { spawn } = require("child_process");
const { pipeline } = require("stream");
const net = require("net");
const { URL } = require("url");
const transcode = require("./transcode");
const createCleanup = require("./cleanup");
const storage = require("./storage");

const PORT = Number(process.env.PORT || 3000);
const HOST = process.env.HOST || "0.0.0.0";
const FS_ROOT = path.parse(process.cwd()).root;
const DEFAULT_BROWSE_PATH = process.env.MEDIA_ROOT
  ? path.resolve(process.env.MEDIA_ROOT)
  : "/Volumes/1TB/tmp";
const THUMB_CACHE_DIR = path.join(os.homedir(), ".cache", "velocity-thumbs");
const SCAN_CACHE_DIR = path.join(os.homedir(), ".cache", "velocity-scans");
const FFMPEG_BIN = process.env.FFMPEG_BIN || "ffmpeg";
const MAX_FFMPEG_CONCURRENCY = Number(process.env.FFMPEG_CONCURRENCY || 4);
let ffmpegInflight = 0;
let activeStreams = 0;
const thumbJobs = new Map();
const staticCache = new Map();
const THUMB_TIMEOUT_MS = 20_000;
const SCAN_CONCURRENCY = 8;
const MIN_GZIP_BYTES = 1400;
const MAX_BODY_BYTES = 32 * 1024 * 1024;
const STREAM_CHUNK_BYTES = 256 * 1024;
const ffmpegQueue = [];

fsp.mkdir(THUMB_CACHE_DIR, { recursive: true }).catch((err) => {
  console.warn(`[THUMB] Could not create cache dir ${THUMB_CACHE_DIR}: ${err.message}`);
});

const SUPPORTED_EXTENSIONS = new Set([
  "mp4",
  "mov",
  "mkv",
  "avi",
  "webm",
  "m4v",
  "flv",
  "wmv",
  "mpg",
  "mpeg",
  "3gp",
  "ts",
  "m2ts",
  "mts",
  "vob",
  "rmvb",
  "rm",
  "divx",
  "asf",
  "ogv",
  "f4v",
  "mp7"
]);

const MIME_TYPES = {
  html: "text/html; charset=utf-8",
  css: "text/css; charset=utf-8",
  js: "application/javascript; charset=utf-8",
  json: "application/json; charset=utf-8",
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  svg: "image/svg+xml",
  woff2: "font/woff2",
  mp4: "video/mp4",
  mov: "video/quicktime",
  mkv: "video/x-matroska",
  avi: "video/x-msvideo",
  webm: "video/webm",
  m4v: "video/x-m4v",
  flv: "video/x-flv",
  wmv: "video/x-ms-wmv",
  mpg: "video/mpeg",
  mpeg: "video/mpeg",
  "3gp": "video/3gpp",
  ts: "video/mp2t"
};

const publicFiles = new Set([
  "/", "/index.html", "/styles.css", "/app.js", "/vendor/hls.light.min.js", "/vendor/archivo.woff2"
]);

function acceptsGzip(req) {
  return /\bgzip\b/.test(req.headers["accept-encoding"] || "");
}

function sendJson(res, statusCode, payload) {
  const body = Buffer.from(JSON.stringify(payload));
  const headers = {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "Vary": "Accept-Encoding"
  };
  const send = (data) => {
    res.writeHead(statusCode, { ...headers, "Content-Length": data.length });
    res.end(data);
  };

  if (body.length < MIN_GZIP_BYTES || !acceptsGzip(res.req)) {
    send(body);
    return;
  }
  zlib.gzip(body, (err, zipped) => {
    if (err) { send(body); return; }
    headers["Content-Encoding"] = "gzip";
    send(zipped);
  });
}

// App files are small: keep them (and a gzipped copy) in memory until they change on disk.
async function loadStatic(filePath) {
  const stat = await fsp.stat(filePath);
  const cached = staticCache.get(filePath);
  if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) return cached;

  const raw = await fsp.readFile(filePath);
  const entry = {
    mtimeMs: stat.mtimeMs,
    size: stat.size,
    raw,
    zipped: zlib.gzipSync(raw),
    etag: `W/"${crypto.createHash("sha1").update(raw).digest("hex")}"`
  };
  staticCache.set(filePath, entry);
  return entry;
}

async function sendFile(req, res, filePath) {
  let entry;
  try {
    entry = await loadStatic(filePath);
  } catch {
    sendJson(res, 500, { error: "Unable to read file" });
    return;
  }

  const ext = path.extname(filePath).slice(1).toLowerCase();
  const headers = {
    "Content-Type": MIME_TYPES[ext] || "application/octet-stream",
    "Cache-Control": "no-cache", // store, but revalidate so edits show up at once
    "ETag": entry.etag,
    "Vary": "Accept-Encoding"
  };
  if (req.headers["if-none-match"] === entry.etag) {
    res.writeHead(304, headers);
    res.end();
    return;
  }

  const useGzip = acceptsGzip(req);
  const body = useGzip ? entry.zipped : entry.raw;
  if (useGzip) headers["Content-Encoding"] = "gzip";
  headers["Content-Length"] = body.length;
  res.writeHead(200, headers);
  res.end(body);
}

// Some downloads end in a stray quote mark, as in "film.mp4'".
const videoType = (fileName) => path.extname(fileName).slice(1).toLowerCase().replace(/['"’”\s]+$/, "");

function isSupportedVideo(fileName) {
  return SUPPORTED_EXTENSIONS.has(videoType(fileName));
}

function toMediaType(filePath) {
  return MIME_TYPES[videoType(filePath)] || "video/*";
}

function safeResolveMediaPath(inputPath) {
  // Already decoded by URLSearchParams; decoding again would break names containing "%".
  let decoded = inputPath || "";
  if (!decoded) {
    throw new Error("Path is required");
  }

  if (decoded === "~") {
    decoded = os.homedir();
  } else if (decoded.startsWith("~/") || decoded.startsWith("~\\")) {
    decoded = path.join(os.homedir(), decoded.slice(2));
  }

  if (decoded === "." || decoded === "") {
    return DEFAULT_BROWSE_PATH;
  }

  return path.isAbsolute(decoded)
    ? path.resolve(decoded)
    : path.resolve(DEFAULT_BROWSE_PATH, decoded);
}

function isPermissionError(error) {
  return error && (error.code === "EPERM" || error.code === "EACCES");
}

function permissionError(pathValue) {
  const err = new Error(
    `Permission denied reading '${pathValue}'. Grant the terminal/node process access to this volume/folder and try again.`
  );
  err.code = "EPERM_TCC";
  err.path = pathValue;
  return err;
}

// Runs a job and every job it adds, a few at a time. Waiting for one file after another is slow on
// external drives; many more at once would hold up a video playing from the same drive.
function runAll(first) {
  return new Promise((resolve, reject) => {
    const waiting = [first];
    let running = 0;
    const add = (job) => { waiting.push(job); };
    const next = () => {
      while (running < SCAN_CONCURRENCY && waiting.length) {
        running += 1;
        waiting.pop()(add).then(() => { running -= 1; next(); }, reject);
      }
      if (!running && !waiting.length) resolve();
    };
    next();
  });
}

async function scanDirectory(rootInput) {
  const rootPath = safeResolveMediaPath(rootInput);
  let stats;
  try {
    stats = await fsp.stat(rootPath);
  } catch (error) {
    if (isPermissionError(error)) {
      throw permissionError(rootPath);
    }
    throw error;
  }
  if (!stats.isDirectory()) {
    throw new Error("Scan root must be a directory");
  }

  const results = [];
  const skipped = new Set();

  const readFolder = async (current, add) => {
    let entries;
    try {
      entries = await fsp.readdir(current, { withFileTypes: true });
    } catch (error) {
      if (current === rootPath) throw isPermissionError(error) ? permissionError(rootPath) : error;
      skipped.add(current); // one unreadable folder should not end the scan
      return;
    }
    for (const entry of entries) {
      // Trash, and the "._" companions macOS writes on other systems' drives. Folders named .cache can hold videos.
      const hidden = entry.name.startsWith(".") && !(entry.name === ".cache" && entry.isDirectory());
      if (hidden || entry.name === "$RECYCLE.BIN") continue;
      const abs = path.join(current, entry.name);
      if (entry.isDirectory()) add(() => readFolder(abs, add));
      else if (entry.isFile() && isSupportedVideo(entry.name)) add(() => readVideo(abs, entry.name));
    }
  };

  const readVideo = async (abs, name) => {
    let stat;
    try {
      stat = await fsp.stat(abs);
    } catch (error) {
      if (error.code !== "ENOENT") skipped.add(path.dirname(abs)); // still there, so the list is not complete
      return;
    }
    const folder = path.dirname(path.relative(rootPath, abs));
    results.push({
      // Shared folders in a container get new inode numbers all the time, which would lose the watch positions.
      id: `${(!process.env.IN_CONTAINER && stat.ino) || "inode"}:${stat.mtimeMs}:${abs}`,
      name,
      path: abs,
      folder: folder === "." ? "" : folder,
      ext: videoType(name),
      size: stat.size,
      modified: stat.mtimeMs
    });
  };

  await runAll((add) => readFolder(rootPath, add));
  await fsp.access(rootPath); // unplugged halfway: an error, not a drive with fewer videos
  results.sort((a, b) => (a.path < b.path ? -1 : 1)); // jobs finish in any order; keep the list the same every time
  return { rootPath, results, skipped: [...skipped] };
}

const scanName = (root) => `${crypto.createHash("sha1").update(root).digest("hex")}.json`;
const forgottenDrives = new Map(); // when a drive was removed, so a scan still running then is not kept
let scanClock = 0;

// Reading a sleeping or slow drive can take half a minute, so the last result is kept to show meanwhile.
async function saveScan(scan, startedAt) {
  if (startedAt < (forgottenDrives.get(scan.rootPath) || 0)) return;
  const file = path.join(SCAN_CACHE_DIR, scanName(scan.rootPath));
  const tmp = `${file}.${process.pid}.${startedAt}.tmp`;
  try {
    await fsp.mkdir(SCAN_CACHE_DIR, { recursive: true });
    await fsp.writeFile(tmp, JSON.stringify({ videos: scan.results, skipped: scan.skipped }));
    await fsp.rename(tmp, file);
    if (startedAt < (forgottenDrives.get(scan.rootPath) || 0)) await fsp.rm(file, { force: true }); // removed just now
  } catch { await fsp.rm(tmp, { force: true }).catch(() => {}); }
}

async function handleSavedScan(res, root) {
  let saved = { videos: null, skipped: [] };
  // Does not wake a sleeping drive, but shows whether it is there at all.
  const missing = await fsp.access(safeResolveMediaPath(root)).then(() => false, (error) => error.code === "ENOENT");
  if (missing) { sendJson(res, 200, { ...saved, missing }); return; }
  try { saved = JSON.parse(await fsp.readFile(path.join(SCAN_CACHE_DIR, scanName(safeResolveMediaPath(root))), "utf8")); } catch { /* never read */ }
  if (saved.videos) await transcode.addKnownInfo(saved.videos);
  sendJson(res, 200, saved);
}

async function handleScan(res, searchParams) {
  const root = searchParams.get("root") || ".";
  if (searchParams.has("saved")) { await handleSavedScan(res, root); return; }
  scanClock += 1;
  const startedAt = scanClock;
  try {
    const scan = await scanDirectory(root);
    await saveScan(scan, startedAt);
    await transcode.addKnownInfo(scan.results);
    sendJson(res, 200, {
      root: scan.rootPath,
      total: scan.results.length,
      videos: scan.results,
      skipped: scan.skipped
    });
  } catch (error) {
    sendJson(res, 400, { error: error.message, code: error.code || null, path: error.path || null });
  }
}

async function handleBrowse(res, searchParams) {
  const root = searchParams.get("root") || ".";
  try {
    const currentPath = safeResolveMediaPath(root);
    let stat;
    try {
      stat = await fsp.stat(currentPath);
    } catch (error) {
      if (isPermissionError(error)) {
        throw permissionError(currentPath);
      }
      throw error;
    }
    if (!stat.isDirectory()) {
      throw new Error("Browse root must be a directory");
    }

    let entries;
    try {
      entries = await fsp.readdir(currentPath, { withFileTypes: true });
    } catch (error) {
      if (isPermissionError(error)) {
        throw permissionError(currentPath);
      }
      throw error;
    }

    const directories = entries
      .filter((entry) => entry.isDirectory() && !entry.name.startsWith("."))
      .map((entry) => path.join(currentPath, entry.name))
      .sort((a, b) => a.localeCompare(b));

    const parent = path.dirname(currentPath);

    sendJson(res, 200, {
      fsRoot: FS_ROOT,
      home: os.homedir(),
      current: currentPath,
      parent: parent === currentPath ? null : parent,
      directories
    });
  } catch (error) {
    sendJson(res, 400, { error: error.message, code: error.code || null, path: error.path || null });
  }
}

function pipeWithLogging(stream, res, ctx) {
  const expected = ctx.end - ctx.start + 1;
  activeStreams += 1;
  stream.on("data", (chunk) => { ctx.sent += chunk.length; });
  stream.on("error", (err) => {
    console.log(`[STREAM-ERR] ${ctx.file} range=${ctx.start}-${ctx.end} ${err.code || err.message}`);
    try { res.destroy(); } catch {}
  });
  res.on("close", () => {
    activeStreams -= 1;
    pumpFfmpegQueue();
    const dt = Date.now() - ctx.t0;
    if (ctx.sent < expected) {
      const pct = expected ? ((ctx.sent / expected) * 100).toFixed(1) : "0";
      console.log(`[STREAM-ABORT] ${ctx.file} range=${ctx.start}-${ctx.end}/${ctx.total} sent=${ctx.sent}/${expected} (${pct}%) dt=${dt}ms`);
      try { stream.destroy(); } catch {}
    } else {
      const mbps = dt > 0 ? ((ctx.sent * 8) / 1e6 / (dt / 1000)).toFixed(2) : "inf";
      console.log(`[STREAM-OK] ${ctx.file} range=${ctx.start}-${ctx.end}/${ctx.total} sent=${ctx.sent} dt=${dt}ms ${mbps}Mbps`);
    }
  });
  stream.pipe(res);
}

// Returns null (no usable range), "invalid", or { start, end } clamped to the file.
function parseRange(header, total) {
  const match = /^bytes=(\d*)-(\d*)$/.exec((header || "").trim());
  if (!match || (!match[1] && !match[2])) return null;

  if (!match[1]) {
    const suffix = Number(match[2]);
    if (suffix === 0 || total === 0) return "invalid";
    return { start: Math.max(0, total - suffix), end: total - 1 };
  }
  const start = Number(match[1]);
  const end = match[2] ? Math.min(Number(match[2]), total - 1) : total - 1;
  if (start >= total || start > end) return "invalid";
  return { start, end };
}

async function handleStream(req, res, searchParams) {
  let mediaPath;
  try {
    mediaPath = safeResolveMediaPath(searchParams.get("path") || "");
  } catch (error) {
    sendJson(res, 400, { error: error.message });
    return;
  }
  if (!isSupportedVideo(mediaPath)) {
    sendJson(res, 403, { error: "Only video files can be streamed" });
    return;
  }

  try {
    const stat = await fsp.stat(mediaPath);
    if (res.destroyed) return; // gone while the drive was waking up
    if (!stat.isFile()) {
      sendJson(res, 404, { error: "Media file not found" });
      return;
    }

    const total = stat.size;
    const file = path.basename(mediaPath);
    const etag = `"${stat.size.toString(16)}-${Math.floor(stat.mtimeMs).toString(16)}"`;
    const lastModified = stat.mtime.toUTCString();
    const headers = {
      // Some .mpeg and .wmv files are really MP4s; the app says so after checking the contents.
      "Content-Type": searchParams.get("as") === "mp4" ? MIME_TYPES.mp4 : toMediaType(mediaPath),
      "Accept-Ranges": "bytes",
      // Safe to reuse: the app puts the file's modified time in the URL.
      "Cache-Control": "private, max-age=3600",
      "ETag": etag,
      "Last-Modified": lastModified
    };

    if (req.headers["if-none-match"] === etag) {
      res.writeHead(304, headers);
      res.end();
      return;
    }

    // If the file changed since the client's earlier part, send it whole.
    const ifRange = req.headers["if-range"];
    const rangeUsable = !ifRange || ifRange === etag || ifRange === lastModified;
    const range = rangeUsable ? parseRange(req.headers.range, total) : null;
    if (range === "invalid") {
      res.writeHead(416, { "Content-Range": `bytes */${total}` });
      res.end();
      return;
    }

    const start = range ? range.start : 0;
    const end = range ? range.end : total - 1;
    headers["Content-Length"] = end - start + 1;
    if (range) headers["Content-Range"] = `bytes ${start}-${end}/${total}`;

    console.log(`[STREAM-REQ] ${file} range=${range ? `${start}-${end}` : "full"}/${total} ua=${(req.headers["user-agent"] || "").slice(0, 40)}`);
    res.writeHead(range ? 206 : 200, headers);
    if (total === 0) {
      res.end();
      return;
    }

    const rs = fs.createReadStream(mediaPath, { start, end, highWaterMark: STREAM_CHUNK_BYTES });
    pipeWithLogging(rs, res, { file, start, end, total, t0: Date.now(), sent: 0 });
  } catch (error) {
    if (res.headersSent) { res.destroy(); return; }
    const missing = error.code === "ENOENT";
    sendJson(res, missing ? 404 : 500, { error: missing ? "Media file not found" : "Failed to stream media" });
  }
}

function thumbCachePath(mediaPath, mtimeMs) {
  const hash = crypto.createHash("sha1").update(`${mediaPath}:${mtimeMs}`).digest("hex");
  return path.join(THUMB_CACHE_DIR, `${hash}.jpg`);
}

const cleanup = createCleanup({
  thumbDir: THUMB_CACHE_DIR,
  infoDir: transcode.infoDir,
  scanDir: SCAN_CACHE_DIR,
  scanName,
  thumbName: (file, mtimeMs) => path.basename(thumbCachePath(file, mtimeMs)),
  infoName: transcode.infoName,
  scan: scanDirectory,
  tidyConversions: transcode.tidy,
  logFile: path.join(__dirname, "server.log")
});

// The one request that changes anything, and only the app's own cache. Other websites cannot send it:
// browsers ask permission before posting JSON across sites, and this server never grants it.
async function handleCleanup(req, res) {
  if (!/^application\/json\b/.test(req.headers["content-type"] || "")) { sendJson(res, 415, { error: "Expected JSON" }); return; }
  try {
    const parts = [];
    let size = 0;
    for await (const part of req) {
      size += part.length;
      if (size > MAX_BODY_BYTES) { sendJson(res, 413, { error: "Too much data" }); return; }
      parts.push(part);
    }
    let request;
    try { request = JSON.parse(Buffer.concat(parts).toString("utf8")); } catch { request = null; }
    if (!request || typeof request !== "object" || !Array.isArray(request.drives)) { sendJson(res, 400, { error: "Invalid request" }); return; }
    if (typeof request.removed === "string") { scanClock += 1; forgottenDrives.set(request.removed, scanClock); }
    const result = await cleanup(request);
    console.log(`[CLEANUP] ${request.removed ? "removed drive" : "manual"}: ${result.cached} cached, ${result.leftovers} leftovers, ${result.bytes} bytes`);
    sendJson(res, 200, result);
  } catch (error) {
    if (!res.headersSent && !res.destroyed) sendJson(res, 500, { error: error.message });
  }
}

// Leave the disk and CPU to playback while something is streaming.
function ffmpegLimit() {
  return activeStreams > 0 || transcode.isConverting() ? 1 : MAX_FFMPEG_CONCURRENCY;
}

function runFfmpeg(mediaPath, outPath, seekSec) {
  return new Promise((resolve, reject) => {
    const launch = () => {
      ffmpegInflight += 1;
      const args = [
        "-nostdin", "-hide_banner", "-loglevel", "error",
        "-ss", String(seekSec),
        "-i", mediaPath,
        "-vframes", "1",
        "-vf", "scale=480:-2",
        "-q:v", "5",
        "-y", outPath
      ];
      const proc = spawn(FFMPEG_BIN, args, { stdio: ["ignore", "ignore", "pipe"] });
      let stderr = "";
      proc.stderr.on("data", (d) => { stderr += d.toString(); });
      let released = false;
      const release = () => {
        if (released) return;
        released = true;
        clearTimeout(timer);
        ffmpegInflight -= 1;
        pumpFfmpegQueue();
      };
      // Free the slot even if the process is stuck waiting for a drive.
      const timer = setTimeout(() => {
        proc.kill("SIGKILL");
        release();
        reject(new Error("Timed out reading the drive"));
      }, THUMB_TIMEOUT_MS);
      proc.on("error", (err) => {
        release();
        reject(err);
      });
      proc.on("close", (code) => {
        release();
        if (code === 0) resolve();
        else reject(new Error(`ffmpeg exit ${code}: ${stderr.trim().slice(0, 200)}`));
      });
    };
    if (ffmpegInflight < ffmpegLimit()) launch();
    else ffmpegQueue.push(launch);
  });
}

function pumpFfmpegQueue() {
  while (ffmpegInflight < ffmpegLimit() && ffmpegQueue.length) {
    ffmpegQueue.shift()();
  }
}

// Requests for the same thumbnail share one job.
function generateThumb(mediaPath, cachePath) {
  let job = thumbJobs.get(cachePath);
  if (!job) {
    job = createThumb(mediaPath, cachePath).finally(() => thumbJobs.delete(cachePath));
    thumbJobs.set(cachePath, job);
  }
  return job;
}

async function createThumb(mediaPath, cachePath) {
  // Write to a temporary name so a half-written image is never served.
  const tmpPath = cachePath.replace(/\.jpg$/, `.${process.pid}.tmp.jpg`);
  // Try 1s; fall back to 0 for very short clips.
  for (const seekSec of [1, 0]) {
    try {
      await runFfmpeg(mediaPath, tmpPath, seekSec);
      const stat = await fsp.stat(tmpPath);
      if (stat.size > 0) {
        await fsp.rename(tmpPath, cachePath);
        return true;
      }
    } catch { /* try the next position */ }
  }
  await fsp.rm(tmpPath, { force: true }).catch(() => {});
  return false;
}

function sendFallbackThumb(res) {
  const svg = `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" width="320" height="180" viewBox="0 0 320 180">
  <defs>
    <linearGradient id="g" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0%" stop-color="#2d3e46"/>
      <stop offset="100%" stop-color="#4a6a5b"/>
    </linearGradient>
  </defs>
  <rect width="320" height="180" fill="url(#g)"/>
  <circle cx="160" cy="90" r="35" fill="rgba(255,255,255,0.18)"/>
  <polygon points="150,72 180,90 150,108" fill="#fff"/>
</svg>`;
  res.writeHead(200, {
    "Content-Type": "image/svg+xml; charset=utf-8",
    "Cache-Control": "public, max-age=300"
  });
  res.end(svg);
}

function sendThumbFile(res, cachePath) {
  if (res.destroyed) return;
  res.writeHead(200, {
    "Content-Type": "image/jpeg",
    "Cache-Control": "public, max-age=2592000, immutable"
  });
  pipeline(fs.createReadStream(cachePath), res, () => {}); // closes the file, also when the page has left
}

async function handleThumb(res, searchParams) {
  const inputPath = searchParams.get("path") || "";
  if (!inputPath) { sendFallbackThumb(res); return; }

  let mediaPath;
  try { mediaPath = safeResolveMediaPath(inputPath); }
  catch { sendFallbackThumb(res); return; }
  if (!isSupportedVideo(mediaPath)) { sendFallbackThumb(res); return; }

  let stat;
  try {
    stat = await fsp.stat(mediaPath);
    if (!stat.isFile()) { sendFallbackThumb(res); return; }
  } catch { sendFallbackThumb(res); return; }

  const cachePath = thumbCachePath(mediaPath, stat.mtimeMs);
  try {
    const cached = await fsp.stat(cachePath);
    if (cached.isFile() && cached.size > 0) { sendThumbFile(res, cachePath); return; }
  } catch { /* not cached */ }

  const ok = await generateThumb(mediaPath, cachePath);
  if (ok) sendThumbFile(res, cachePath);
  else sendFallbackThumb(res);
}

async function findVideo(searchParams) {
  const file = safeResolveMediaPath(searchParams.get("path") || "");
  if (!isSupportedVideo(file)) throw Object.assign(new Error("Only video files can be played"), { status: 403 });
  const stat = await fsp.stat(file);
  if (!stat.isFile()) throw Object.assign(new Error("Media file not found"), { status: 404 });
  return { file, stat, info: await transcode.getInfo(file, stat) };
}

function sendVideoError(res, error) {
  if (res.headersSent || res.destroyed) { res.destroy(); return; }
  if (error.code === "ENOENT") {
    sendJson(res, 404, { error: "This file is no longer there. Its drive may be disconnected, or it was moved." });
    return;
  }
  const status = error.status || (error instanceof transcode.MediaError ? 422 : 500);
  sendJson(res, status, { error: error.message });
}

async function handleInfo(res, searchParams) {
  try {
    const { info } = await findVideo(searchParams);
    const { duration, width, height, videoCodec, audioCodec, direct } = info;
    sendJson(res, 200, { duration, width, height, videoCodec, audioCodec, direct });
  } catch (error) { sendVideoError(res, error); }
}

// /api/hls/<viewer id>/index.m3u8, /<number>.ts and /stop
async function handleHls(res, pathname, searchParams) {
  const match = /^\/api\/hls\/([a-z0-9]{8,40})\/(?:(index\.m3u8)|(\d{1,6})\.ts|(stop))$/.exec(pathname);
  if (!match) { sendJson(res, 404, { error: "Not found" }); return; }
  const [, id, wantsPlaylist, number, stop] = match;
  if (stop) {
    transcode.closeSessions(id);
    sendJson(res, 200, { ok: true });
    return;
  }

  try {
    const { file, stat, info } = await findVideo(searchParams);
    const enhance = transcode.enhanceLevel(searchParams.get("enhance"));
    if (wantsPlaylist) {
      const query = `path=${encodeURIComponent(file)}${enhance && `&enhance=${enhance}`}`;
      const body = Buffer.from(transcode.playlist(info, enhance, (i) => `${i}.ts?${query}`, Number(searchParams.get("start")) || 0));
      const headers = { "Content-Type": "application/vnd.apple.mpegurl", "Cache-Control": "no-store", "Vary": "Accept-Encoding" };
      const zipped = acceptsGzip(res.req) ? zlib.gzipSync(body) : null;
      if (zipped) headers["Content-Encoding"] = "gzip";
      res.writeHead(200, { ...headers, "Content-Length": (zipped || body).length });
      res.end(zipped || body);
      return;
    }

    const segment = Number(number);
    if (segment >= transcode.segmentCount(info, enhance)) { sendJson(res, 404, { error: "Past the end of the video" }); return; }
    const session = await transcode.openSession(id, file, stat, info, enhance);
    const piece = await transcode.getSegment(session, segment, () => res.destroyed);
    if (res.destroyed) return;
    if (!piece) { sendJson(res, 503, { error: "This part of the video could not be converted." }); return; }
    const data = await fsp.readFile(piece);
    res.writeHead(200, { "Content-Type": MIME_TYPES.ts, "Content-Length": data.length, "Cache-Control": "no-store" });
    res.end(data);
  } catch (error) { sendVideoError(res, error); }
}

function handleStatic(req, reqPath, res) {
  const normalized = reqPath === "/" ? "/index.html" : reqPath;
  if (!publicFiles.has(normalized)) {
    sendJson(res, 404, { error: "Not found" });
    return;
  }

  const filePath = path.join(__dirname, normalized.slice(1));
  void sendFile(req, res, filePath);
}

// Another website can point its own name at this computer and then read everything here through the
// visitor's browser. Such a name is public, so only addresses and names from the home network count.
const allowedHosts = new Set((process.env.ALLOWED_HOSTS || "").toLowerCase().split(",").map((name) => name.trim()).filter(Boolean));
function isOwnHost(header) {
  const name = (header || "").toLowerCase().replace(/:\d+$/, "").replace(/^\[|\]$/g, "").replace(/\.$/, "");
  return !name || net.isIP(name) > 0 || !name.includes(".") || /\.(local|localdomain|localhost|lan|home|internal|home\.arpa)$/.test(name)
    || name === os.hostname().toLowerCase() || allowedHosts.has(name);
}

const server = http.createServer(async (req, res) => {
  if (!isOwnHost(req.headers.host)) {
    sendJson(res, 403, { error: "This address is not allowed. Use the IP address, or start the server with ALLOWED_HOSTS set to this name." });
    return;
  }
  if (!req.url) {
    sendJson(res, 400, { error: "Invalid request" });
    return;
  }

  let url;
  try {
    url = new URL(req.url, "http://localhost");
  } catch {
    sendJson(res, 400, { error: "Invalid request" });
    return;
  }

  if (req.method === "POST" && url.pathname === "/api/cleanup") {
    await handleCleanup(req, res);
    return;
  }

  if (req.method !== "GET") {
    sendJson(res, 405, { error: "Method not allowed. Read-only server accepts GET only." });
    return;
  }

  if (url.pathname === "/api/scan") {
    await handleScan(res, url.searchParams);
    return;
  }

  if (url.pathname === "/api/stream") {
    await handleStream(req, res, url.searchParams);
    return;
  }

  if (url.pathname === "/api/storage") {
    sendJson(res, 200, await storage.listDrives(url.searchParams.has("details")));
    return;
  }

  if (url.pathname === "/api/browse") {
    await handleBrowse(res, url.searchParams);
    return;
  }

  if (url.pathname === "/api/thumb") {
    await handleThumb(res, url.searchParams);
    return;
  }

  if (url.pathname === "/api/info") {
    await handleInfo(res, url.searchParams);
    return;
  }

  if (url.pathname.startsWith("/api/hls/")) {
    await handleHls(res, url.pathname, url.searchParams);
    return;
  }

  handleStatic(req, url.pathname, res);
});

// Keep idle connections open so phones do not reconnect between requests.
server.keepAliveTimeout = 65000;
server.headersTimeout = 66000;

server.listen(PORT, HOST, () => {
  transcode.start();
  console.log(`Velocity server running on http://${HOST}:${PORT}`);
  console.log(`Default browse path: ${DEFAULT_BROWSE_PATH}`);
  console.log("Filesystem access: any folder can be browsed; only video files are served.");
});
