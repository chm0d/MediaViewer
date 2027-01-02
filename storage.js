// Lists the connected drives and how full they are, from what `mount`, `df` and macOS' `diskutil` report.
const path = require("path");
const { execFile } = require("child_process");

const FORMATS = {
  apfs: "APFS", hfs: "Mac OS Extended", ntfs: "NTFS", exfat: "ExFAT", msdos: "FAT", smbfs: "SMB", afpfs: "AFP", nfs: "NFS"
};
const NETWORK = new Set(["smbfs", "afpfs", "nfs", "nfs4", "webdav", "cifs"]);
const LOW_SHARE = 0.1;

const details = new Map(); // by device and folder; reading them can take seconds, so only once
let reading = null;

// Output of a command, or nothing if it fails or takes too long.
function run(command, args, timeout) {
  return new Promise((resolve) => {
    execFile(command, args, { timeout, killSignal: "SIGKILL", maxBuffer: 4 * 1024 * 1024 }, (error, stdout) => resolve(error ? "" : stdout));
  });
}

// The startup disk and what is in /Volumes. A container has no startup disk worth showing.
function parseMounts(text, inContainer = false) {
  const drives = [];
  for (const line of text.split("\n")) {
    const match = /^(.+?) on (\/.*?)(?: type (\S+))? \(([^()]*)\)$/.exec(line);
    if (!match) continue;
    const [, device, rawPath, type, options] = match;
    const folder = rawPath.replace(/\\040/g, " "); // how Linux writes a space
    const flags = options.split(",").map((flag) => flag.trim());
    const kind = type || flags[0];
    const wanted = folder.startsWith("/Volumes/") || (inContainer ? folder === "/Volumes" : folder === "/" || /^\/(mnt|media)\//.test(folder));
    if (!wanted) continue;
    const format = FORMATS[kind] || kind;
    const disk = /^\/dev\/(disk\d+)s/.exec(device);
    drives.push({
      name: folder === "/" ? "Startup disk" : path.basename(folder),
      path: folder,
      device: device.replace("/dev/", ""),
      format,
      // macOS seals its own part of the startup disk; your files can be written.
      readOnly: folder !== "/" && (flags.includes("read-only") || flags.includes("ro")),
      network: NETWORK.has(kind),
      pool: disk && format === "APFS" ? disk[1] : device // APFS volumes in one pool share their free space
    });
  }
  return drives;
}

async function addSpace(drive) {
  const lines = (await run("df", ["-kP", drive.path], 8_000)).trim().split("\n");
  const match = lines.length > 1 && /\s(\d+)\s+(\d+)\s+(-?\d+)\s+\d+%\s/.exec(lines[lines.length - 1]);
  drive.total = match ? Number(match[1]) * 1024 : 0;
  drive.free = match ? Math.max(0, Number(match[3])) * 1024 : 0;
  drive.answered = drive.total > 0; // a stuck drive does not say in time
  drive.low = drive.answered && !drive.readOnly && drive.free < drive.total * LOW_SHARE;
}

const keyOf = (drive) => `${drive.device}:${drive.path}`;

async function readDetails(drive) {
  const text = await run("diskutil", ["info", "-plist", drive.path], 40_000);
  const value = (name) => (new RegExp(`<key>${name}</key>\\s*<(?:string>([^<]*)<|(true|false)/>)`).exec(text) || []).slice(1).find((v) => v !== undefined);
  details.set(keyOf(drive), {
    bus: value("BusProtocol") || "", internal: value("Internal") === "true", ssd: value("SolidState") === "true",
    encrypted: value("Encryption") === "true", health: value("SMARTStatus") || ""
  });
}

function addDetails(drive) {
  const known = details.get(keyOf(drive));
  const { bus = "", internal, ssd, encrypted = false, health = "" } = known || {};
  const where = internal ? "Internal" : bus;
  drive.connection = drive.network ? "Network" : bus ? `${where}${ssd ? " SSD" : ""}` : "";
  drive.diskImage = bus === "Disk Image";
  drive.encrypted = encrypted;
  drive.health = health === "Not Supported" ? "" : health;
  return Boolean(known) || drive.network;
}

// Space is known at once. How a drive is connected takes longer, so that is only waited for when asked.
async function listDrives(waitForDetails = false) {
  const drives = parseMounts(await run("mount", [], 8_000), Boolean(process.env.IN_CONTAINER));
  await Promise.all(drives.map(addSpace));
  if (process.platform === "darwin" && waitForDetails) {
    while (reading) await reading; // somebody else is asking already
    const missing = drives.filter((drive) => !drive.network && !details.has(keyOf(drive)));
    reading = Promise.all(missing.map(readDetails)).finally(() => { reading = null; });
    await reading;
  }
  const connected = new Set(drives.map(keyOf));
  for (const key of details.keys()) if (!connected.has(key)) details.delete(key); // another drive may get that place

  const known = drives.map(addDetails).every(Boolean);
  for (const drive of drives) drive.sharesWith = drives.filter((other) => other !== drive && other.pool === drive.pool).map((other) => other.name);
  const names = new Intl.Collator("en", { numeric: true });
  drives.sort((a, b) => a.diskImage - b.diskImage || (b.path === "/") - (a.path === "/") || names.compare(a.name, b.name));
  // Real drives only, counting shared space once.
  const pools = [...new Map(drives.filter((drive) => !drive.diskImage).map((drive) => [drive.pool, drive])).values()];
  const sum = (field) => pools.reduce((total, drive) => total + drive[field], 0);
  return { drives, total: sum("total"), free: sum("free"), complete: process.platform !== "darwin" || waitForDetails || known };
}

module.exports = { listDrives, parseMounts };
