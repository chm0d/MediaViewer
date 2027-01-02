const POSITION_KEY = "velocity.video.positions.v1";
const BROWSE_PATH_KEY = "velocity.browse.path.v1";
const DRIVES_KEY = "velocity.drives.v1";
const LIBRARY_KEY = "velocity.library.v1";
const VIEW_KEY = "velocity.view.v1";
const ENHANCE_KEY = "velocity.enhance.v1";
const ALL_DRIVES_KEY = "velocity.search.all.v1";
const ADDED_ONLY_KEY = "velocity.storage.added.v1";
const MAX_BACKGROUND_SCANS = 2;
const BATCH_SIZE = 90;
const MAX_LENGTH_REQUESTS = 2;
const MAX_THUMB_REQUESTS = 3; // browsers allow ~6 connections per host; keep some free for video
const POSITION_SAVE_MS = 5000;
const DIAG_INTERVAL_MS = 500;
const CONTINUE_LIMIT = 12;
const CONTINUE_MIN_SECONDS = 20;
const UNDO_MS = 10000;
const CONTROLS_HIDE_MS = 2000;
const CONTROL_BAR_HEIGHT = 80;

const els = Object.fromEntries([...document.querySelectorAll("[id]")].map((el) => [el.id, el]));
const player = els.player;

const state = {
  videos: [],
  byId: new Map(),
  others: new Map(), // videos found on the drives that are not open
  searchAll: loadJSON(ALL_DRIVES_KEY, false) === true,
  filtered: [],
  hiddenCopies: 0,
  from: 0, // the cards on the page are for filtered[from] up to filtered[shown]
  shown: 0,
  cards: new Map(), // the cards in the main list, by video
  folder: "",
  view: loadJSON(VIEW_KEY, "grid"),
  path: loadJSON(BROWSE_PATH_KEY, ""),
  drives: [],
  homePath: "",
  scanning: false,
  scanNote: "",
  scanError: "",
  selectedId: null,
  positions: loadPositions(),
  picker: { path: "", parent: null },
  blocked: null
};

const playback = { token: 0, mode: "", resumeAt: 0, lastSavedAt: 0, viewerId: "", hls: null, retried: false };
const removal = { current: null, timerId: 0 }; // for undoing the removal of a drive
const cleared = { positions: null, path: "", timerId: 0 }; // for undoing "Clear"
const scans = { token: 0, running: new Map(), done: new Map(), waiting: [], reading: new Set(), wanted: new Set(), failed: new Set() }; // results by drive, so switching back is instant
const thumbQueue = { waiting: [], loading: new Set(), paused: false };
const filters = { length: "", type: "", copies: "", sort: "name" }; // length: at least this many minutes
const lengths = { token: 0, waiting: [], left: 0, reading: 0, unknown: 0, wanted: "", failed: new Set(), timerId: 0 }; // for the length filter
const diag = { interruptions: 0, timerId: 0 };

const thumbObserver = new IntersectionObserver(onThumbVisible, { rootMargin: "300px 0px" });
const moreObserver = new IntersectionObserver((entries) => {
  if (entries.some((entry) => entry.isIntersecting && entry.target === els.sentinel)) showMore();
  if (entries.some((entry) => entry.isIntersecting && entry.target === els.topSentinel)) showEarlier();
}, { rootMargin: "900px 0px" });


function bootstrap() {
  bindEvents();
  els.enhanceSelect.value = loadJSON(ENHANCE_KEY, "");
  if (els.enhanceSelect.selectedIndex < 0) els.enhanceSelect.value = "";
  state.drives = loadDrives();
  setVideos(loadJSON(LIBRARY_KEY, []));
  if (state.path && state.videos.length) scans.done.set(state.path, { videos: state.videos, note: "" });
  applyView();
  render();
  showPage();
  moreObserver.observe(els.sentinel);
  if (state.path) void scanFromServer(state.path); // the stored list is only what was there last time
  void loadSavedLists();
}

/* -------------------- Server -------------------- */

function apiUrl(endpoint, params = {}) {
  const url = new URL(`api/${endpoint}`, document.baseURI);
  Object.entries(params).forEach(([key, value]) => url.searchParams.set(key, String(value)));
  return `${url.pathname}${url.search}`;
}

async function apiGet(endpoint, params) {
  let response;
  try { response = await fetch(apiUrl(endpoint, params)); }
  catch { throw new Error("The server is not answering. Check that the Mac is awake and on the same network."); }
  const payload = await response.json().catch(() => ({ error: "The server needs a restart to match this page." }));
  if (!response.ok) throw Object.assign(new Error(payload.error || "Something went wrong on the server."), payload, { message: payload.error, status: response.status });
  return payload;
}

/* -------------------- Library -------------------- */

function setVideos(list) {
  const known = state.byId;
  state.videos = (Array.isArray(list) ? list : []).map((v) => {
    const { duration, width, height, direct, broken } = v.duration ? v : known.get(v.id) || v;
    return {
      id: v.id, name: v.name, path: v.path, folder: v.folder || "", ext: v.ext, size: v.size, modified: v.modified,
      duration, width, height, direct, broken
    };
  });
  state.byId = new Map(state.videos.map((v) => [v.id, v]));
}

const saveLibrarySoon = debounce(saveLibrary, 1500);
function saveLibrary() {
  // An outdated list is worse than none, so clear it when the new one does not fit.
  if (!saveJSON(LIBRARY_KEY, state.videos)) localStorage.removeItem(LIBRARY_KEY);
}

async function scanFromServer(rootPath) {
  const token = ++scans.token;
  scans.wanted.delete(rootPath);
  let unchanged = false;
  state.scanning = true;
  state.scanError = "";
  render();
  // A slow drive can take half a minute, so show what was on it last time meanwhile.
  let early = false;
  const fresh = sharedScan(rootPath);
  fresh.catch(() => {}); // handled below
  if (!state.videos.length) {
    const saved = await savedScan(rootPath);
    if (token === scans.token && state.scanning && saved) { early = true; setVideos(saved); render(); }
  }
  // Coming back to a drive that is still being read waits for that scan instead of starting another.
  try {
    const payload = await fresh;
    const note = skippedNote(payload);
    if (token !== scans.token) {
      // Another drive was picked meanwhile: keep the result for later.
      if (state.drives.includes(rootPath) && rootPath !== state.path) scans.done.set(rootPath, { videos: payload.videos, note });
      return;
    }
    hideBlocked();
    unchanged = sameVideos(state.videos, payload.videos);
    if (unchanged) addDetails(state.videos, payload.videos); else setVideos(payload.videos);
    state.scanNote = note;
    scans.done.set(rootPath, { videos: state.videos, note });
    scans.failed.delete(rootPath);
    saveLibrary();
  } catch (error) {
    if (token !== scans.token) return;
    if (early) setVideos([]); // the list from last time is no use without the drive
    state.scanError = error.code === "ENOENT" ? "This drive is not connected, or the folder was moved." : error.message;
    if (error.code === "EPERM_TCC") showBlocked(error.path || rootPath, () => selectDrive(rootPath));
  } finally {
    if (token === scans.token) {
      stopScanning();
      // The reader may have scrolled on through the earlier list, so leave the page where it is.
      if (unchanged && !filters.length) { renderStatus(); renderEmpty(); renderDrives(); }
      else { renderDrives(); renderFolders(); renderContinue(); refilter(true); }
    }
  }
}

// What a drive held when it was last read, or null.
async function savedScan(path) {
  try { return (await apiGet("scan", { root: path, saved: 1 })).videos; } catch { return null; }
}

const sameVideos = (a, b) => a.length > 0 && a.length === b.length && a.every((v, i) => v.id === b[i].id);

// Fills in lengths learned since, without replacing videos the page is already showing.
function addDetails(videos, from) {
  videos.forEach((video, i) => {
    const { duration, width, height, direct } = from[i];
    if (!video.duration && duration) { Object.assign(video, { duration, width, height, direct }); refreshCards(video); }
  });
}

function stopScanning() {
  state.scanning = false;
}

/* -------------------- Drives -------------------- */

function loadDrives() {
  const saved = loadJSON(DRIVES_KEY, null);
  // Earlier versions remembered a single folder.
  return Array.isArray(saved) ? saved : state.path ? [state.path] : [];
}

function addDrive(path) {
  if (removal.current && removal.current.path === path) dropRemoval(); // back before anything was deleted
  if (state.drives.includes(path)) return;
  state.drives.push(path);
  saveJSON(DRIVES_KEY, state.drives);
  renderDrives();
}

// Shows a drive's videos; an empty path shows none.
function selectDrive(path) {
  scans.token += 1; // a scan still running no longer owns the page
  stopScanning();
  hideBlocked();
  const known = scans.done.get(path);
  state.path = path;
  state.folder = "";
  state.scanError = "";
  state.scanNote = known ? known.note : "";
  setVideos(known ? known.videos : []);
  if (known) known.videos = state.videos;
  saveJSON(BROWSE_PATH_KEY, path);
  saveLibrary();
  if (path && (!known || known.early)) void scanFromServer(path);
  else render();
}

// Takes the drive off the list. What was stored about it goes a little later, so it can be undone.
function removeDrive(path) {
  const index = state.drives.indexOf(path);
  if (index < 0) return;
  finishRemoval();
  const open = path === state.path;
  removal.current = { path, index, open, known: scans.done.get(path) || (open ? { videos: state.videos, note: "" } : null) };
  removal.timerId = setTimeout(finishRemoval, UNDO_MS);
  state.drives.splice(index, 1);
  saveJSON(DRIVES_KEY, state.drives);
  scans.done.delete(path);
  scans.failed.delete(path);
  scans.wanted.delete(path);
  scans.waiting = scans.waiting.filter((p) => p !== path);
  if (open) selectDrive(state.drives[Math.min(index, state.drives.length - 1)] || "");
  else { renderDrives(); if (state.searchAll) refilter(true); else renderStatus(); }
  renderRemoval();
}

function undoRemoval() {
  const { path, index, open, known } = removal.current;
  dropRemoval();
  if (!state.drives.includes(path)) state.drives.splice(index, 0, path);
  saveJSON(DRIVES_KEY, state.drives);
  if (known) scans.done.set(path, known);
  if (open) selectDrive(path);
  else { renderDrives(); if (state.searchAll) refilter(true); else renderStatus(); }
}

function dropRemoval() {
  clearTimeout(removal.timerId);
  removal.current = null;
  renderRemoval();
}

function renderRemoval() {
  els.driveNote.hidden = !removal.current;
  if (removal.current) els.driveNoteText.textContent = `Removed ${baseName(removal.current.path)}`;
}

const isUnder = (file, drive) => file.startsWith(drive.endsWith("/") ? drive : `${drive}/`);
const idPath = (id) => id.split(":").slice(2).join(":"); // ids are "inode:modified:path"

// Deletes everything stored about the removed drive, here and on the server. Files that are also
// inside another drive on the list keep theirs.
function finishRemoval(leaving = false) {
  if (!removal.current) return;
  const { path, known } = removal.current;
  dropRemoval();
  const gone = (id) => isUnder(idPath(id), path) && !state.drives.some((d) => isUnder(idPath(id), d));
  if (cleared.path === path) forgetCleared();
  forgetPositions(Object.keys(state.positions).filter(gone));
  [...lengths.failed].filter(gone).forEach((id) => lengths.failed.delete(id));
  // A page that is closing can only send a little; the server then reads the drive itself.
  const videos = leaving || !known ? [] : known.videos.map((v) => ({ path: v.path, size: v.size, modified: v.modified }));
  postCleanup({ removed: path, drives: state.drives, videos }, leaving).catch(() => {}); // "Clean up" catches what this misses
}

function forgetPositions(ids) {
  if (!ids.length) return;
  ids.forEach((id) => delete state.positions[id]);
  savePositions();
  thumbQueue.waiting = thumbQueue.waiting.filter((img) => !els.continueRow.contains(img));
  renderContinue();
  observeThumbs(els.continueRow);
}

async function postCleanup(body, keepalive = false) {
  let response;
  try {
    response = await fetch(apiUrl("cleanup"), { method: "POST", keepalive, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  } catch { throw new Error("The server is not answering."); }
  if (response.status === 405) throw new Error("Restart the server once to turn this on.");
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(payload.error || "Something went wrong on the server.");
  return payload;
}

async function cleanUp() {
  finishRemoval();
  els.cleanRunBtn.disabled = true;
  els.cleanResult.textContent = "Reading your drives and cleaning up…";
  try {
    const byPath = new Map();
    Object.keys(state.positions).forEach((id) => byPath.set(idPath(id), [...(byPath.get(idPath(id)) || []), id]));
    const result = await postCleanup({ drives: state.drives, positions: [...byPath.keys()] });
    const stale = result.stale.flatMap((path) => byPath.get(path) || []);
    if (stale.length) forgetCleared();
    forgetPositions(stale);
    const parts = [result.cached && plural(result.cached, "thumbnail or detail file"), result.leftovers && plural(result.leftovers, "temporary file"),
      stale.length && plural(stale.length, "watch position")].filter(Boolean);
    els.cleanResult.textContent = [
      parts.length ? `Deleted ${parts.join(", ")}.` : !result.bytes && "Nothing to clean up.",
      result.bytes && `Freed ${fileSize(result.bytes)}.`,
      result.unread.length && `${result.unread.map(baseName).join(", ")} could not be read, so thumbnails were left alone. Connect or remove ${result.unread.length === 1 ? "it" : "them"} and try again.`
    ].filter(Boolean).join(" ");
  } catch (error) { els.cleanResult.textContent = error.message; }
  els.cleanRunBtn.disabled = false;
}

/* -------------------- Search -------------------- */

// Lower case, with punctuation as spaces, so "Solar_System" and "solar.system" both read "solar system".
const plainText = (text) => text.normalize("NFC").toLowerCase().replace(/[^\p{L}\p{M}\p{N}]+/gu, " ").trim();

// Keywords are separated by "+" or quotes, and may then hold several words: planet + solar system + earth.
// Without a "+", every word outside quotes is a keyword of its own.
function searchTerms(input) {
  const parts = input.replace(/[“”„]/g, '"').split('"');
  const plus = input.includes("+");
  const terms = parts.flatMap((part, i) => part.split(plus ? "+" : i % 2 ? /$^/ : /\s+/));
  return [...new Set(terms.map(plainText).filter(Boolean))];
}

// Part of a word is enough: "eart" finds "Earth" and "Unearthed". The words of one keyword must
// follow each other, and each may be partial too: "sol sys" finds "solar system".
const termPattern = (term) => new RegExp(term.split(" ").join("\\S* \\S*"), "u");

// The name and each folder stay apart, so a keyword of several words cannot run from one into the next.
const searchTexts = new WeakMap();
function searchText(video) {
  if (!searchTexts.has(video)) searchTexts.set(video, [video.name, ...(video.folder || "").split("/")].map(plainText).join("\n"));
  return searchTexts.get(video);
}

/* -------------------- Search across drives -------------------- */

const videoById = (id) => state.byId.get(id) || state.others.get(id) || dupes.byId.get(id);
const searchingAll = () => state.searchAll && state.drives.length > 1;
const otherDrives = () => state.drives.filter((path) => path !== state.path);
// Including those of which only the list from last time is known.
const unreadDrives = () => otherDrives().filter((path) => (scans.done.get(path) || { early: true }).early && !scans.failed.has(path));
const driveOf = (video) => state.drives.filter((path) => video.path.startsWith(path.endsWith("/") ? path : `${path}/`))
  .sort((a, b) => b.length - a.length)[0] || "";

function setSearchAll(on) {
  state.searchAll = on;
  saveJSON(ALL_DRIVES_KEY, on);
  if (on) { scans.failed.clear(); readOtherDrives(); }
  renderDrives();
  refilter();
}

// For the total: what the other drives held when they were last read. That does not wake them up.
// Only a drive that was never read has to be read now.
async function loadSavedLists() {
  for (const path of otherDrives()) {
    if (scans.done.has(path) || scans.reading.has(path)) continue;
    const saved = await apiGet("scan", { root: path, saved: 1 }).catch(() => null);
    if (!saved || !state.drives.includes(path) || path === state.path || scans.done.has(path)) continue;
    if (saved.videos) scans.done.set(path, { videos: saved.videos, note: "", early: true });
    else if (saved.missing) scans.failed.add(path);
  }
  if (searchingAll()) refilter(true);
  readOtherDrives();
  renderStatus();
}

// Reads the drives that have not been opened yet, a couple at a time. While only one drive is shown,
// the lists from last time will do, except for drives that were asked for with a refresh button.
function readOtherDrives() {
  scans.waiting = unreadDrives().filter((path) => !scans.reading.has(path) && (searchingAll() || scans.wanted.has(path) || !scans.done.has(path)));
  while (scans.reading.size < MAX_BACKGROUND_SCANS && scans.waiting.length) void readDrive(scans.waiting.shift());
  renderBusy();
}

async function readDrive(path) {
  scans.reading.add(path);
  scans.wanted.delete(path);
  let changed = true;
  try {
    const fresh = sharedScan(path);
    fresh.catch(() => {}); // handled below
    const saved = scans.done.has(path) ? null : await savedScan(path);
    if (saved && scans.reading.has(path) && state.drives.includes(path) && path !== state.path && !scans.done.has(path)) {
      scans.done.set(path, { videos: saved, note: "", early: true });
      if (searchingAll()) refilter(true);
    }
    const payload = await fresh;
    if (state.drives.includes(path) && path !== state.path) {
      const before = (scans.done.get(path) || { videos: [] }).videos;
      changed = !sameVideos(before, payload.videos);
      if (!changed) addDetails(before, payload.videos);
      scans.done.set(path, { videos: changed ? payload.videos : before, note: skippedNote(payload) });
    }
  } catch {
    scans.failed.add(path);
    if (scans.done.get(path)?.early) scans.done.delete(path);
  }
  scans.reading.delete(path);
  readOtherDrives();
  if (searchingAll() && changed) refilter(true); else { renderStatus(); renderEmpty(); }
}

// One scan per drive at a time, shared by everything that needs it.
function sharedScan(path) {
  if (!scans.running.has(path)) {
    scans.running.set(path, apiGet("scan", { root: path }).finally(() => scans.running.delete(path)));
  }
  return scans.running.get(path);
}

function skippedNote(payload) {
  const skipped = (payload.skipped || []).length;
  return skipped ? `${skipped} ${skipped === 1 ? "folder" : "folders"} could not be read` : "";
}

// Reads these drives again, whether or not their videos are on the page.
function refresh(paths) {
  lengths.failed.clear();
  paths.filter((path) => path !== state.path && !isBusy(path)).forEach((path) => {
    scans.failed.delete(path);
    scans.wanted.add(path);
    if (scans.done.has(path)) scans.done.get(path).early = true;
  });
  readOtherDrives();
  if (state.path && paths.includes(state.path) && !state.scanning) void scanFromServer(state.path);
  else renderStatus();
}

const isBusy = (path) => (path === state.path ? state.scanning : scans.reading.has(path) || scans.wanted.has(path));

// Turns the refresh signs of the drives being read, without rebuilding the list.
function renderBusy() {
  [...els.driveList.children].forEach((row) => row.classList.toggle("busy", isBusy(row.dataset.path)));
  els.scanBtn.classList.toggle("busy", state.drives.some(isBusy));
  els.scanBtn.disabled = !state.drives.length || state.drives.every(isBusy);
}

// Everything the current search looks through, in the chosen order. Drives can overlap, so each video is
// kept once. All drives together hold tens of thousands, so this is only done again when something changed.
const pool = { lists: [], sort: "", videos: [] };
function searchPool() {
  const lists = [state.videos, ...(searchingAll() ? otherDrives().map((path) => (scans.done.get(path) || {}).videos) : [])];
  const same = lists.length === pool.lists.length && lists.every((list, i) => list === pool.lists[i]);
  if (same && pool.sort === filters.sort && filters.sort !== "duration") return pool.videos; // lengths are still being learned
  Object.assign(pool, { lists, sort: filters.sort, videos: (same ? pool.videos : gatherVideos()).slice().sort(sortOrder()) });
  return pool.videos;
}

function gatherVideos() {
  state.others = new Map();
  if (!searchingAll()) return state.videos;
  otherDrives().forEach((path) => {
    const known = scans.done.get(path);
    if (known) known.videos.forEach((v) => { if (!state.byId.has(v.id)) state.others.set(v.id, v); });
  });
  return [...state.videos, ...state.others.values()];
}

// keepPlace: more results arrived by themselves, so do not throw the reader back to the first batch.
function refilter(keepPlace = false) {
  const shown = keepPlace ? state.shown : 0;
  const reading = keepPlace && state.from && pages.current === "videos" ? state.filtered[state.from + firstInView()] : null; // after a jump by letter
  const top = reading && els.videoContainer.children[firstInView()].getBoundingClientRect().top;
  if (searchingAll()) readOtherDrives();
  markFolders();
  renderFormats();
  applyFilters();
  renderCards();
  const at = reading ? state.filtered.findIndex((v) => v.id === reading.id) : -1;
  if (at >= 0) showAt(at, top);
  else if (!reading) while (state.shown < Math.min(shown, state.filtered.length)) showMore();
}

/* -------------------- Storage -------------------- */

const pages = { current: "videos", scrollY: 0, token: 0, found: null, addedOnly: loadJSON(ADDED_ONLY_KEY, false) === true };

// The address ends in #storage or #duplicates on those pages, so Back and reloading work.
function showPage() {
  const page = { "#storage": "storage", "#duplicates": "duplicates" }[location.hash] || "videos";
  if (page === pages.current) return;
  if (pages.current === "videos") pages.scrollY = window.scrollY;
  pages.current = page;
  document.body.classList.toggle("on-page", page !== "videos");
  els.library.hidden = page !== "videos";
  els.storageView.hidden = page !== "storage";
  els.duplicatesView.hidden = page !== "duplicates";
  els.letterIndex.style.visibility = page === "videos" ? "" : "hidden";
  for (const [name, tab] of [["videos", els.videosTab], ["storage", els.storageTab], ["duplicates", els.duplicatesTab]]) {
    if (name === page) tab.setAttribute("aria-current", "page"); else tab.removeAttribute("aria-current");
  }
  window.scrollTo(0, page === "videos" ? pages.scrollY : 0);
  if (page === "storage") void loadStorage();
  if (page === "duplicates") renderDuplicates();
}

const showVideos = () => { if (pages.current !== "videos") { location.hash = "#videos"; showPage(); } };

// Free space shows at once; how the drives are connected can take longer.
async function loadStorage() {
  const token = ++pages.token;
  els.storageRefreshBtn.disabled = true;
  els.storageTotal.classList.remove("error");
  if (!els.storageDrives.children.length) els.storageTotal.textContent = "Looking at your drives…";
  try {
    const first = await apiGet("storage");
    if (token !== pages.token) return;
    pages.found = first;
    renderStorage();
    if (!first.complete) {
      const full = await apiGet("storage", { details: 1 });
      if (token !== pages.token) return;
      pages.found = full;
      renderStorage();
    }
  } catch (error) {
    if (token !== pages.token) return;
    els.storageTotal.textContent = error.status === 404 ? "Restart the server once to turn this on." : error.message;
    els.storageTotal.classList.add("error");
  }
  if (token === pages.token) els.storageRefreshBtn.disabled = false;
}

function renderStorage() {
  if (!pages.found) return;
  const { complete } = pages.found;
  const addedOnly = pages.addedOnly && state.drives.length > 0; // without a list there is nothing to narrow down to
  els.addedOnlyBtn.hidden = !state.drives.length;
  els.addedOnlyBtn.setAttribute("aria-pressed", String(addedOnly));
  const drives = addedOnly ? pages.found.drives.filter((d) => state.drives.some((path) => isOnDisk(path, d.path))) : pages.found.drives;
  const { total, free } = addedOnly ? spaceOf(drives) : pages.found;
  els.storageTotal.textContent = addedOnly && !drives.length
    ? "None of the drives in your list are connected."
    : `${capacity(free)} available of ${capacity(total)} ${addedOnly ? "on added drives" : "in total"}`;
  els.storageDrives.replaceChildren(...drives.filter((d) => !d.diskImage).map((d) => diskCard(d, complete)));
  els.storageImageList.replaceChildren(...drives.filter((d) => d.diskImage).map((d) => diskCard(d, complete)));
  els.storageImages.hidden = !els.storageImageList.children.length;
}

function setAddedOnly(on) {
  pages.addedOnly = on;
  saveJSON(ADDED_ONLY_KEY, on);
  renderStorage();
}

// Real drives only, counting space that drives share once, like the server does for all of them.
function spaceOf(drives) {
  const pools = [...new Map(drives.filter((d) => !d.diskImage).map((d) => [d.pool, d])).values()];
  const sum = (field) => pools.reduce((total, d) => total + d[field], 0);
  return { total: sum("total"), free: sum("free") };
}

// Whether a listed drive or folder is on the disk at this place. What is in /Volumes is never on the startup disk.
const isOnDisk = (path, mount) => path === mount || (mount === "/" ? !path.startsWith("/Volumes/") : isUnder(path, mount));

function diskCard(drive, complete) {
  const card = make("article", drive.low ? "disk low" : "disk");
  const head = make("header");
  head.innerHTML = '<svg class="i" aria-hidden="true"><use href="#i-drive"/></svg>';
  head.append(make("h3", "", drive.name));
  if (drive.readOnly && !drive.diskImage) head.append(make("span", "mark", "Read-only"));
  card.append(head);

  const space = make("p", "disk-free");
  card.append(space);
  const used = drive.total - drive.free;
  const percent = drive.total ? Math.round((100 * used) / drive.total) : 0;
  if (drive.answered) {
    space.append(make("b", "", capacity(drive.free)), ` available of ${capacity(drive.total)}`);
    const bar = make("progress", "", `${percent}%`);
    bar.max = 100;
    bar.value = percent;
    bar.setAttribute("aria-label", `${drive.name} used`);
    card.append(bar);
  } else space.textContent = "This drive is not responding.";

  const facts = make("dl");
  const fact = (name, value) => { if (value) facts.append(make("dt", "", name), make("dd", "", value)); };
  fact("Used", drive.answered && `${capacity(used)} (${percent}%)`);
  fact("Videos", videosOn(drive.path));
  fact("Connection", drive.connection || (!complete && "Checking…"));
  fact("Format", `${drive.format}${drive.encrypted ? ", encrypted" : ""}`);
  fact("Health", drive.health);
  fact("Shares space with", drive.sharesWith.join(", "));
  fact("Location", drive.path);
  fact("Device", drive.device);
  card.append(facts);
  return card;
}

// The videos found in the listed drives and folders that are on this drive.
function videosOn(mount) {
  const listed = outermostDrives().filter((path) => isOnDisk(path, mount) && (path === state.path || scans.done.has(path)));
  if (!listed.length) return "";
  const lists = listed.map(videosIn);
  return `${lists.reduce((sum, videos) => sum + videos.length, 0).toLocaleString()} (${capacity(lists.reduce((sum, videos) => sum + sumOf(videos), 0))})`;
}

// Like the label on a drive, and Finder.
function capacity(bytes) {
  let value = bytes;
  for (const unit of ["B", "KB", "MB", "GB"]) {
    if (value < 999.5) return `${Math.round(value)} ${unit}`;
    value /= 1000;
  }
  return `${value.toFixed(2)} TB`;
}

/* -------------------- Duplicates -------------------- */

const DUP_BATCH = 60;
const dupes = { lists: [], sure: [], maybe: [], byId: new Map(), maybeShown: false, shown: 0 };

// "/Volumes/Films/Old" is easier to read as "Films/Old".
const placeName = (path) => path.replace(/^\/(Volumes|mnt|media)\/(?=.)/, "");
const diskOf = (path) => (/^\/(?:Volumes|mnt|media)\/([^/]+)/.exec(path) || [])[1] || "Startup disk";

// "Film (1).mp4", "Film copy 2.mp4" and "Film - Copy.mp4" are what computers call a copy of "Film.mp4".
const copyName = (name) => name.normalize("NFC").toLowerCase().replace(/(\s*\(\d+\)|\s+(-\s+)?copy(\s+\d+|\s*\(\d+\))?)(?=\.[^.]+$)/, "");

function groupBy(items, keyOf) {
  const groups = new Map();
  items.forEach((item) => { const key = keyOf(item); if (groups.has(key)) groups.get(key).push(item); else groups.set(key, [item]); });
  return [...groups.values()];
}

// Lengths are only known for some videos, but when they differ it is not the same video.
function sameLength(videos) {
  const known = videos.map((v) => v.duration).filter(Boolean);
  return known.length < 2 || Math.max(...known) - Math.min(...known) <= 2;
}

// Files with the same name and exactly the same size are taken to be copies. The same size alone is not
// enough: some formats round it, so unrelated videos can match. Those are listed apart.
function findDuplicates(videos) {
  const sure = [];
  const maybe = [];
  for (const sized of groupBy(videos.filter((v) => v.size > 0), (v) => v.size)) {
    if (sized.length < 2) continue;
    const named = groupBy(sized, (v) => copyName(v.name));
    sure.push(...named.filter((group) => group.length > 1 && sameLength(group)));
    if (named.length > 1 && sameLength(sized)) maybe.push(sized);
  }
  const extra = (group) => group[0].size * (group.length - 1);
  const biggest = (a, b) => extra(b) - extra(a);
  return { sure: sure.sort(biggest), maybe: maybe.sort(biggest) };
}

function renderDuplicates() {
  const lists = outermostDrives().map(videosIn);
  const same = lists.length === dupes.lists.length && lists.every((list, i) => list === dupes.lists[i]);
  if (!same) {
    Object.assign(dupes, { lists }, findDuplicates(lists.flat()));
    dupes.byId = new Map([...dupes.sure, ...dupes.maybe].flat().map((v) => [v.id, v]));
  }
  const { sure, maybe } = dupes;
  const extra = sure.reduce((sum, group) => sum + group.length - 1, 0);
  const space = sure.reduce((sum, group) => sum + group[0].size * (group.length - 1), 0);
  const apart = sure.filter((group) => new Set(group.map((v) => diskOf(v.path))).size === group.length).length;
  const count = lists.reduce((sum, list) => sum + list.length, 0);
  els.dupScope.textContent = [`Compared ${plural(count, "video")} on ${plural(lists.filter((list) => list.length).length, "drive")}`, readingNote()].filter(Boolean).join(". ");
  const facts = [["videos with copies", sure.length.toLocaleString()], ["extra copies", extra.toLocaleString()], ["used by extra copies", fileSize(space)]];
  els.dupSummary.replaceChildren(...facts.map(([name, value]) => {
    const fact = make("div");
    fact.append(make("dt", "", name), make("dd", "", value));
    return fact;
  }));
  els.dupWhere.textContent = sure.length
    ? `${apart.toLocaleString()} only have copies on different drives, which may be backups. ${(sure.length - apart).toLocaleString()} have copies on the same drive.`
    : count ? "No duplicates found." : "Add a drive to look for duplicates.";
  els.dupSureBtn.textContent = `Duplicates (${sure.length.toLocaleString()})`;
  els.dupMaybeBtn.textContent = `Possible (${maybe.length.toLocaleString()})`;
  els.dupSureBtn.setAttribute("aria-pressed", String(!dupes.maybeShown));
  els.dupMaybeBtn.setAttribute("aria-pressed", String(dupes.maybeShown));
  els.dupNote.textContent = dupes.maybeShown
    ? "Exactly the same size but different names. Some are renamed copies, others are different videos, so play them before deciding. They are not in the numbers above."
    : "Same name and exactly the same size, most space first. The contents are not compared, and nothing is deleted here. Press a copy to play it.";
  if (!same || !els.dupList.children.length) listDuplicates(Math.max(DUP_BATCH, dupes.shown));
}

function showDuplicateKind(maybe) {
  dupes.maybeShown = maybe;
  els.dupList.replaceChildren();
  dupes.shown = 0;
  renderDuplicates();
}

function listDuplicates(upTo) {
  els.dupList.replaceChildren();
  dupes.shown = 0;
  moreDuplicates(upTo);
}

function moreDuplicates(count = DUP_BATCH) {
  const next = (dupes.maybeShown ? dupes.maybe : dupes.sure).slice(dupes.shown, dupes.shown + count);
  dupes.shown += next.length;
  els.dupList.append(...next.map(duplicateCard));
  dupObserver.unobserve(els.dupSentinel); // observers only report changes, so ask again
  if (next.length) dupObserver.observe(els.dupSentinel);
}

const dupObserver = new IntersectionObserver((entries) => { if (entries.some((e) => e.isIntersecting)) moreDuplicates(); }, { rootMargin: "800px" });

function duplicateCard(group) {
  const card = make("article", "dup");
  const head = make("header");
  const { size } = group[0];
  head.append(make("h3", "", dupes.maybeShown ? `${group.length} files of ${fileSize(size)}` : cleanName(group[0].name)),
    make("span", "status", dupes.maybeShown ? "" : `${group.length} copies of ${fileSize(size)}`));
  const list = make("ul");
  list.append(...group.map((video) => {
    const row = make("li");
    const play = make("button", "copy");
    play.type = "button";
    play.title = video.path;
    play.innerHTML = '<svg class="i" aria-hidden="true"><use href="#i-play"/></svg>';
    const where = make("span");
    const disk = diskOf(video.path);
    const place = placeName(video.path);
    where.append(make("b", "", disk), place.startsWith(`${disk}/`) ? place.slice(disk.length) : ` ${place}`);
    play.append(where);
    play.addEventListener("click", () => void openPlayer(video.id));
    row.append(play);
    return row;
  }));
  card.append(head, list);
  return card;
}

/* -------------------- Rendering -------------------- */

function render() {
  renderDrives();
  renderFolders();
  renderFormats();
  renderContinue();
  applyFilters();
  renderCards();
}

function renderDrives() {
  if (pages.current === "storage") renderStorage(); // the list decides what shows there
  const focused = els.driveList.contains(document.activeElement) ? document.activeElement : null;
  const focusedAt = focused && { path: focused.parentElement.dataset.path, button: [...focused.parentElement.children].indexOf(focused) };
  els.driveList.hidden = !state.drives.length;
  els.driveList.replaceChildren(...state.drives.map((path) => {
    const active = path === state.path;
    const row = make("div", active ? "drive active" : "drive");
    row.dataset.path = path;
    const open = make("button", "drive-btn");
    open.type = "button";
    open.title = path;
    open.setAttribute("aria-pressed", String(active));
    open.innerHTML = '<svg class="i" aria-hidden="true"><use href="#i-drive"/></svg>';
    const text = make("span", "drive-text");
    text.append(make("b", "", baseName(path)), make("small", "", path));
    open.append(text);
    open.addEventListener("click", () => {
      showVideos();
      if (searchingAll()) setSearchAll(false); // picking one drive narrows the search to it
      if (path !== state.path) selectDrive(path);
    });

    const reread = make("button", "icon-btn drive-refresh");
    reread.type = "button";
    reread.title = `Refresh ${baseName(path)}`;
    reread.setAttribute("aria-label", reread.title);
    reread.innerHTML = '<svg class="i" aria-hidden="true"><use href="#i-refresh"/></svg>';
    reread.addEventListener("click", () => refresh([path]));

    const remove = make("button", "icon-btn drive-remove");
    remove.type = "button";
    remove.title = "Remove from this list (files are kept)";
    remove.setAttribute("aria-label", `Remove ${baseName(path)} from this list`);
    remove.innerHTML = '<svg class="i" aria-hidden="true"><use href="#i-close"/></svg>';
    remove.addEventListener("click", () => removeDrive(path));
    row.append(open, reread, remove);
    return row;
  }));
  if (focusedAt) {
    const row = [...els.driveList.children].find((r) => r.dataset.path === focusedAt.path);
    (row ? row.children[focusedAt.button] : els.driveList.querySelector(".active .drive-btn") || els.browseBtn).focus();
  }
  els.allDrivesBtn.hidden = state.drives.length < 2;
  els.allDrivesBtn.setAttribute("aria-pressed", String(state.searchAll));
  els.searchInput.placeholder = state.searchAll && state.drives.length > 1 ? "Search all drives" : "Search this drive";
  renderBusy();
}

const topFolder = (video) => video.folder.split("/")[0];

function renderFolders() {
  const counts = new Map();
  state.videos.forEach((v) => { const name = topFolder(v); if (name) counts.set(name, (counts.get(name) || 0) + 1); });
  if (state.folder && !counts.has(state.folder)) state.folder = "";
  els.folderList.hidden = counts.size === 0;
  const names = [...counts.keys()].sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
  els.folderList.replaceChildren(...[["", state.videos.length], ...names.map((n) => [n, counts.get(n)])].map(([name, count]) => {
    const btn = make("button", "folder");
    btn.type = "button";
    btn.title = name || `Every folder on ${state.path}`;
    btn.dataset.folder = name;
    const label = make("span", "", name || "All folders");
    if (!name) label.append(make("small", "", `on ${placeName(state.path)}`));
    btn.append(label, make("span", "", count.toLocaleString()));
    btn.addEventListener("click", () => {
      showVideos();
      state.folder = name;
      if (searchingAll()) setSearchAll(false); // picking a folder narrows the search to it
      else refilter();
      els.library.scrollIntoView({ block: "start" });
    });
    return btn;
  }));
  markFolders();
}

function markFolders() {
  const all = searchingAll();
  [...els.folderList.children].forEach((el) => el.setAttribute("aria-pressed", String(!all && el.dataset.folder === state.folder)));
}

function renderFormats() {
  const formats = [...new Set(searchPool().map((v) => v.ext))].sort();
  if (!formats.includes(filters.type)) filters.type = "";
  if (formats.join() !== els.typeChips.dataset.types) { // rebuilding would drop the keyboard focus
    els.typeChips.dataset.types = formats.join();
    els.typeChips.replaceChildren(...["", ...formats].map((type) => {
      const chip = make("label", "chip");
      const input = make("input");
      Object.assign(input, { type: "radio", name: "type", value: type });
      chip.append(input, make("span", "", type ? type.toUpperCase() : "All types"));
      return chip;
    }));
  }
  renderFilters();
}

// Shows the choices in the panel, and the ones that hide videos on the button.
function renderFilters() {
  els.filterPanel.querySelectorAll("input").forEach((input) => { input.checked = filters[input.name] === input.value; });
  const active = [filters.length && `${filters.length}+ min`, filters.type.toUpperCase(), filters.copies && "No duplicates"].filter(Boolean);
  els.filterLabel.textContent = active.join(", ") || "Filters";
  els.filterBtn.classList.toggle("on", active.length > 0);
  els.filterBtn.setAttribute("aria-label", active.length ? `Filters: ${active.join(", ")}` : "Filters");
}

function openFilters(open) {
  const hadFocus = els.filterPanel.contains(document.activeElement);
  els.filterPanel.hidden = !open;
  els.filterBtn.setAttribute("aria-expanded", String(open));
  if (!open && hadFocus) els.filterBtn.focus();
}

function setupFilters() {
  els.filterBtn.addEventListener("click", () => openFilters(els.filterPanel.hidden));
  els.filterPanel.addEventListener("change", (event) => { filters[event.target.name] = event.target.value; refilter(); });
  els.filterPanel.addEventListener("submit", (event) => { event.preventDefault(); openFilters(false); });
  els.filterResetBtn.addEventListener("click", () => { Object.assign(filters, { length: "", type: "", copies: "", sort: "name" }); refilter(); });
  document.addEventListener("pointerdown", (event) => {
    if (!els.filterPanel.hidden && !els.filterMenu.contains(event.target)) openFilters(false);
  });
  els.filterMenu.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && !els.filterPanel.hidden) { event.preventDefault(); openFilters(false); }
  });
}

function applyFilters() {
  const patterns = searchTerms(els.searchInput.value).map(termPattern);
  const all = searchingAll();
  const format = filters.type;
  const matches = searchPool().filter((video) => {
    if (!all && state.folder && topFolder(video) !== state.folder) return false;
    if (format && video.ext !== format) return false;
    return patterns.every((pattern) => pattern.test(searchText(video)));
  });
  // Only compared with what would be shown, so a video never disappears because of a copy elsewhere.
  const candidates = filters.copies ? withoutCopies(matches) : matches;
  state.hiddenCopies = matches.length - candidates.length;
  state.filtered = candidates.filter(fitsLength); // the pool is in order already
  readLengths(needsLengths() ? candidates.filter((v) => !v.duration) : []);
}

// Keeps one of each group that the Duplicates page lists as sure.
function withoutCopies(videos) {
  // Best to keep: one that was watched, then one on the open drive, then one whose length is known.
  const worth = (v) => (state.positions[v.id] ? 4 : 0) + (state.byId.has(v.id) ? 2 : 0) + (v.duration ? 1 : 0);
  const hidden = new Set();
  for (const group of findDuplicates(videos).sure) {
    const keep = group.reduce((best, v) => (worth(v) > worth(best) ? v : best));
    group.forEach((v) => { if (v !== keep) hidden.add(v); });
  }
  return hidden.size ? videos.filter((v) => !hidden.has(v)) : videos;
}

function sortOrder() {
  const order = {
    date: (a, b) => (b.modified || 0) - (a.modified || 0),
    "date-asc": (a, b) => (a.modified || 0) - (b.modified || 0),
    size: (a, b) => (b.size || 0) - (a.size || 0),
    duration: (a, b) => (b.duration || 0) - (a.duration || 0)
  }[filters.sort];
  const names = new Intl.Collator(undefined, { numeric: true });
  return order || ((a, b) => names.compare(a.name, b.name));
}

/* -------------------- Length filter -------------------- */

const needsLengths = () => Boolean(filters.length) || filters.sort === "duration";

function fitsLength(video) {
  return !filters.length || Math.round(video.duration) >= Number(filters.length) * 60; // rounded like the length on the card
}

// A scan does not tell how long the videos are, so the filter reads the missing lengths itself
// and adds each video that fits. The server remembers them, so this is only slow the first time.
function readLengths(videos) {
  const readable = videos.filter((v) => !v.broken && !lengths.failed.has(v.id));
  lengths.token += 1;
  lengths.waiting = readable;
  lengths.wanted = "";
  lengths.left = readable.length;
  lengths.unknown = videos.length - readable.length;
  pumpLengths();
}

function pumpLengths() {
  while (!thumbQueue.paused && lengths.reading < MAX_LENGTH_REQUESTS && lengths.waiting.length) void readLength(lengths.waiting.shift());
}

async function readLength(video) {
  const { token } = lengths;
  lengths.reading += 1;
  try { if (!video.duration) await loadDetails(video); }
  catch (error) {
    if (!video.broken) lengths.failed.add(video.id);
    if (!error.status && token === lengths.token) { // the server is gone, so the rest would fail too
      lengths.unknown += lengths.waiting.length;
      lengths.left -= lengths.waiting.length;
      lengths.waiting = [];
    }
  }
  lengths.reading -= 1;
  if (token === lengths.token) { // otherwise the filters changed meanwhile
    lengths.left -= 1;
    if (!video.duration) lengths.unknown += 1;
    else if (fitsLength(video)) { takeOut(video); insertVideo(video); }
    lengths.timerId ||= setTimeout(showLengthProgress, 300);
  }
  pumpLengths();
}

// When sorting by length, a video is already listed (last) before its length is known.
function takeOut(video) {
  const at = filters.length ? -1 : state.filtered.indexOf(video);
  if (at < 0) return;
  state.filtered.splice(at, 1);
  if (at >= state.shown) return;
  if (at < state.from) { state.from -= 1; state.shown -= 1; return; }
  els.videoContainer.children[at - state.from].remove();
  state.cards.delete(video.id);
  state.shown -= 1;
}

// Adds one video in its place without rebuilding the page around it.
function insertVideo(video) {
  const order = sortOrder();
  let low = 0;
  let high = state.filtered.length;
  while (low < high) {
    const middle = (low + high) >> 1;
    if (order(state.filtered[middle], video) <= 0) low = middle + 1; else high = middle;
  }
  state.filtered.splice(low, 0, video);
  if (low >= state.shown) return; // showMore gets to it
  if (low < state.from) { state.from += 1; state.shown += 1; return; } // and showEarlier to this
  const card = buildCard(video);
  state.cards.set(video.id, card);
  els.videoContainer.insertBefore(card, els.videoContainer.children[low - state.from]);
  state.shown += 1;
  thumbObserver.observe(card);
}

function showLengthProgress() {
  lengths.timerId = 0;
  renderStatus();
  renderEmpty();
  renderLetters();
  if (lengths.wanted && Math.abs(window.scrollY - letters.scrollY) > 50) lengths.wanted = ""; // the reader moved on
  if (lengths.wanted && letters.first.has(lengths.wanted)) jumpToLetter(lengths.wanted);
  watchEnds();
}

function renderCards() {
  clearCards(0);
  renderStatus();
  renderEmpty();
  showMore();
  letters.scrollY = -1;
  renderLetters();
  observeThumbs(els.continueRow);
}

function clearCards(from) {
  resetThumbs();
  state.from = from;
  state.shown = from;
  state.cards.clear();
  els.videoContainer.replaceChildren();
  watchEnds();
}

/* -------------------- Letter index -------------------- */

const letters = { first: new Map(), key: "", pressed: "", scrollY: -1, frame: 0 }; // first: where each letter starts in the list

// What a name is filed under: a digit, a letter without its accent, or "#" for everything else.
const letterCache = new WeakMap();
function letterOf(video) {
  if (!letterCache.has(video)) {
    const char = video.name.charAt(0).normalize("NFD").charAt(0).toUpperCase();
    letterCache.set(video, /[0-9A-Z]/.test(char) ? char : "#");
  }
  return letterCache.get(video);
}

function buildLetters() {
  els.letterIndex.replaceChildren(...[..."#0123456789–ABCDEFGHIJKLMNOPQRSTUVWXYZ"].map((char) => {
    const key = char === "–" ? "0–9" : char; // stands in for the ten digits on short screens
    const button = make("button", /\d/.test(char) ? "digit" : char === "–" ? "digits" : "", key);
    button.type = "button";
    button.dataset.key = key;
    return button;
  }));
}

function renderLetters() {
  letters.first.clear();
  state.filtered.forEach((video, i) => {
    const key = letterOf(video);
    if (!letters.first.has(key)) letters.first.set(key, i);
    if (/\d/.test(key) && !letters.first.has("0–9")) letters.first.set("0–9", i);
  });
  // Videos whose length is still being read may turn out to fit, so their letters work too.
  const pending = new Set(lengths.waiting.map(letterOf));
  if ([...pending].some((key) => /\d/.test(key))) pending.add("0–9");
  els.letterIndex.hidden = !state.filtered.length && !pending.size;
  for (const button of els.letterIndex.children) {
    const { key } = button.dataset;
    const usable = letters.first.has(key) || pending.has(key);
    button.setAttribute("aria-disabled", String(!usable));
    if (key === "#") button.hidden = !usable;
  }
  trackLetter();
}

function jumpToLetter(key) {
  if (filters.sort !== "name") { filters.sort = "name"; refilter(); } // letters only make sense in name order
  lengths.wanted = "";
  if (!letters.first.has(key)) {
    // Read this letter's lengths first, and go there as soon as one fits.
    const mine = (v) => letterOf(v) === key || (key === "0–9" && /\d/.test(letterOf(v)));
    const first = lengths.waiting.filter(mine);
    if (!first.length) return;
    lengths.waiting = [...first, ...lengths.waiting.filter((v) => !mine(v))];
    lengths.wanted = key;
    letters.scrollY = window.scrollY;
    markLetter(key);
    return;
  }
  const tools = document.querySelector(".tools");
  const { position, top } = getComputedStyle(tools);
  const covered = position === "sticky" ? parseFloat(top) + tools.offsetHeight : 0;
  showAt(letters.first.get(key), covered + 16);
  letters.scrollY = window.scrollY;
  markLetter(key);
}

// Puts one video at this height in the window. When it is far from the cards on the page, those are
// replaced by the ones around it: building everything in between could take many seconds.
function showAt(index, top) {
  if (index < state.from || index > state.shown + 5 * BATCH_SIZE) {
    clearCards(Math.max(0, Math.floor(index / BATCH_SIZE - 1) * BATCH_SIZE));
    observeThumbs(els.continueRow);
  }
  while (state.shown < Math.min(index + BATCH_SIZE, state.filtered.length)) showMore();
  window.scrollTo(0, window.scrollY + els.videoContainer.children[index - state.from].getBoundingClientRect().top - top);
}

function markLetter(key) {
  letters.key = key;
  const buttons = [...els.letterIndex.children];
  buttons.forEach((button) => {
    const on = button.dataset.key === key || (button.dataset.key === "0–9" && /^\d$/.test(key));
    if (on) button.setAttribute("aria-current", "true"); else button.removeAttribute("aria-current");
    button.tabIndex = -1;
  });
  // One Tab stop for the whole index; the arrow keys move inside it.
  const stop = buttons.find((b) => b.hasAttribute("aria-current") && b.offsetParent) || buttons.find((b) => b.offsetParent);
  if (stop) stop.tabIndex = 0;
}

// Marks the letter of the first video in view. A jump keeps its own letter until the page moves again,
// because that video may be further along its row, or too near the end to reach the top.
function trackLetter() {
  letters.frame = 0;
  if (pages.current !== "videos") return;
  if (Math.abs(window.scrollY - letters.scrollY) < 2) return;
  letters.scrollY = -1;
  if (filters.sort !== "name" || !els.videoContainer.children.length) { markLetter(""); return; }
  const key = letterOf(state.filtered[state.from + firstInView()]);
  if (key !== letters.key) markLetter(key);
}

function firstInView() {
  const cards = els.videoContainer.children;
  const line = Math.max(0, document.querySelector(".tools").getBoundingClientRect().bottom) + 20;
  let low = 0;
  let high = cards.length - 1;
  while (low < high) {
    const middle = (low + high) >> 1;
    if (cards[middle].getBoundingClientRect().bottom > line) high = middle; else low = middle + 1;
  }
  return low;
}

function setupLetters() {
  buildLetters();
  const nav = els.letterIndex;
  // Press a letter, or slide along the index.
  const pick = (event) => {
    // By position, so nothing lying over the index can get in the way.
    const button = [...nav.children].find((b) => {
      const { top, bottom } = b.getBoundingClientRect();
      return event.clientY >= top && event.clientY < bottom;
    });
    if (button && button.dataset.key !== letters.pressed) { letters.pressed = button.dataset.key; jumpToLetter(letters.pressed); }
  };
  nav.addEventListener("pointerdown", (event) => {
    if (event.button !== 0) return;
    letters.pressed = "";
    nav.setPointerCapture(event.pointerId);
    pick(event);
  });
  nav.addEventListener("mousedown", (event) => event.preventDefault()); // or the browser selects text and scrolls by itself
  nav.addEventListener("pointermove", (event) => { if (nav.hasPointerCapture(event.pointerId)) pick(event); });
  nav.addEventListener("click", (event) => { // keyboard and screen readers; pointers were handled above
    if (event.detail === 0 && event.target.dataset.key) jumpToLetter(event.target.dataset.key);
  });
  nav.addEventListener("keydown", (event) => {
    const move = { ArrowDown: 1, ArrowUp: -1 }[event.key];
    if (!move) return;
    event.preventDefault();
    const usable = [...nav.children].filter((b) => b.offsetParent && b.getAttribute("aria-disabled") !== "true");
    usable[usable.indexOf(document.activeElement) + move]?.focus();
  });
  window.addEventListener("scroll", () => { letters.frame ||= requestAnimationFrame(trackLetter); }, { passive: true });
}

function showMore() {
  if (state.shown >= state.filtered.length) return;
  const next = state.filtered.slice(state.shown, state.shown + BATCH_SIZE);
  state.shown += next.length;
  const cards = next.map((video) => buildCard(video));
  cards.forEach((card, i) => state.cards.set(next[i].id, card));
  els.videoContainer.append(...cards);
  cards.forEach((card) => thumbObserver.observe(card));
  watchEnds();
}

// After a jump by letter, the cards before it are added on the way up, without moving what is in view.
function showEarlier() {
  if (!state.from) return;
  const first = els.videoContainer.firstElementChild;
  const before = first.getBoundingClientRect().top;
  const start = Math.max(0, state.from - BATCH_SIZE);
  const videos = state.filtered.slice(start, state.from);
  state.from = start;
  const cards = videos.map((video) => buildCard(video));
  cards.forEach((card, i) => state.cards.set(videos[i].id, card));
  els.videoContainer.prepend(...cards);
  const pinned = Math.abs(window.scrollY - letters.scrollY) < 2;
  window.scrollBy(0, first.getBoundingClientRect().top - before);
  if (pinned) letters.scrollY = window.scrollY;
  cards.forEach((card) => thumbObserver.observe(card));
  watchEnds();
}

// Observers only report changes, so ask again in case an end is still in view.
function watchEnds() {
  for (const end of [els.sentinel, els.topSentinel]) { moreObserver.unobserve(end); moreObserver.observe(end); }
}

const sumOf = (videos) => videos.reduce((sum, v) => sum + (v.size || 0), 0);
const totalText = (count, size) => `${plural(count, "video")}, ${fileSize(size)}`;

// A folder inside another one on the list is counted with that one.
const outermostDrives = () => state.drives.filter((path) => !state.drives.some((other) => other !== path && isUnder(path, other)));
const videosIn = (path) => (path === state.path ? state.videos : (scans.done.get(path) || { videos: [] }).videos);

// Which drives the numbers do not cover yet.
function readingNote() {
  const missing = otherDrives().filter((path) => !scans.done.has(path) && !scans.failed.has(path)).length;
  const checking = state.searchAll ? unreadDrives().length : otherDrives().filter(isBusy).length;
  const failed = otherDrives().filter((path) => scans.failed.has(path)).map(baseName);
  return [failed.length && `Without ${failed.join(", ")}, which could not be read`,
    missing ? `Still reading ${plural(missing, "drive")}…` : checking && `Checking ${plural(checking, "drive")} for changes…`].filter(Boolean).join(". ");
}

// What is stored on all drives together and, while only that one is listed, on the open drive. Searches
// and filters make no difference here.
function renderTotals() {
  let count = 0;
  let size = 0;
  outermostDrives().forEach((path) => {
    const videos = videosIn(path);
    count += videos.length;
    size += sumOf(videos);
  });
  els.allTotal.textContent = [count && totalText(count, size), readingNote()].filter(Boolean).join(". ");
  els.railTotal.hidden = !count;
  els.railTotalText.textContent = totalText(count, size);
  if (pages.current === "duplicates") renderDuplicates();
  if (pages.current === "storage") renderStorage(); // shows how many videos each drive holds
  els.driveHead.hidden = searchingAll() || state.drives.length < 2 || !state.path;
  els.driveHeading.textContent = `Videos on ${baseName(state.path)}`;
  els.driveTotal.textContent = state.videos.length ? totalText(state.videos.length, sumOf(state.videos)) : "";
}

// What the list below shows when it is not everything, and how reading the open drive is going.
function renderStatus() {
  renderTotals();
  const narrowed = searchTerms(els.searchInput.value).length || filters.length || filters.type || filters.copies || (state.folder && !searchingAll());
  const where = searchingAll() ? "on all drives" : state.folder ? `in ${state.folder}` : state.drives.length > 1 ? `on ${baseName(state.path)}` : "";
  let text = narrowed && state.filtered.length ? `Showing ${totalText(state.filtered.length, sumOf(state.filtered))} ${where}`.trim() : "";
  if (state.hiddenCopies) text = [text, `${plural(state.hiddenCopies, "duplicate")} hidden`].filter(Boolean).join(". ");
  if (state.scanning) text = [text, state.videos.length ? "Checking for changes…" : "Looking for videos…"].filter(Boolean).join(". ");
  else if (state.scanError) text = [searchingAll() && text, state.scanError].filter(Boolean).join(". ");
  else if (state.scanNote) text = [text, state.scanNote].filter(Boolean).join(". ");
  if (needsLengths() && !state.scanning) {
    text = [text, filters.length && lengths.unknown && `${plural(lengths.unknown, "video")} left out because the length could not be read`,
      lengths.left && `Reading the length of ${plural(lengths.left, "more video")}…`].filter(Boolean).join(". ");
  }
  els.scanDetails.textContent = text;
  els.scanDetails.hidden = !text;
  els.scanDetails.classList.toggle("error", Boolean(state.scanError) && !state.scanning);
}

function renderEmpty() {
  const all = searchingAll();
  const empty = !state.filtered.length && !state.scanning && !lengths.left && !(all && unreadDrives().length);
  els.emptyState.hidden = !empty;
  if (!empty) return;
  const filtering = state.videos.length > 0 || (all && state.others.size > 0);
  els.emptyTitle.textContent = filtering ? "No matches" : state.scanError ? "Could not open this drive" : state.path ? "No videos on this drive" : "Add a drive to start";
  els.emptyText.textContent = filtering
    ? `Nothing ${all ? "on any drive" : "here"} fits your search and filters.${searchTerms(els.searchInput.value).length ? " Every keyword must match." : ""}`
    : state.scanError ? "Connect the drive and refresh, or add another one."
    : "Add one or more drives or folders. MediaViewer finds every video inside, including subfolders.";
  els.emptyBtn.textContent = filtering ? "Clear search and filters" : "Add drive";
}

function clearFilters() {
  els.searchInput.value = "";
  filters.type = "";
  filters.length = "";
  filters.copies = "";
  state.folder = "";
  render();
}

function renderContinue() {
  const videos = Object.entries(state.positions)
    .filter(([id, p]) => p.t >= CONTINUE_MIN_SECONDS && state.byId.has(id))
    .sort((a, b) => b[1].at - a[1].at)
    .slice(0, CONTINUE_LIMIT)
    .map(([id]) => state.byId.get(id));
  const canUndo = Boolean(cleared.positions) && cleared.path === state.path;
  els.continueSection.hidden = !videos.length && !canUndo;
  els.clearContinueBtn.textContent = canUndo ? "Undo" : "Clear";
  els.continueNote.textContent = canUndo ? "Cleared" : "";
  els.continueRow.replaceChildren(...videos.map((video) => buildCard(video)));
}

// Forgets where you stopped in this drive's videos. Other drives keep theirs.
function clearContinue() {
  const undo = cleared.positions && cleared.path === state.path ? cleared.positions : null;
  forgetCleared();
  let changed;
  if (undo) {
    changed = Object.keys(undo);
    state.positions = { ...undo, ...state.positions };
  } else {
    changed = Object.keys(state.positions).filter((id) => state.byId.has(id));
    cleared.positions = Object.fromEntries(changed.map((id) => [id, state.positions[id]]));
    cleared.path = state.path;
    cleared.timerId = setTimeout(() => { forgetCleared(); renderContinue(); observeThumbs(els.continueRow); }, UNDO_MS);
    changed.forEach((id) => delete state.positions[id]);
  }
  savePositions();
  thumbQueue.waiting = thumbQueue.waiting.filter((img) => !els.continueRow.contains(img));
  renderContinue();
  observeThumbs(els.continueRow);
  changed.forEach((id) => { if (state.byId.has(id)) refreshCards(state.byId.get(id)); });
}

function forgetCleared() {
  clearTimeout(cleared.timerId);
  cleared.positions = null;
}

function buildCard(video) {
  const card = make("button", "card");
  card.type = "button";
  card.dataset.videoId = video.id;
  card.title = video.name;

  const frame = make("span", "frame");
  frame.innerHTML = '<svg aria-hidden="true"><use href="#i-play"/></svg>';
  const thumb = make("img", "thumb");
  thumb.alt = "";
  thumb.decoding = "async";
  thumb.addEventListener("load", () => { thumb.classList.add("loaded"); void learnDetails(video, thumb); });
  thumb.addEventListener("error", () => finishThumb(thumb));
  frame.append(thumb);

  const caption = make("span", "caption");
  const facts = make("span", "facts");
  const where = video.folder ? baseName(video.folder) : "";
  const drive = driveOf(video);
  const place = [drive && baseName(drive), where !== state.folder || searchingAll() ? where : ""].filter(Boolean).join(" / ");
  if (place) facts.append(make("span", "where", place));
  facts.append(make("span", "", video.ext.toUpperCase()), make("span", "", fileSize(video.size)));
  caption.append(make("span", "name", cleanName(video.name)), facts);

  card.append(frame, caption);
  card.addEventListener("click", () => void openPlayer(video.id));
  decorate(card, video);
  return card;
}

// Length, progress and "damaged" marks: these change after a card is built.
function decorate(card, video) {
  const frame = card.querySelector(".frame");
  frame.querySelectorAll(".seen, .length, .broken").forEach((el) => el.remove());
  const seen = state.positions[video.id];
  const duration = video.duration || (seen && seen.d);
  if (seen && seen.t > 1 && duration) {
    const bar = make("span", "seen");
    const fill = make("i");
    fill.style.width = `${Math.min(100, (seen.t / duration) * 100)}%`;
    bar.append(fill);
    frame.append(bar);
  }
  if (duration) frame.append(make("span", "length", clock(duration)));
  if (video.broken) frame.append(make("span", "broken", "Damaged file"));
}

function refreshCards(video) {
  const cards = [state.cards.get(video.id), ...[...els.continueRow.children].filter((card) => card.dataset.videoId === video.id)];
  cards.forEach((card) => { if (card) decorate(card, video); });
}

/* -------------------- Thumbnails -------------------- */

function observeThumbs(container) {
  [...container.children].forEach((card) => thumbObserver.observe(card));
}

function onThumbVisible(entries) {
  for (const entry of entries) {
    if (!entry.isIntersecting) continue;
    thumbObserver.unobserve(entry.target);
    thumbQueue.waiting.push(entry.target.querySelector(".thumb"));
  }
  pumpThumbs();
}

function pumpThumbs() {
  while (!thumbQueue.paused && thumbQueue.loading.size < MAX_THUMB_REQUESTS && thumbQueue.waiting.length) {
    const img = thumbQueue.waiting.shift();
    const video = videoById(img.closest(".card").dataset.videoId);
    if (!video || !img.isConnected) continue;
    thumbQueue.loading.add(img);
    img.src = thumbUrl(video);
  }
}

const thumbUrl = (video) => apiUrl("thumb", { path: video.path, v: Math.floor(video.modified || 0) });

function finishThumb(img) {
  thumbQueue.loading.delete(img);
  pumpThumbs();
}

// Learning the length ahead of time also lets playback start without waiting.
async function learnDetails(video, thumb) {
  if (!video.duration && !video.broken) {
    await loadDetails(video).catch(() => {});
    refreshCards(video);
    if (video.duration && filters.sort === "duration" && !filters.length && state.filtered.includes(video)) {
      takeOut(video);
      insertVideo(video);
    }
  }
  finishThumb(thumb);
}

async function loadDetails(video) {
  try {
    const { duration, width, height, direct } = await apiGet("info", { path: video.path });
    Object.assign(video, { duration, width, height, direct, broken: false });
  } catch (error) {
    if (error.status === 422) video.broken = true;
    throw error;
  } finally { saveLibrarySoon(); }
}

function cancelLoadingThumbs() {
  const cancelled = [...thumbQueue.loading].filter((img) => !img.classList.contains("loaded"));
  thumbQueue.loading.clear();
  cancelled.forEach((img) => img.removeAttribute("src"));
  return cancelled;
}

// While the player is open, every connection belongs to the video.
function pauseThumbs() {
  thumbQueue.paused = true;
  thumbQueue.waiting.unshift(...cancelLoadingThumbs());
}

function resumeThumbs() {
  thumbQueue.paused = false;
  pumpThumbs();
  pumpLengths();
}

function resetThumbs() {
  thumbObserver.disconnect();
  cancelLoadingThumbs();
  thumbQueue.waiting = [];
}

/* -------------------- Player -------------------- */

async function openPlayer(id, { fresh = false } = {}) {
  const video = videoById(id);
  if (!video) return;

  savePosition(); // the video being replaced, if any
  const previous = videoById(state.selectedId);
  if (previous) refreshCards(previous);
  releaseSource();
  pauseThumbs();
  const token = ++playback.token;
  state.selectedId = id;
  playback.retried = false;
  playback.lastSavedAt = Date.now();
  const saved = state.positions[id];
  playback.resumeAt = saved && saved.t > 1 ? saved.t : 0;
  // Calling load() during the tap lets iPhones start playing after the wait below.
  player.load();

  els.currentTitle.textContent = cleanName(video.name);
  els.currentTitle.title = video.name;
  describeVideo(video);
  if (!els.playerModal.open) els.playerModal.showModal();
  showMessage("Opening…");
  startDiag();

  if (fresh || !video.direct) {
    try { await loadDetails(video); }
    catch (error) {
      if (token === playback.token) { showMessage(error.message, true); refreshCards(video); }
      return;
    }
    if (token !== playback.token) return;
    describeVideo(video);
  }
  startSource(video, sourceMode(video));
}

// Enhancing changes the picture, so it always needs a conversion.
function sourceMode(video) {
  return canPlayDirectly(video) && !(els.enhanceSelect.value && video.width) ? "direct" : "convert";
}

function changeEnhance() {
  saveJSON(ENHANCE_KEY, els.enhanceSelect.value);
  const video = videoById(state.selectedId);
  if (!video || !playback.mode) return; // still opening: the new choice is picked up when it starts
  playback.token += 1;
  playback.retried = false;
  playback.resumeAt = player.ended ? 0 : playback.resumeAt || player.currentTime;
  startSource(video, sourceMode(video));
}

function canPlayDirectly(video) {
  if (video.convertOnly) return false;
  if (video.direct === "hevc") return player.canPlayType('video/mp4; codecs="hvc1.1.6.L120.90"') !== "";
  return video.direct === "yes";
}

function startSource(video, mode) {
  releaseSource();
  playback.mode = mode;
  els.diagSource.textContent = mode === "direct" ? "Original file"
    : els.enhanceSelect.value ? `Enhanced live (${els.enhanceSelect.value})` : "Converted live";
  if (mode === "direct") {
    player.src = apiUrl("stream", { path: video.path, v: Math.floor(video.modified || 0), as: "mp4" });
    applySpeed();
    play();
  } else {
    showMessage(els.enhanceSelect.value ? "Enhancing…" : "Converting for this device…");
    void startConverted(video);
  }
}

async function startConverted(video) {
  const token = playback.token;
  playback.viewerId = Array.from(crypto.getRandomValues(new Uint8Array(10)), (b) => b.toString(16).padStart(2, "0")).join("");
  const enhance = els.enhanceSelect.value;
  const url = apiUrl(`hls/${playback.viewerId}/index.m3u8`, { path: video.path, start: Math.floor(playback.resumeAt), ...(enhance && { enhance }) });

  // Safari plays this format itself; other browsers need the helper library.
  const native = player.canPlayType("application/vnd.apple.mpegurl") !== "";
  if (native && /apple/i.test(navigator.vendor)) {
    player.src = url;
    applySpeed();
    play();
    return;
  }
  const Hls = await loadHlsLibrary().catch(() => null);
  if (token !== playback.token) return;
  if (!Hls || !Hls.isSupported()) {
    if (native) { player.src = url; applySpeed(); play(); }
    else showMessage("This browser is too old to play converted videos.", true);
    return;
  }
  const hls = new Hls({ startPosition: playback.resumeAt || -1, maxBufferLength: 40, fragLoadPolicy: {
    default: { maxTimeToFirstByteMs: 50000, maxLoadTimeMs: 60000, timeoutRetry: { maxNumRetry: 1, retryDelayMs: 0, maxRetryDelayMs: 0 }, errorRetry: { maxNumRetry: 3, retryDelayMs: 500, maxRetryDelayMs: 4000 } }
  } });
  playback.hls = hls;
  let recovered = false;
  hls.on(Hls.Events.ERROR, (_event, data) => {
    if (!data.fatal || playback.hls !== hls) return;
    if (data.type === Hls.ErrorTypes.MEDIA_ERROR && !recovered) { recovered = true; hls.recoverMediaError(); return; }
    void explainFailure(video);
  });
  hls.loadSource(url);
  hls.attachMedia(player);
  applySpeed();
  play();
}

let hlsLibrary = null;
function loadHlsLibrary() {
  hlsLibrary ||= new Promise((resolve, reject) => {
    const script = document.createElement("script");
    script.src = "./vendor/hls.light.min.js";
    script.onload = () => resolve(window.Hls);
    script.onerror = () => { hlsLibrary = null; reject(new Error("load failed")); };
    document.head.append(script);
  });
  return hlsLibrary;
}

function play() {
  // If the browser refuses to start by itself, clear the message so its play button is visible.
  void player.play().catch((error) => { if (error.name === "NotAllowedError") hideMessage(); });
}

function releaseSource() {
  if (playback.hls) { const old = playback.hls; playback.hls = null; old.destroy(); }
  if (playback.viewerId) {
    fetch(apiUrl(`hls/${playback.viewerId}/stop`), { keepalive: true }).catch(() => {});
    playback.viewerId = "";
  }
  playback.mode = "";
  // Dropping the source stops the download; pausing alone does not.
  if (player.hasAttribute("src")) {
    player.pause();
    player.removeAttribute("src");
    player.load();
  }
}

function onPlayerClosed() {
  savePosition();
  playback.token += 1;
  const video = videoById(state.selectedId);
  state.selectedId = null;
  releaseSource();
  hideMessage();
  stopDiag();
  if (video) refreshCards(video);
  thumbQueue.waiting = thumbQueue.waiting.filter((img) => !els.continueRow.contains(img));
  renderContinue();
  observeThumbs(els.continueRow);
  resumeThumbs();
}

function onPlayerMetadata() {
  const { videoWidth, duration } = player;
  const video = videoById(state.selectedId);
  if (!video) return;
  // Sound without a picture means this browser cannot decode the video part.
  if (playback.mode === "direct" && !videoWidth && video.width) { switchToConversion(video); return; }
  const resumeAt = playback.resumeAt;
  playback.resumeAt = 0;
  const nearEnd = Number.isFinite(duration) && resumeAt > duration - 3;
  if (resumeAt && !nearEnd && Math.abs(player.currentTime - resumeAt) > 2) player.currentTime = resumeAt;
}

function onPlayerError() {
  const video = videoById(state.selectedId);
  if (!player.error || !video || playback.hls || !player.hasAttribute("src")) return;
  if (playback.mode === "direct") {
    if (player.error.code === MediaError.MEDIA_ERR_NETWORK && !playback.retried) {
      playback.retried = true;
      playback.resumeAt ||= player.currentTime;
      startSource(video, "direct");
    } else void convertIfReadable(video);
    return;
  }
  void explainFailure(video);
}

// A missing file or sleeping drive is no reason to convert; the file may be fine once it is back.
async function convertIfReadable(video) {
  const token = playback.token;
  playback.resumeAt ||= player.currentTime;
  try { await apiGet("info", { path: video.path }); }
  catch (error) { if (token === playback.token) showMessage(error.message, true); return; }
  if (token === playback.token && playback.mode === "direct") switchToConversion(video);
}

function switchToConversion(video) {
  video.convertOnly = true;
  playback.resumeAt ||= player.currentTime;
  startSource(video, "convert");
}

// The browser's own error says little; the server knows whether the file or drive is at fault.
async function explainFailure(video) {
  const token = playback.token;
  playback.resumeAt ||= player.currentTime;
  let message = "This part of the video could not be read. The file may be damaged, or its drive may be slow to respond.";
  try { await apiGet("info", { path: video.path }); }
  catch (error) { message = error.message; }
  if (token === playback.token) showMessage(message, true);
}

function retry() {
  const video = videoById(state.selectedId);
  if (!video) return;
  video.convertOnly = false; // whatever went wrong may be over
  const at = playback.resumeAt || player.currentTime;
  if (at > 1) state.positions[video.id] = { t: at, d: video.duration || 0, at: Date.now() };
  void openPlayer(video.id, { fresh: true });
}

function showMessage(text, failed = false) {
  els.stageText.textContent = text;
  els.stageMsg.classList.toggle("failed", failed);
  els.stageMsg.hidden = false;
  player.controls = !failed;
  wakeControls();
}
function hideMessage() {
  els.stageMsg.hidden = true;
  player.controls = !player.classList.contains("idle"); // skipping can end up here too
  armControls();
}

function describeVideo(video) {
  els.currentPath.textContent = video.path;
  els.currentInfo.textContent = [
    video.width ? `${video.width} × ${video.height}` : "", video.ext.toUpperCase(), fileSize(video.size)
  ].filter(Boolean).join(", ");
}

// Resuming matters more than a fast first look, so the stored list makes way when space runs out.
function savePositions() {
  if (saveJSON(POSITION_KEY, state.positions)) return;
  localStorage.removeItem(LIBRARY_KEY);
  saveJSON(POSITION_KEY, state.positions);
}

function savePosition() {
  const { currentTime, duration, readyState, ended } = player;
  // Before the resume seek happens, currentTime is 0 and would erase the saved spot.
  if (!state.selectedId || readyState < 1 || playback.resumeAt) return;
  const finished = ended || (Number.isFinite(duration) && duration - currentTime < 3);
  playback.lastSavedAt = Date.now();
  if (finished) delete state.positions[state.selectedId];
  else if (currentTime > 1) {
    state.positions[state.selectedId] = { t: currentTime, d: Number.isFinite(duration) ? duration : 0, at: Date.now() };
  }
  savePositions();
}

// Another tab saved something: take it over, or this tab would write its older copy back.
function followOtherTabs() {
  window.addEventListener("storage", (event) => {
    if (event.key === POSITION_KEY) {
      state.positions = loadPositions();
      if (!els.playerModal.open) { renderContinue(); observeThumbs(els.continueRow); }
    } else if (event.key === DRIVES_KEY) {
      state.drives = loadDrives();
      renderDrives();
    }
  });
}

// Earlier versions stored a bare number of seconds.
function loadPositions() {
  const saved = loadJSON(POSITION_KEY, {});
  return Object.fromEntries(Object.entries(saved)
    .map(([id, p]) => [id, typeof p === "number" ? { t: p, d: 0, at: 0 } : p])
    .filter(([, p]) => p && p.t > 1));
}

function applySpeed() {
  const rate = Number(els.speedSelect.value) || 1;
  player.defaultPlaybackRate = rate; // loading a new video resets to this
  player.playbackRate = rate;
}

function step(offset) {
  const index = state.filtered.findIndex((v) => v.id === state.selectedId);
  if (index < 0) return;
  void openPlayer(state.filtered[(index + offset + state.filtered.length) % state.filtered.length].id);
}

const canUseStage = () => typeof els.stage.requestFullscreen === "function" && document.fullscreenEnabled !== false;

async function toggleFullscreen() {
  try {
    if (fullscreenElement()) await document.exitFullscreen();
    else if (canUseStage()) await els.stage.requestFullscreen();
    else player.webkitEnterFullscreen(); // iPhones only offer full screen through the video itself
  } catch { /* not ready yet, or refused by the browser */ }
}

function setupFullscreen() {
  els.fullscreenBtn.hidden = !canUseStage() && typeof player.webkitEnterFullscreen !== "function";
  els.fullscreenBtn.addEventListener("click", toggleFullscreen);
}

// A click on the picture pauses or plays; a double-click switches full screen.
function setupPictureClicks() {
  const press = { at: -1000, x: 0, y: 0, playing: false, usable: false };
  document.addEventListener("pointerdown", (event) => {
    if (event.target !== player) return;
    // The second press of a double-click keeps what was noted at the first.
    if (event.timeStamp - press.at > 600) {
      press.playing = !player.paused;
      press.usable = event.pointerType !== "touch" && event.button === 0 && !onControls(event);
    }
    Object.assign(press, { at: event.timeStamp, x: event.clientX, y: event.clientY });
  }, true);

  document.addEventListener("click", (event) => {
    const dragged = Math.hypot(event.clientX - press.x, event.clientY - press.y) > 8;
    if (event.target !== player || !press.usable || dragged || player.readyState < 1) return;
    // Some browsers do this themselves, so only step in when nothing changed.
    const before = player.paused;
    setTimeout(() => { if (player.paused === before) setPlaying(before); });
  }, true);

  document.addEventListener("dblclick", (event) => {
    if (event.target !== player || !press.usable) return;
    event.preventDefault();
    event.stopPropagation(); // the browser would make the bare video full screen
    void toggleFullscreen();
    const { playing } = press;
    setTimeout(() => setPlaying(playing), 60); // the two clicks must not change playback
  }, true);
}

function setPlaying(on) {
  if (on && player.paused) play();
  else if (!on && !player.paused) player.pause();
}

// The browser does not say which of its controls was clicked, so go by where they are.
function onControls(event) {
  if (!player.controls) return false;
  const box = player.getBoundingClientRect();
  const x = event.clientX - box.left;
  const y = event.clientY - box.top;
  if (box.height - y < CONTROL_BAR_HEIGHT) return true;
  return /apple/i.test(navigator.vendor) && y < 70 && (x < 90 || x > box.width - 230); // Safari's corner buttons
}

// In full screen the controls are hidden here after a short rest. Browsers always show their own
// controls when the video itself is full screen, so the frame around it (the stage) is used instead.
// They stay while paused, while a message is showing and while the pointer is held down.
const idle = { timerId: 0, held: false, x: -1, y: -1 };
const fullscreenElement = () => document.fullscreenElement || document.webkitFullscreenElement || null;
const isFullscreen = () => fullscreenElement() === els.stage || fullscreenElement() === player;

function wakeControls() {
  if (player.classList.contains("idle")) {
    player.classList.remove("idle");
    player.controls = !els.stageMsg.classList.contains("failed") || els.stageMsg.hidden;
  }
  armControls();
}

// Restarts the countdown without showing anything.
function armControls() {
  clearTimeout(idle.timerId);
  if (isFullscreen()) idle.timerId = setTimeout(hideControls, CONTROLS_HIDE_MS);
}

function hideControls() {
  if (!isFullscreen() || player.paused || idle.held || !els.stageMsg.hidden) return;
  player.classList.add("idle");
  player.controls = false;
}

function setupIdleControls() {
  const onPointer = (event) => {
    // Hiding the controls can itself send a "move" from a pointer that has not moved.
    if (event.type === "pointermove" && event.screenX === idle.x && event.screenY === idle.y) return;
    idle.x = event.screenX;
    idle.y = event.screenY;
    idle.held = event.type !== "pointercancel" && event.buttons > 0;
    wakeControls();
  };
  ["pointermove", "pointerdown", "pointerup", "pointercancel"].forEach((type) => document.addEventListener(type, onPointer, true));
  document.addEventListener("keydown", (event) => {
    if (/^Arrow/.test(event.key)) return; // skipping with the arrow keys leaves the picture clear
    idle.held = false;
    wakeControls();
  }, true);

  let last = null;
  const onFullscreen = () => {
    const now = fullscreenElement();
    if (now === last) return;
    const before = last;
    last = now;
    idle.held = false;
    wakeControls();
    if (now !== player) return;
    // The browser's own button makes the bare video full screen: move on to the stage, or leave
    // completely when coming back from it.
    if (before === els.stage) void document.exitFullscreen?.().catch(() => {});
    else void els.stage.requestFullscreen?.().catch(() => {});
  };
  ["fullscreenchange", "webkitfullscreenchange"].forEach((type) => document.addEventListener(type, onFullscreen));
  player.addEventListener("play", armControls);
  player.addEventListener("pause", () => { if (!player.seeking) wakeControls(); });
}

function setupPictureInPicture() {
  const standard = Boolean(document.pictureInPictureEnabled) && typeof player.requestPictureInPicture === "function";
  const webkit = typeof player.webkitSupportsPresentationMode === "function"
    && player.webkitSupportsPresentationMode("picture-in-picture");
  els.pipBtn.hidden = !standard && !webkit;
  els.pipBtn.addEventListener("click", async () => {
    try {
      if (standard) {
        if (document.pictureInPictureElement) await document.exitPictureInPicture();
        else await player.requestPictureInPicture();
      } else {
        const active = player.webkitPresentationMode === "picture-in-picture";
        player.webkitSetPresentationMode(active ? "inline" : "picture-in-picture");
      }
    } catch { /* not ready yet, or refused by the browser */ }
  });
}

/* -------------------- Playback details -------------------- */

function toggleDiag() {
  els.diagOverlay.hidden = !els.diagOverlay.hidden;
  els.diagBtn.setAttribute("aria-pressed", String(!els.diagOverlay.hidden));
  syncDiag();
}

function startDiag() {
  diag.interruptions = 0;
  els.diagStalls.textContent = "0";
  els.diagLog.replaceChildren();
  syncDiag();
}

function stopDiag() {
  clearInterval(diag.timerId);
  diag.timerId = 0;
}

// Poll only while the panel can be seen.
function syncDiag() {
  stopDiag();
  if (!els.playerModal.open || els.diagOverlay.hidden) return;
  updateDiag();
  diag.timerId = setInterval(updateDiag, DIAG_INTERVAL_MS);
}

function updateDiag() {
  els.diagState.textContent = player.paused ? "Paused" : player.readyState >= 3 ? "Playing" : "Loading";
  els.diagTime.textContent = `${clock(player.currentTime)} of ${clock(player.duration)}`;
  let ahead = 0;
  for (let i = 0; i < player.buffered.length; i += 1) {
    if (player.currentTime >= player.buffered.start(i) && player.currentTime <= player.buffered.end(i)) {
      ahead = player.buffered.end(i) - player.currentTime;
    }
  }
  els.diagBuffer.textContent = `${ahead.toFixed(1)} s`;
  els.diagRes.textContent = player.videoWidth ? `${player.videoWidth} × ${player.videoHeight}` : "–";
  const quality = typeof player.getVideoPlaybackQuality === "function" ? player.getVideoPlaybackQuality() : null;
  els.diagFrames.textContent = quality ? `${quality.totalVideoFrames} shown, ${quality.droppedVideoFrames} dropped` : "–";
}

function logDiag(event) {
  if (event.type === "waiting" || event.type === "stalled") els.diagStalls.textContent = String(++diag.interruptions);
  els.diagLog.prepend(make("div", "", `${clock(player.currentTime)} ${event.type}`));
  while (els.diagLog.childElementCount > 30) els.diagLog.lastChild.remove();
}

/* -------------------- Adding a drive -------------------- */

async function openPicker() {
  if (!els.browseModal.open) els.browseModal.showModal();
  await loadPicker("/Volumes");
}

async function loadPicker(target) {
  els.pickerList.replaceChildren(make("p", "picker-note", "Loading…"));
  els.pickerOpenBtn.disabled = true;
  try {
    const payload = await apiGet("browse", { root: target });
    state.picker = { path: payload.current, parent: payload.parent };
    state.homePath = payload.home || "";
    els.pickerPathInput.value = payload.current;
    const items = payload.directories.map((dir) => {
      const btn = make("button", "picker-item");
      btn.type = "button";
      btn.innerHTML = '<svg class="i" aria-hidden="true"><use href="#i-folder"/></svg>';
      btn.append(make("span", "", baseName(dir)));
      btn.addEventListener("click", () => void loadPicker(dir));
      const row = make("div", "picker-row");
      row.append(btn, buildAddButton(dir));
      return row;
    });
    els.pickerList.replaceChildren(...(items.length ? items : [make("p", "picker-note", "No folders inside this one.")]));
    els.pickerList.scrollTop = 0;
    els.pickerOpenBtn.disabled = false;
    els.pickerOpenBtn.textContent = `Add ${baseName(payload.current)} and show videos`;
  } catch (error) {
    if (error.code === "EPERM_TCC") {
      els.browseModal.close();
      showBlocked(error.path || target, openPicker);
      return;
    }
    const missing = error.code === "ENOENT";
    els.pickerList.replaceChildren(make("p", "picker-note", missing ? "That folder is not there. Its drive may be disconnected." : error.message));
  }
  els.pickerUpBtn.disabled = !state.picker.parent;
  renderQuickLinks();
}

// Adds without closing the sheet, so several drives can be added in a row.
function buildAddButton(path) {
  const btn = make("button", "btn quiet");
  btn.type = "button";
  const update = () => {
    btn.disabled = state.drives.includes(path);
    btn.textContent = btn.disabled ? "Added" : "Add";
    btn.setAttribute("aria-label", `${btn.textContent} ${baseName(path)}`);
  };
  btn.addEventListener("click", () => {
    addDrive(path);
    if (!state.path) selectDrive(path);
    update();
  });
  update();
  return btn;
}

function renderQuickLinks() {
  const links = [["Drives", "/Volumes"], ["Home", state.homePath], ["Current drive", state.path]].filter(([, path]) => path);
  els.pickerQuicklinks.replaceChildren(...links.map(([label, path]) => {
    const btn = make("button", "btn quiet", label);
    btn.type = "button";
    btn.addEventListener("click", () => void loadPicker(path));
    return btn;
  }));
}

function showBlocked(path, retryAction) {
  state.blocked = retryAction;
  els.permPath.textContent = path || "this folder";
  els.permBanner.hidden = false;
}
function hideBlocked() {
  state.blocked = null;
  els.permBanner.hidden = true;
}

/* -------------------- Events -------------------- */

function setView(view) {
  state.view = view;
  saveJSON(VIEW_KEY, view);
  applyView();
  letters.scrollY = -1;
  trackLetter();
}

function applyView() {
  els.videoContainer.classList.toggle("list", state.view === "list");
  els.gridViewBtn.setAttribute("aria-pressed", String(state.view !== "list"));
  els.listViewBtn.setAttribute("aria-pressed", String(state.view === "list"));
}

function bindEvents() {
  els.scanBtn.addEventListener("click", () => refresh(state.drives));
  els.browseBtn.addEventListener("click", () => void openPicker());
  els.emptyBtn.addEventListener("click", () => { if (state.videos.length || state.others.size) clearFilters(); else void openPicker(); });
  els.searchInput.addEventListener("input", debounce(() => refilter(), 120));
  setupFilters();
  els.allDrivesBtn.addEventListener("click", () => setSearchAll(!state.searchAll));
  els.gridViewBtn.addEventListener("click", () => setView("grid"));
  els.listViewBtn.addEventListener("click", () => setView("list"));
  els.undoRemoveBtn.addEventListener("click", undoRemoval);
  window.addEventListener("hashchange", showPage);
  els.storageRefreshBtn.addEventListener("click", () => void loadStorage());
  els.dupSureBtn.addEventListener("click", () => showDuplicateKind(false));
  els.dupMaybeBtn.addEventListener("click", () => showDuplicateKind(true));
  els.addedOnlyBtn.addEventListener("click", () => setAddedOnly(!pages.addedOnly));
  els.cleanBtn.addEventListener("click", () => { els.cleanResult.textContent = ""; els.cleanModal.showModal(); });
  els.cleanRunBtn.addEventListener("click", () => void cleanUp());
  els.cleanModal.addEventListener("click", (event) => {
    if (event.target === els.cleanModal || event.target.closest("[data-close]")) els.cleanModal.close();
  });
  els.permRetryBtn.addEventListener("click", () => { const action = state.blocked; hideBlocked(); if (action) void action(); });
  els.permDismissBtn.addEventListener("click", hideBlocked);

  els.browseModal.addEventListener("click", (event) => {
    if (event.target === els.browseModal || event.target.closest("[data-close]")) els.browseModal.close();
  });
  els.pickerUpBtn.addEventListener("click", () => { if (state.picker.parent) void loadPicker(state.picker.parent); });
  els.pickerPathForm.addEventListener("submit", (event) => {
    event.preventDefault();
    if (els.pickerPathInput.value.trim()) void loadPicker(els.pickerPathInput.value.trim());
  });
  els.pickerOpenBtn.addEventListener("click", () => {
    els.browseModal.close();
    addDrive(state.picker.path);
    selectDrive(state.picker.path);
  });

  els.closePlayerBtn.addEventListener("click", () => els.playerModal.close());
  els.playerModal.addEventListener("close", onPlayerClosed); // also runs for the Escape key
  els.prevBtn.addEventListener("click", () => step(-1));
  els.nextBtn.addEventListener("click", () => step(1));
  els.retryBtn.addEventListener("click", retry);
  els.speedSelect.addEventListener("change", applySpeed);
  els.clearContinueBtn.addEventListener("click", clearContinue);
  els.enhanceSelect.addEventListener("change", changeEnhance);
  els.diagBtn.addEventListener("click", toggleDiag);
  setupLetters();
  setupPictureInPicture();
  setupFullscreen();
  setupPictureClicks();
  setupIdleControls();
  followOtherTabs();

  player.addEventListener("loadedmetadata", onPlayerMetadata);
  player.addEventListener("error", onPlayerError);
  player.addEventListener("playing", hideMessage);
  player.addEventListener("loadeddata", () => { if (player.paused) hideMessage(); });
  player.addEventListener("timeupdate", () => { if (Date.now() - playback.lastSavedAt >= POSITION_SAVE_MS) savePosition(); });
  player.addEventListener("pause", savePosition);
  player.addEventListener("ended", savePosition);
  ["waiting", "stalled", "playing", "pause", "seeking", "error", "ended"].forEach((name) => player.addEventListener(name, logDiag));

  // Phones can discard a background tab without warning.
  window.addEventListener("pagehide", () => { savePosition(); finishRemoval(true); });
  document.addEventListener("visibilitychange", () => { if (document.visibilityState === "hidden") savePosition(); });
  document.addEventListener("keydown", onKey, true); // before the browser's own video keys
}

function skip(seconds) {
  if (player.readyState < 1) return;
  const end = Number.isFinite(player.duration) ? player.duration : Infinity;
  player.currentTime = Math.max(0, Math.min(end, player.currentTime + seconds));
}

function onKey(event) {
  if (event.metaKey || event.ctrlKey || event.altKey) return;
  const typing = event.target.matches("input, select");
  if (!els.playerModal.open) {
    if (event.key === "/" && !typing && !document.querySelector("dialog[open]")) { event.preventDefault(); showVideos(); els.searchInput.focus(); }
    return;
  }
  if (typing) return;
  const onButton = event.target.closest("button");
  const actions = {
    " ": () => (player.paused ? play() : player.pause()),
    k: () => (player.paused ? play() : player.pause()),
    arrowright: () => skip(5),
    arrowleft: () => skip(-5),
    arrowup: () => skip(10),
    arrowdown: () => skip(-10),
    f: () => els.fullscreenBtn.click(),
    n: () => step(1),
    p: () => step(-1),
    d: toggleDiag
  };
  const action = actions[event.key.toLowerCase()];
  if (!action || (event.key === " " && onButton)) return; // Space presses a focused button
  event.preventDefault();
  event.stopPropagation();
  action();
}

/* -------------------- Helpers -------------------- */

function make(tag, className = "", text) {
  const el = document.createElement(tag);
  if (className) el.className = className;
  if (text !== undefined) el.textContent = text;
  return el;
}

function baseName(path) {
  return String(path).split("/").filter(Boolean).pop() || "/";
}

// "Some.Film.2019.1080p.mkv" reads better as "Some Film 2019 1080p".
function cleanName(name) {
  const base = name.replace(/\.[^.]+$/, "");
  return (base.includes(" ") ? base : base.replace(/[._]+/g, " ")).trim() || name;
}

const plural = (count, word) => `${count.toLocaleString()} ${word}${count === 1 ? "" : "s"}`;

function fileSize(size) {
  if (!Number.isFinite(size)) return "";
  const units = ["B", "KB", "MB", "GB", "TB"];
  let value = size;
  let i = 0;
  while (value >= 1000 && i < units.length - 1) { value /= 1000; i += 1; }
  return `${value.toFixed(value >= 10 || i === 0 ? 0 : 1)} ${units[i]}`;
}

function clock(seconds) {
  if (!Number.isFinite(seconds)) return "–";
  const total = Math.max(0, Math.round(seconds));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = String(total % 60).padStart(2, "0");
  return h ? `${h}:${String(m).padStart(2, "0")}:${s}` : `${m}:${s}`;
}

function debounce(fn, delay) {
  let timer = null;
  return (...args) => { clearTimeout(timer); timer = setTimeout(() => fn(...args), delay); };
}

function saveJSON(key, value) {
  try { localStorage.setItem(key, JSON.stringify(value)); return true; }
  catch { return false; }
}

function loadJSON(key, fallback) {
  try { return JSON.parse(localStorage.getItem(key)) ?? fallback; }
  catch { return fallback; }
}

bootstrap();
