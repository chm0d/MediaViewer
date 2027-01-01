// Deletes what the app stored for itself: thumbnails, video details, drive lists, converted pieces and leftovers.
// Runs only when asked. Videos are never touched: only names this app gives its own files are deleted,
// and only inside its own cache folders.
const fsp = require("fs/promises");
const path = require("path");

const OWN_FILE = /^[0-9a-f]{40}\.(jpg|json)$/;
const LEFTOVER = /^[0-9a-f]{40}\..*tmp/;
const LEFTOVER_AGE_MS = 10 * 60_000; // anything younger may still be in use
const LOG_LIMIT = 1024 * 1024;
const LOG_KEEP = 256 * 1024;

const isUnder = (file, root) => file.startsWith(root.endsWith("/") ? root : `${root}/`);

// An unplugged drive can leave an empty folder behind in /Volumes, which would look like "all videos deleted".
async function isConnected(root) {
  try {
    await fsp.access(root);
    const volume = /^\/Volumes\/[^/]+/.exec(root);
    if (!volume) return true;
    // In a container all drives arrive through one shared folder, so only an empty one tells.
    if (process.env.IN_CONTAINER) return (await fsp.readdir(volume[0])).length > 0;
    return (await fsp.stat(volume[0])).dev !== (await fsp.stat("/Volumes")).dev;
  } catch { return false; }
}

module.exports = function createCleanup({ thumbDir, infoDir, scanDir, scanName, thumbName, infoName, scan, tidyConversions, logFile }) {
  let last = Promise.resolve();

  async function list(dir) {
    return (await fsp.readdir(dir).catch(() => [])).map((name) => ({ dir, name }));
  }

  // A few at a time, so playback keeps the disk.
  async function remove(files, result, kind) {
    const waiting = [...files];
    const work = async () => {
      for (let file = waiting.pop(); file; file = waiting.pop()) {
        const full = path.join(file.dir, file.name);
        try {
          const { size } = await fsp.stat(full);
          await fsp.unlink(full);
          result[kind] += 1;
          result.bytes += size;
        } catch { /* already gone */ }
      }
    };
    await Promise.all(Array.from({ length: 4 }, work));
  }

  async function addNames(names, videos) {
    for (let i = 0; i < videos.length; i += 1) {
      const { path: file, size, modified } = videos[i];
      names.add(thumbName(file, modified)).add(infoName(file, { size, mtimeMs: modified }));
      if (i % 500 === 499) await new Promise(setImmediate); // let requests through
    }
  }

  // Null when the drive cannot be read completely, so nothing is judged by a partial list.
  async function readDrive(root) {
    if (!await isConnected(root)) return null;
    try {
      const { results, skipped } = await scan(root);
      if (!await isConnected(root)) return null; // unplugged meanwhile
      return skipped.some((folder) => !path.basename(folder).startsWith(".")) ? null : results;
    } catch { return null; }
  }

  const emptyResult = () => ({ cached: 0, leftovers: 0, bytes: 0, unread: [], stale: [] });

  // A drive was taken off the list. `videos` is what the page knew about it, for drives already unplugged.
  async function forgetDrive({ removed, drives, videos }) {
    const result = emptyResult();
    const names = new Set();
    const mine = (v) => v && typeof v.path === "string" && isUnder(v.path, removed) && !drives.some((d) => isUnder(v.path, d));
    await addNames(names, videos.filter(mine));
    await addNames(names, ((await readDrive(removed)) || []).filter(mine));
    const files = [...await list(thumbDir), ...await list(infoDir)].filter((f) => names.has(f.name));
    if (!drives.includes(removed)) files.push(...(await list(scanDir)).filter((f) => f.name === scanName(removed)));
    await remove(files, result, "cached");
    return result;
  }

  async function cleanAll({ drives, positions }) {
    const result = emptyResult();
    // Listed before the drives are read: anything made meanwhile is left alone.
    const files = [...await list(thumbDir), ...await list(infoDir)];
    const names = new Set();
    const read = new Map();
    for (const root of drives) {
      const videos = await readDrive(root);
      if (!videos) { result.unread.push(root); continue; }
      // "/Volumes" itself is always there, whichever drives are plugged in.
      for (const volume of new Set(positions.filter((file) => isUnder(file, root)).map((file) => (/^\/Volumes\/[^/]+/.exec(file) || [])[0]))) {
        if (volume && !await isConnected(volume) && !result.unread.includes(volume)) result.unread.push(volume);
      }
      read.set(root, new Set(videos.map((v) => v.path)));
      await addNames(names, videos);
    }
    // File names do not tell which drive they belong to, so all drives must be readable to judge them.
    if (!result.unread.length) await remove(files.filter((f) => OWN_FILE.test(f.name) && !names.has(f.name)), result, "cached");

    const lists = await list(scanDir);
    const wanted = new Set(drives.map(scanName));
    await remove(lists.filter((f) => OWN_FILE.test(f.name) && !wanted.has(f.name)), result, "cached");

    const old = [];
    for (const file of [...files, ...lists].filter((f) => LEFTOVER.test(f.name))) {
      const stat = await fsp.stat(path.join(file.dir, file.name)).catch(() => null);
      if (stat && Date.now() - stat.mtimeMs > LEFTOVER_AGE_MS) old.push(file);
    }
    await remove(old, result, "leftovers");

    const conversions = await tidyConversions();
    result.leftovers += conversions.files;
    result.bytes += conversions.bytes;
    result.bytes += await trimLog();

    // Watch positions whose video is gone or no longer on a listed drive.
    result.stale = positions.filter((file) => {
      const homes = drives.filter((d) => isUnder(file, d));
      if (result.unread.some((root) => isUnder(file, root))) return false;
      return homes.every((d) => read.has(d) && !read.get(d).has(file));
    });
    return result;
  }

  // Keeps the newest part. Only when this very server writes to that file.
  async function trimLog() {
    try {
      const [log, out] = [await fsp.stat(logFile), require("fs").fstatSync(1)];
      if (log.ino !== out.ino || log.dev !== out.dev || log.size <= LOG_LIMIT) return 0;
      const text = await fsp.readFile(logFile);
      const tail = text.subarray(text.indexOf(10, text.length - LOG_KEEP) + 1);
      await fsp.writeFile(logFile, tail);
      return text.length - tail.length;
    } catch { return 0; }
  }

  // One at a time.
  return function cleanup(request) {
    const text = (list) => (Array.isArray(list) ? list : []).filter((item) => typeof item === "string" && item.startsWith("/"));
    const drives = text(request.drives);
    const job = () => typeof request.removed === "string" && request.removed.startsWith("/")
      ? forgetDrive({ removed: request.removed, drives, videos: Array.isArray(request.videos) ? request.videos : [] })
      : cleanAll({ drives, positions: text(request.positions) });
    last = last.then(job, job);
    return last;
  };
};
