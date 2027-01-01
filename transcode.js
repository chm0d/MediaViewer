// Finds out what is inside a video file and, when a browser cannot play it,
// converts it to H.264/AAC while it is being watched (HLS, pieces of 1 or 2 seconds).
const fs = require("fs");
const fsp = require("fs/promises");
const os = require("os");
const path = require("path");
const crypto = require("crypto");
const { spawn, execFile } = require("child_process");

const FFMPEG_BIN = process.env.FFMPEG_BIN || "ffmpeg";
const FFPROBE_BIN = process.env.FFPROBE_BIN || "ffprobe";
// Playback starts after the first piece, so keep pieces short; enhancing takes longer, so even shorter.
const pieceSeconds = (enhance) => (enhance ? 1 : 2);
const MAX_CONVERSIONS = Number(process.env.MAX_CONVERSIONS || 3);
// These four are in seconds of video.
const PAUSE_AHEAD = 80;      // ready ahead of the viewer before FFmpeg is paused
const RESUME_AHEAD = 48;
const waitAhead = (enhance) => (enhance ? 3 : 12); // further ahead than this, restarting is quicker than waiting
const KEEP_BEHIND = 240;
const IDLE_STOP_MS = 90_000;
const IDLE_DELETE_MS = 30 * 60_000;
const SEGMENT_TIMEOUT_MS = 45_000;
const INFO_TIMEOUT_MS = 60_000;     // after this the viewer is told to come back later
const MEASURE_TIMEOUT_MS = 30 * 60_000;
const INFO_VERSION = 1;

const ENHANCER_SOURCE = path.join(__dirname, "enhance.m");
const ENHANCER_MODELS = path.join(__dirname, "models");
const MAX_ENHANCER_PIXELS = 1280 * 720 * 32; // per second; beyond this it cannot keep up with playback

const isMac = process.platform === "darwin"; // elsewhere, and in a container, Apple's hardware is out of reach
const binDir = path.join(os.homedir(), ".cache", "velocity-bin");
let enhancer = ""; // the compiled AI upscaler, once it has proved to work here
const infoDir = path.join(os.homedir(), ".cache", "velocity-info");
const workDir = path.join(os.tmpdir(), `velocity-hls-${process.env.PORT || 3000}`);
const infoJobs = new Map();
const sessions = new Map();

fs.mkdirSync(infoDir, { recursive: true });

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const exists = (file) => fsp.access(file).then(() => true, () => false);

/* -------------------- What is in the file -------------------- */

class MediaError extends Error {}

function run(bin, args, timeout) {
  return new Promise((resolve, reject) => {
    execFile(bin, args, { timeout, maxBuffer: 8 * 1024 * 1024 }, (error, stdout, stderr) => {
      if (error) { error.stderr = stderr; reject(error); }
      else resolve({ stdout, stderr });
    });
  });
}

function explainProbeFailure(error) {
  const detail = String(error.stderr || error.message);
  if (error.code === "ENOENT") return new Error("FFprobe is not installed on the server.");
  if (error.killed) return new Error("The drive took too long to read this file. Try again.");
  if (/moov atom not found/.test(detail)) {
    return new MediaError("This file is incomplete: the index a player needs is missing. It was probably cut off while being copied or downloaded.");
  }
  if (/Invalid data found|End of file|EBML header/.test(detail)) {
    return new MediaError("This file is damaged or is not really a video.");
  }
  return new Error("The server could not read this file.");
}

function frameRate(stream) {
  const parse = (value) => {
    const [a, b] = String(value || "").split("/").map(Number);
    return b ? a / b : 0;
  };
  const average = parse(stream.avg_frame_rate);
  const nominal = parse(stream.r_frame_rate);
  // Some WMV files report 1000 fps; ignore impossible values.
  const rate = [average, nominal].find((value) => value >= 5 && value <= 121) || 30;
  return rate > 60 ? rate / 2 : rate;
}

// A few files do not state their length, so read through them once to measure it.
async function measureDuration(file) {
  try {
    const { stderr } = await run(FFMPEG_BIN, ["-nostdin", "-hide_banner", "-i", file, "-c", "copy", "-f", "null", "-"], MEASURE_TIMEOUT_MS);
    const times = [...stderr.matchAll(/time=(\d+):(\d+):(\d+(?:\.\d+)?)/g)];
    const last = times[times.length - 1];
    return last ? Number(last[1]) * 3600 + Number(last[2]) * 60 + Number(last[3]) : 0;
  } catch (error) {
    if (error.killed) throw explainProbeFailure(error); // slow is not the same as damaged
    return 0;
  }
}

async function probe(file) {
  let data;
  try {
    const { stdout } = await run(FFPROBE_BIN, [
      "-v", "error", "-print_format", "json", "-show_format", "-show_streams", "-i", file
    ], 30_000);
    data = JSON.parse(stdout);
  } catch (error) { throw explainProbeFailure(error); }

  const streams = data.streams || [];
  const pick = (type) => {
    const usable = streams.filter((s) => s.codec_type === type && s.codec_name && s.codec_name !== "unknown"
      && !(s.disposition && s.disposition.attached_pic) && (type !== "video" || s.width > 0));
    return usable.find((s) => s.disposition && s.disposition.default) || usable[0] || null;
  };
  const video = pick("video");
  const audio = pick("audio");
  if (!video && !audio) throw new MediaError("There is no picture or sound in this file.");

  let duration = Number(data.format && data.format.duration) || 0;
  if (duration <= 0) duration = await measureDuration(file);
  if (duration <= 0) throw new MediaError("This file has no playable length.");

  const rotation = Math.abs(Number(((video && video.side_data_list) || []).map((d) => d.rotation).find(Boolean)) || 0);
  const turned = rotation % 180 === 90;
  const mp4Family = /\bmp4\b/.test((data.format && data.format.format_name) || "");
  const audioOk = !audio || audio.codec_name === "aac" || audio.codec_name === "mp3";
  const h264Ok = video && video.codec_name === "h264" && /^avc[13]$/.test(video.codec_tag_string)
    && /^yuvj?420p$/.test(video.pix_fmt);
  const hevcOk = video && video.codec_name === "hevc" && video.codec_tag_string === "hvc1";

  return {
    duration,
    width: video ? (turned ? video.height : video.width) : 0,
    height: video ? (turned ? video.width : video.height) : 0,
    videoCodec: video ? video.codec_name : "",
    audioCodec: audio ? audio.codec_name : "",
    // "yes": any browser. "hevc": only browsers that say they can play HEVC. "no": convert.
    direct: mp4Family && audioOk && h264Ok ? "yes" : mp4Family && audioOk && hevcOk ? "hevc" : "no",
    videoIndex: video ? video.index : -1,
    audioIndex: audio ? audio.index : -1,
    fps: video ? frameRate(video) : 0,
    interlaced: Boolean(video && /^(tt|bb|tb|bt)$/.test(video.field_order || "")),
    hdr: Boolean(video && /^(smpte2084|arib-std-b67)$/.test(video.color_transfer || ""))
  };
}

const fileKey = (file, stat) =>
  crypto.createHash("sha1").update(`${INFO_VERSION}:${file}:${stat.size}:${stat.mtimeMs}`).digest("hex");

async function saveInfo(key, info) {
  const cacheFile = path.join(infoDir, `${key}.json`);
  const tmp = `${cacheFile}.${process.pid}.tmp`;
  await fsp.writeFile(tmp, JSON.stringify(info)).then(() => fsp.rename(tmp, cacheFile)).catch(() => {});
}

function getInfo(file, stat) {
  const key = fileKey(file, stat);
  if (!infoJobs.has(key)) {
    const cacheFile = path.join(infoDir, `${key}.json`);
    const job = (async () => {
      try { return JSON.parse(await fsp.readFile(cacheFile, "utf8")); } catch { /* not cached yet */ }
      const info = await probe(file);
      await saveInfo(key, info);
      return info;
    })().finally(() => infoJobs.delete(key));
    job.catch(() => {}); // it may fail after everybody has stopped waiting
    infoJobs.set(key, job);
  }
  // Measuring a huge file goes on in the background, and the next request picks up the answer.
  let timer;
  const patience = new Promise((resolve, reject) => {
    timer = setTimeout(() => reject(new Error("This large file does not say how long it is, so it is being measured. Try again in a few minutes.")), INFO_TIMEOUT_MS);
  });
  return Promise.race([infoJobs.get(key), patience]).finally(() => clearTimeout(timer));
}

// Adds what is already known about each video, so the page need not ask one by one.
async function addKnownInfo(videos) {
  let next = 0;
  await Promise.all(Array.from({ length: 16 }, async () => {
    while (next < videos.length) {
      const video = videos[next];
      next += 1;
      const key = fileKey(video.path, { size: video.size, mtimeMs: video.modified });
      try {
        const { duration, width, height, direct } = JSON.parse(await fsp.readFile(path.join(infoDir, `${key}.json`), "utf8"));
        Object.assign(video, { duration, width, height, direct });
      } catch { /* not looked at yet */ }
    }
  }));
}

/* -------------------- Playlist -------------------- */

const segmentCount = (info, enhance) => Math.max(1, Math.ceil(info.duration / pieceSeconds(enhance) - 0.02));

function playlist(info, enhance, segmentUrl, startAt = 0) {
  const count = segmentCount(info, enhance);
  const seconds = pieceSeconds(enhance);
  const lines = ["#EXTM3U", "#EXT-X-VERSION:3", `#EXT-X-TARGETDURATION:${seconds + 1}`,
    "#EXT-X-MEDIA-SEQUENCE:0", "#EXT-X-PLAYLIST-TYPE:VOD", "#EXT-X-INDEPENDENT-SEGMENTS"];
  if (startAt > 0 && startAt < info.duration - 3) lines.push(`#EXT-X-START:TIME-OFFSET=${startAt},PRECISE=YES`);
  for (let i = 0; i < count; i += 1) {
    const length = i < count - 1 ? seconds : info.duration - i * seconds;
    lines.push(`#EXTINF:${Math.max(0.1, length).toFixed(3)},`, segmentUrl(i));
  }
  lines.push("#EXT-X-ENDLIST", "");
  return lines.join("\n");
}

/* -------------------- Interlacing -------------------- */

// Many old files hold interlaced video without saying so, which shows as horizontal lines on
// anything that moves. Measure a few short samples instead of trusting the label.
const interlaceJobs = new Map();

async function sampleInterlacing(file, info, at) {
  const { stderr } = await run(FFMPEG_BIN, ["-nostdin", "-hide_banner", "-ss", at.toFixed(2), "-i", file,
    "-map", `0:${info.videoIndex}`, "-frames:v", "100", "-vf", "idet", "-f", "null", "-"], 8_000);
  const totals = [...stderr.matchAll(/Multi frame detection: TFF:\s*(\d+) BFF:\s*(\d+) Progressive:\s*(\d+)/g)].pop();
  return totals ? totals.slice(1).map(Number) : [0, 0, 0];
}

const labelledFilter = (info) => (info.interlaced ? "bwdif=mode=send_frame:deint=interlaced" : "");

// Null when it cannot tell.
async function measureInterlacing(file, info) {
  const labelled = labelledFilter(info);
  // Shorter pictures have lost their separate lines already; HDR and 4K are never interlaced.
  if (info.videoIndex < 0 || info.hdr || info.height < 400 || info.height > 1088) return labelled;
  const samples = await Promise.all([0.15, 0.45, 0.75].map((part) =>
    sampleInterlacing(file, info, info.duration * part).catch(() => [0, 0, 0])));
  const [top, bottom, progressive] = [0, 1, 2].map((i) => samples.reduce((sum, sample) => sum + sample[i], 0));
  const judged = top + bottom + progressive;
  if (judged < 30) return null; // too little to go by
  const share = (top + bottom) / judged;
  if (share >= 0.6) return `bwdif=mode=send_frame:parity=${top >= bottom ? "tff" : "bff"}:deint=all`;
  if (share >= 0.1) return "idet,bwdif=mode=send_frame:deint=interlaced"; // mixed: treat only the frames that need it
  return labelled;
}

function deinterlaceFilter(file, stat, info) {
  if (typeof info.deinterlace === "string") return info.deinterlace;
  const key = fileKey(file, stat);
  if (!interlaceJobs.has(key)) {
    interlaceJobs.set(key, (async () => {
      const filter = await measureInterlacing(file, info);
      if (filter === null) return labelledFilter(info);
      await saveInfo(key, { ...info, deinterlace: filter }); // so the next start does not wait for this
      return filter;
    })().finally(() => interlaceJobs.delete(key)));
  }
  return interlaceJobs.get(key);
}

/* -------------------- Enhancement -------------------- */

const debandFilter = (threshold) => `deband=1thr=${threshold}:2thr=${threshold}:3thr=${threshold}:range=16`;
const ENHANCE = {
  light: { ai: { clean: "deblock=filter=strong:block=8,hqdn3d=1.5:1.5:4:4", noise: 0.2, sharpen: 0.4 }, deblock: "deblock=filter=weak:block=8", denoise: "hqdn3d=1.5:1.5:4:4", finish: ["cas=0.35", debandFilter(0.01)] },
  strong: { ai: { clean: "deblock=filter=strong:block=8,hqdn3d=6:5:6:6,eq=contrast=1.03:saturation=1.08", noise: 0.4, sharpen: 0.9 }, deblock: "deblock=filter=strong:block=8", denoise: "hqdn3d=3:2.5:6:5", finish: ["cas=0.65", debandFilter(0.015), "eq=contrast=1.03:saturation=1.08"] }
};
const enhanceLevel = (value) => (Object.hasOwn(ENHANCE, value) ? value : "");

// Enlarge to fit 1920x1080 (or 1080x1920), at most 3 times; never shrink.
const UPSCALE_FACTOR = "max(1,min(3,min(1920/max(iw,ih),1080/min(iw,ih))))";
const UPSCALE_SIZE = `w='trunc(iw*${UPSCALE_FACTOR}/2)*2':h='trunc(ih*${UPSCALE_FACTOR}/2)*2'`;
const cpuUpscale = `scale=${UPSCALE_SIZE}:flags=lanczos`;
// Apple's hardware scaler. The picture is cleaned and sharpened first, while it is still small,
// which takes about a quarter of the processor time of doing it at full size.
const hardwareUpscale = ["format=nv12", "hwupload", `scale_vt=${UPSCALE_SIZE}`];
const needsUpscale = (info) => Math.min(1920 / Math.max(info.width, info.height), 1080 / Math.min(info.width, info.height)) > 1;

/* -------------------- AI upscaler -------------------- */

// enhance.m is compiled once, in the background, and tried on a real frame. Until then, and on
// Macs where it does not work, Enhance uses the simpler methods.
async function buildEnhancer() {
  let tmp = "";
  try {
    const packages = (await fsp.readdir(ENHANCER_MODELS).catch(() => [])).filter((name) => name.endsWith(".mlpackage"));
    const hash = crypto.createHash("sha1").update(await fsp.readFile(ENHANCER_SOURCE));
    for (const each of packages) {
      const data = path.join(ENHANCER_MODELS, each, "Data/com.apple.CoreML");
      hash.update(each).update(await fsp.readFile(path.join(data, "model.mlmodel"))).update(await fsp.readFile(path.join(data, "weights/weight.bin")));
    }
    const name = `enhance-${hash.digest("hex").slice(0, 12)}`;
    const dir = path.join(binDir, name); // the program and its compiled models
    tmp = `${dir}.${process.pid}`;
    const program = path.join(dir, "enhance");
    if (!await exists(program)) {
      await fsp.mkdir(tmp, { recursive: true });
      await run("clang", ["-O2", "-fobjc-arc", "-mmacosx-version-min=26.0",
        ...["Foundation", "VideoToolbox", "CoreVideo", "CoreMedia", "Metal", "CoreML"].flatMap((f) => ["-framework", f]),
        ENHANCER_SOURCE, "-o", path.join(tmp, "enhance")], 60_000);
      for (const each of packages) {
        await run(path.join(tmp, "enhance"), ["compile", path.join(ENHANCER_MODELS, each), path.join(tmp, each.replace(".mlpackage", ".mlmodelc"))], 60_000);
      }
      await fsp.rename(tmp, dir);
      for (const old of await fsp.readdir(binDir)) {
        if (/^enhance-/.test(old) && old !== name) await fsp.rm(path.join(binDir, old), { recursive: true, force: true });
      }
    }
    await run(program, ["prepare", dir], 120_000);
    await run("/bin/bash", ["-o", "pipefail", "-c", pipeline([
      [FFMPEG_BIN, "-v", "error", "-f", "lavfi", "-i", "testsrc=s=640x480:r=30", "-frames:v", "4", "-pix_fmt", "yuv420p", "-f", "yuv4mpegpipe", "-"],
      [program, "0.4", "0.5", dir],
      [FFMPEG_BIN, "-v", "error", "-xerror", "-f", "yuv4mpegpipe", "-i", "-", "-frames:v", "4", "-f", "null", "-"]
    ])], 30_000);
    enhancer = program;
    console.log(`AI enhancement is available${packages.length ? "" : " (without the networks in models/)"}.`);
  } catch (error) {
    if (tmp) await fsp.rm(tmp, { recursive: true, force: true }).catch(() => {});
    console.log(`AI enhancement is not available, using the simpler method: ${String(error.stderr || error.message).trim().slice(-300)}`);
  }
}

const quoted = (word) => `'${String(word).replaceAll("'", "'\\''")}'`;
const pipeline = (commands) => commands.map((words) => words.map(quoted).join(" ")).join(" | ");

/* -------------------- Conversion -------------------- */

// Tried in order; the next one is used when a method produces nothing for a file.
function methodsFor(info, enhance) {
  if (info.videoIndex < 0) return ["audio"];
  if (!isMac) return info.hdr ? ["hdr-software", "software"] : ["software"];
  if (enhance && !info.hdr && needsUpscale(info)) {
    const ai = enhancer && info.width * info.height * info.fps <= MAX_ENHANCER_PIXELS;
    return [...(ai ? ["ai"] : []), "hardware-upscale", "hardware", "software"];
  }
  return info.hdr ? ["hdr", "hardware", "software"] : ["hardware", "software"];
}

function conversionArgs(session, startSegment) {
  const { file, info, dir, seconds } = session;
  const enhance = ENHANCE[session.enhance];
  const method = session.methods[session.methodIndex];
  const start = startSegment * seconds;
  const quiet = ["-nostdin", "-hide_banner", "-loglevel", "error", "-max_error_rate", "1"];
  const source = ["-fflags", "+genpts+discardcorrupt", "-err_detect", "ignore_err", ...(start > 0 ? ["-ss", String(start)] : []), "-i", file];
  const length = ["-t", Math.max(0.1, info.duration - start).toFixed(3)];
  const ai = method === "ai";
  let reader = null; // the AI upscaler sits between two FFmpegs: this one decodes, the main one encodes
  const args = [...quiet];
  if (method === "hardware-upscale") args.push("-init_hw_device", "videotoolbox=vt", "-filter_hw_device", "vt");
  // Frames pass through normal memory once, because FFmpeg cannot turn rotated phone videos upright on the chip.
  if (method === "hdr") args.push("-init_hw_device", "videotoolbox=vt", "-filter_hw_device", "vt", "-hwaccel", "videotoolbox");
  if (ai) args.push("-f", "yuv4mpegpipe", "-thread_queue_size", "32", "-i", "pipe:0", ...(info.audioIndex >= 0 ? source : []));
  else args.push(...source);

  if (info.videoIndex >= 0) {
    const filters = [];
    if (method === "hdr") {
      filters.push("format=p010le", "hwupload", "scale_vt=color_matrix=bt709:color_primaries=bt709:color_transfer=bt709", "hwdownload", "format=p010le");
    }
    if (method === "hdr-software") {
      filters.push("scale=w='min(1920,iw)':h='min(1920,ih)':force_original_aspect_ratio=decrease:force_divisible_by=2",
        "zscale=t=linear:npl=100,format=gbrpf32le,zscale=p=bt709,tonemap=hable:desat=0,zscale=t=bt709:m=bt709:r=tv,format=yuv420p");
    }
    if (session.deinterlace) filters.push(session.deinterlace);
    // Compression blocks line up with the original pixels, so smooth them before any resizing.
    if (enhance && !ai && info.width * info.height <= 1920 * 1088) filters.push(enhance.deblock);
    filters.push(
      `fps=fps=${info.fps.toFixed(4)}:start_time=0`, // steady frames, so every piece starts on time
      "scale=w='max(16,trunc(iw*if(sar,sar,1)/2)*2)':h='max(16,trunc(ih/2)*2)'", "setsar=1",
      "scale=w='min(1920,iw)':h='min(1920,ih)':force_original_aspect_ratio=decrease:force_divisible_by=2",
      ...(ai ? [enhance.ai.clean, "scale=out_color_matrix=bt709:out_range=tv"] : enhance ? [enhance.denoise, ...(method === "hardware-upscale" ? [] : [cpuUpscale, "setsar=1"]), ...enhance.finish] : []),
      "tpad=stop=-1:stop_mode=clone", // cover the full length even if the picture ends early
      ...(method === "hardware-upscale" ? hardwareUpscale : ["format=yuv420p"])
    );
    const pixels = enhance ? 1920 * 1080 : Math.min(info.width * info.height, 1920 * 1080);
    const mbps = Math.min(10, Math.max(2, 1 + (pixels / 1e6) * 3.6 * Math.max(1, info.fps / 30)))
      * (enhance ? 1.15 : 1); // shorter pieces have more key frames, which take more room
    if (ai) {
      reader = [...quiet, ...source, "-map", `0:${info.videoIndex}`, "-vf", filters.join(","), "-an", "-sn", "-dn", ...length,
        "-fps_mode", "passthrough", "-f", "yuv4mpegpipe", "pipe:1"];
      // The pipe does not carry the colour standard, so state it again.
      args.push("-map", "0:v", "-vf", "setparams=range=tv:color_primaries=bt709:color_trc=bt709:colorspace=bt709",
        "-shortest", "-shortest_buf_duration", "0.5"); // the default holds back 10 s of picture, stalling the start
    } else args.push("-map", `0:${info.videoIndex}`, "-vf", filters.join(","));
    if (/software$/.test(method)) args.push("-c:v", "libx264", "-preset", "veryfast", "-sc_threshold", "0", "-bf", "0");
    else args.push("-c:v", "h264_videotoolbox", "-allow_sw", "1", "-a53cc", "0"); // embedded captions crash this encoder
    args.push(
      "-profile:v", "high", "-b:v", `${mbps.toFixed(1)}M`, "-maxrate", `${(mbps * 1.5).toFixed(1)}M`, "-bufsize", `${(mbps * 2).toFixed(1)}M`,
      "-g", "100000", "-force_key_frames", `expr:gte(t,n_forced*${seconds})`,
      "-color_primaries", "bt709", "-color_trc", "bt709", "-colorspace", "bt709"
    );
  }
  if (info.audioIndex >= 0) {
    args.push("-map", `${ai ? 1 : 0}:${info.audioIndex}`, "-af", "aresample=48000:async=1:first_pts=0,apad", "-ac", "2", "-c:a", "aac", "-b:a", "160k");
  }

  args.push(
    "-sn", "-dn", "-map_metadata", "-1", "-map_chapters", "-1",
    ...length,
    "-output_ts_offset", String(start), "-muxdelay", "0", "-muxpreload", "0", "-max_muxing_queue_size", "4096",
    // Key frames exist only where a piece starts, so a target of half a piece cuts exactly at each of them.
    "-f", "hls", "-hls_time", String(info.videoIndex >= 0 ? seconds / 2 : seconds), "-hls_list_size", "2",
    "-hls_segment_type", "mpegts", "-hls_flags", "temp_file", "-start_number", String(startSegment),
    "-hls_segment_filename", path.join(dir, "%d.ts"), "-y", path.join(dir, "ffmpeg.m3u8")
  );
  return { args, reader };
}

function launch(session, segment) {
  const { args, reader } = conversionArgs(session, segment);
  const stdio = ["ignore", "ignore", "pipe"];
  if (!reader) return spawn(FFMPEG_BIN, args, { stdio });
  const { noise, sharpen } = ENHANCE[session.enhance].ai;
  // Its own process group, so pausing and stopping reach all three.
  // If the upscaler breaks, everything stops at once: the encoder must not finish a cut-off piece.
  // (141 only means the encoder had all it needed and closed the pipe.)
  const upscale = `{ ${pipeline([[enhancer, noise, sharpen, path.dirname(enhancer)]])} || [ $? = 141 ] || kill -9 0; }`;
  const command = [pipeline([[FFMPEG_BIN, ...reader]]), upscale, pipeline([[FFMPEG_BIN, ...args]])].join(" | ");
  const proc = spawn("/bin/bash", ["-o", "pipefail", "-c", command],
    { stdio, detached: true });
  proc.isGroup = true;
  return proc;
}

function signal(proc, name) {
  if (!proc.isGroup) { proc.kill(name); return; }
  try { if (proc.pid) process.kill(-proc.pid, name); } catch { /* already finished */ }
}

function stopProcess(session) {
  if (!session.proc) return;
  signal(session.proc, "SIGKILL"); // also works on a paused process
  session.proc = null;
  session.paused = false;
}

function startProcess(session, segment) {
  stopProcess(session);
  const running = [...sessions.values()].filter((s) => s.proc).sort((a, b) => a.lastRequest - b.lastRequest);
  while (running.length >= MAX_CONVERSIONS) stopProcess(running.shift());

  const startedAt = Date.now();
  const proc = launch(session, segment);
  let stderr = "";
  proc.stderr.on("data", (chunk) => { stderr = (stderr + chunk).slice(-2000); });
  Object.assign(session, { proc, paused: false, first: segment, head: segment, startedAt, failed: false });

  const finished = (code) => {
    if (session.proc !== proc) return; // replaced or stopped on purpose
    session.proc = null;
    if (code === 0) return;
    // A failed start can still leave a stub with sound but no picture; do not trust it.
    advanceHead(session);
    const method = session.methods[session.methodIndex];
    const failedEarly = (session.head - segment) * session.seconds <= 8;
    console.log(`[CONVERT-ERR] ${path.basename(session.file)} ${method} exit=${code} ${stderr.trim().slice(-300)}`);
    if (failedEarly && session.methodIndex < session.methods.length - 1) {
      for (let i = segment; i < session.head; i += 1) fs.rmSync(path.join(session.dir, `${i}.ts`), { force: true });
      session.methodIndex += 1;
      startProcess(session, segment);
    } else if (method === "ai") {
      session.methodIndex += 1;
      startProcess(session, session.head); // carry on from there with the simpler method
    } else session.failed = true;
  };
  proc.on("error", () => finished(-1));
  proc.on("close", finished);
  console.log(`[CONVERT] ${path.basename(session.file)} from=${segment * session.seconds}s ${session.methods[session.methodIndex]}${session.enhance ? ` enhance=${session.enhance}` : ""}${session.deinterlace ? " deinterlace" : ""}`);
}

function setPaused(session, paused) {
  if (!session.proc || session.paused === paused) return;
  signal(session.proc, paused ? "SIGSTOP" : "SIGCONT");
  session.paused = paused;
}

// Counts only what the running FFmpeg made: pieces further on may be left from before a jump.
function advanceHead(session) {
  const made = () => fs.statSync(path.join(session.dir, `${session.head}.ts`), { throwIfNoEntry: false });
  for (let piece = made(); piece && piece.mtimeMs >= session.startedAt; piece = made()) session.head += 1;
}

async function openSession(id, file, stat, info, enhance = "") {
  const key = `${id}-${fileKey(file, stat).slice(0, 16)}${enhance && `-${enhance}`}`;
  let session = sessions.get(key);
  if (!session) {
    session = {
      key, file, info, enhance, seconds: pieceSeconds(enhance), dir: path.join(workDir, key), proc: null, paused: false,
      methods: methodsFor(info, enhance), methodIndex: 0, first: 0, head: 0, want: 0, failed: false, lastRequest: Date.now()
    };
    sessions.set(key, session);
    session.ready = (async () => {
      await fsp.mkdir(session.dir, { recursive: true });
      session.deinterlace = await deinterlaceFilter(file, stat, info);
    })();
  }
  try { await session.ready; }
  catch (error) {
    if (sessions.get(key) === session) sessions.delete(key); // so the next request can try again
    throw error;
  }
  return session;
}

// Resolves to the piece's file name, or null if it cannot be made (or nobody is waiting any more).
async function getSegment(session, segment, isAbandoned) {
  const file = path.join(session.dir, `${segment}.ts`);
  session.lastRequest = Date.now();
  session.want = segment;
  if (await exists(file)) return file;
  if (isAbandoned() || sessions.get(session.key) !== session) return null; // closed while it was being prepared

  if (session.proc) advanceHead(session);
  // Made earlier but gone again (see KEEP_BEHIND): FFmpeg will not come back for it by itself.
  const deleted = segment < session.head && !fs.existsSync(file);
  if (!session.proc || segment < session.first || deleted || (segment - session.head) * session.seconds > waitAhead(session.enhance)) startProcess(session, segment);
  else setPaused(session, false);

  const deadline = Date.now() + SEGMENT_TIMEOUT_MS;
  while (Date.now() < deadline && !isAbandoned()) {
    if (await exists(file)) return file;
    if (session.failed || !session.proc) return (await exists(file)) ? file : null;
    if (segment < session.first) return null; // the viewer has since jumped elsewhere
    session.lastRequest = Date.now();
    await sleep(15);
  }
  return null;
}

function closeSession(session) {
  stopProcess(session);
  sessions.delete(session.key);
  fsp.rm(session.dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 }).catch(() => {});
}

function closeSessions(id) {
  for (const session of sessions.values()) if (session.key.startsWith(`${id}-`)) closeSession(session);
}

async function removeOldPieces(session) {
  const names = await fsp.readdir(session.dir).catch(() => []);
  for (const name of names) {
    if (/^\d+\.ts$/.test(name) && parseInt(name, 10) < session.want - KEEP_BEHIND / session.seconds) {
      await fsp.rm(path.join(session.dir, name), { force: true }).catch(() => {});
    }
  }
}

let ticks = 0;
function maintain() {
  ticks += 1;
  for (const session of sessions.values()) {
    const idle = Date.now() - session.lastRequest;
    if (idle > IDLE_DELETE_MS) { closeSession(session); continue; }
    if (session.proc) {
      advanceHead(session);
      const ahead = (session.head - session.want) * session.seconds;
      if (idle > IDLE_STOP_MS) stopProcess(session);
      else if (ahead > PAUSE_AHEAD) setPaused(session, true);
      else if (ahead < RESUME_AHEAD) setPaused(session, false);
    }
    if (ticks % 60 === 0) void removeOldPieces(session);
  }
}

// Call once the server owns its port, so a failed second start cannot disturb a running one.
function start() {
  fs.rmSync(workDir, { recursive: true, force: true });
  setInterval(maintain, 500).unref();
  if (isMac) void buildEnhancer();
  else console.log("Converting on the processor: Apple's video hardware and AI enhancement need the server to run directly on a Mac.");
  const shutdown = () => {
    for (const session of sessions.values()) stopProcess(session);
    fs.rmSync(workDir, { recursive: true, force: true });
    process.exit(0);
  };
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
}

// Drops conversions nobody has asked for lately, and folders left by ones that are gone.
async function tidy() {
  const total = { files: 0, bytes: 0 };
  const inUse = new Set();
  for (const session of [...sessions.values()]) {
    if (!session.proc && Date.now() - session.lastRequest > IDLE_STOP_MS) sessions.delete(session.key);
    else inUse.add(session.key);
  }
  for (const key of await fsp.readdir(workDir).catch(() => [])) {
    if (inUse.has(key) || sessions.has(key)) continue;
    const dir = path.join(workDir, key);
    for (const name of await fsp.readdir(dir).catch(() => [])) {
      const stat = await fsp.stat(path.join(dir, name)).catch(() => null);
      if (stat) { total.files += 1; total.bytes += stat.size; }
    }
    if (!sessions.has(key)) await fsp.rm(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 }).catch(() => {});
  }
  return total;
}

const isConverting = () => [...sessions.values()].some((s) => s.proc && !s.paused);

module.exports = { MediaError, getInfo, addKnownInfo, infoDir, infoName: (file, stat) => `${fileKey(file, stat)}.json`, tidy, enhanceLevel, playlist, segmentCount, openSession, getSegment, closeSessions, isConverting, start };
