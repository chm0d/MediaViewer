# MediaViewer

A fast, responsive browser-based video dashboard for scanning folders, browsing large video libraries, and playing files with an intuitive interface.

## Features

- Several drives or folders in the sidebar: add, switch between and remove them
- Folder scan with progress and error counts
- Plays `mp4`, `mov`, `mkv`, `avi`, `webm`, `m4v`, `flv`, `wmv`, `asf`, `mpg`, `mpeg`, `vob`, `3gp`, `ts`, `m2ts`, `mts`, `rm`, `rmvb`, `divx`, `ogv`, `f4v` and `mp7`, converting live when the browser cannot play the original
- Metadata extraction: name, path, folder, duration, size, modified date, resolution
- Thumbnail generation and lazy image loading
- Enhance (Off / Light / Strong) in the player: cleans up, upscales to 1080p and sharpens while you watch
- Each card names its drive and folder; the player shows the full path
- `Storage` tab: free space on every connected drive, how it is connected and formatted, and how many of your videos it holds. `Only added drives` hides the ones that are not in your list
- Refresh all drives at once with the button next to `Drives`, or one drive with the button on its row
- `Duplicates` page, under `Clean up`: videos with the same name and exactly the same size, on any of your drives, with a summary of how many there are and the space they use. Same size but another name is listed apart as `Possible`. Nothing is deleted
- Totals for all drives together, also under the drive list, and for the open drive
- See and search the open drive, or every drive in the list with `All drives` next to the search box
- Search with several keywords: `planet + solar system + earth` or `planet "solar system" earth` shows only videos that contain every keyword in their name or folders. Part of a word is enough: `eart` finds `Earth`
- Letter and number index down the right edge: press or slide to jump to the videos starting with it (switches the sort to Name)
- One `Filters` menu for length (at least 5, 10, 20 or 30 minutes), file type, hiding duplicates (keeps one of each on the `Duplicates` page) and sorting; missing lengths are read in the background the first time
- Grid/list view
- Resume playback from last position; `Clear` next to Continue watching forgets the positions for that drive, with a 10-second undo
- Keyboard shortcuts for playback/navigation
- Local cache in `localStorage` for fast reload
- Responsive layout for desktop/tablet/mobile

## Run (Remote Access)

1. Start the read-only server:
   `HOST=0.0.0.0 PORT=3000 MEDIA_ROOT=/absolute/path/to/media node server.js`
2. Open from any device on your network:
   `http://<server-ip>:3000`
3. Click `Add drive` and add one or more drives or folders. Pick one in the sidebar to see its videos; `×` takes it off the list without touching its files, and after 10 seconds (time to undo) deletes the thumbnails, details and watch positions stored for it. The list is saved separately in each browser.
4. Select a video card to stream.

Notes:

- The picker opens at `/Volumes`. `MEDIA_ROOT` is the folder that relative paths start from. It does not limit access: any folder the server can read can be browsed.
- Open it by IP address, `localhost` or a home network name such as `my-mac.local`. Other names are refused, so that websites cannot reach the server through your browser; list your own in `ALLOWED_HOSTS=films.example.com`.
- FFmpeg and FFprobe must be installed (`brew install ffmpeg`).
- Hidden files and folders are skipped, except folders named `.cache`.
- The backend never modifies, moves, copies, or deletes your videos. It only deletes its own cache files.
- `Clean up` under the drive list deletes thumbnails and details of videos that are gone or not on a listed drive, their watch positions, unused converted pieces, leftovers, and old entries of a `server.log` over 1 MB. If a listed drive cannot be read, thumbnails are left alone.

## Run in Docker

`docker compose up -d --build` starts the app, and the same command updates it after a change. It starts again with Docker. Everything else:

| | |
|---|---|
| Stop | `docker compose down` (add `-v` to delete thumbnails and details too) |
| Logs | `docker compose logs -f` |
| Another port, or a folder other than `/Volumes` | put `PORT=3001` or `MEDIA_DIR=/srv/media` in a file named `.env` |

On a Mac with Colima, share the drives once, when starting it: `colima start --mount "$HOME:w" --mount /Volumes:r`. Stop the server that runs directly on the Mac first (`scripts/serverctl.sh stop`), or choose another port.

What is different in a container:

- **No Mac hardware.** Containers cannot use the graphics chip, video encoder or Neural Engine, so all conversion runs on the processor and Enhance uses the simpler cleaning and enlarging, without the neural network. For the best Enhance picture on a Mac, run the server directly.
- Only the mounted folder can be browsed, and it is read-only.
- Thumbnails and details are stored in the `data` volume and made again the first time. Drives stay listed if the address and port stay the same, but Continue watching starts empty.
- Colima keeps files it has read open, so macOS may refuse to eject a drive. Release them first: `colima ssh -- sudo sh -c 'echo 2 > /proc/sys/vm/drop_caches'`

## Keyboard Shortcuts

- `Space`, `K` or click the picture: Play/Pause
- `Arrow Left` / `Arrow Right`: Seek -/+ 5s
- `Arrow Up` / `Arrow Down`: Seek +/- 10s
- `F` or double-click the picture: Fullscreen on/off
- `N` / `P`: Next/Previous video
- `D`: Playback details
- `/`: Search

## Performance Notes

- Scanning is processed in batches to keep UI responsive.
- Videos are added to the page 90 at a time as you scroll.
- Search input is debounced.
- Opening a drive shows its last known list right away, then checks the drive for changes.
- Thumbnails are loaded lazily, a few at a time, and pause while the player is open.
- Browsers may cache streamed video for up to an hour.

## Backend API

- `GET /api/scan?root=...` recursively indexes supported video files. `&saved=1` returns the result of the last scan at once; the page shows that while a slow drive is being read.
- `GET /api/stream?path=...` streams video with HTTP byte-range support. Only supported video extensions are served.
- `GET /api/thumb?path=...` returns an FFmpeg thumbnail, or a placeholder if one cannot be made.

- `POST /api/cleanup` deletes the app's own cache files (`~/.cache/velocity-thumbs`, `~/.cache/velocity-info`, `~/.cache/velocity-scans`, converted pieces); see `cleanup.js`.
- `GET /api/storage` lists the connected drives with their size and free space. `?details=1` also waits for how each is connected.
- `GET /api/info?path=...` returns length, size and codecs, and whether a browser can play the file as it is.
- `GET /api/hls/<viewer id>/index.m3u8?path=...` plays the file converted to H.264/AAC (up to 1080p). `/stop` ends the conversion.

## How Playback Works

1. `ffprobe` checks what is inside the file. The answer is cached in `~/.cache/velocity-info`.
2. MP4/MOV files with H.264 video and AAC or MP3 sound are streamed untouched, whatever their file extension says.
3. Everything else is converted while you watch, in 2-second pieces (1 second with Enhance, so skipping is quicker), using the Mac's video encoder. If a direct file fails in the browser, the player switches to conversion by itself.
4. Before converting, short samples are checked for interlacing (horizontal lines on movement), and it is removed even when the file does not say it is interlaced.
5. Enhance removes noise and enlarges the picture. Videos up to 720x576 (at up to 30 frames per second) go through a neural network for damaged video, on the Neural Engine with the graphics chip helping; larger ones through Apple's built-in AI upscaler. Sharpening runs on the graphics chip and encoding in hardware. Deinterlacing, deblocking and a first noise pass run on the processor. The AI part is `enhance.m` with the networks in `models/`, which are based on [Real-ESRGAN](https://github.com/xinntao/Real-ESRGAN) (BSD licence, included). The server builds it once into `~/.cache/velocity-bin` (needs macOS 26, Apple silicon and the Xcode command line tools). Without it, for 720p at more than 32 frames per second, or if it fails, Enhance uses the hardware scaler and simpler cleaning. Enhance always converts, even for files that could be streamed untouched. Add `&enhance=light` or `&enhance=strong` to the playlist address to use it. The original file is never changed.
6. Pieces are temporary. They are deleted when the player closes, or after 30 idle minutes.

The conversion code is in `transcode.js`. `MAX_CONVERSIONS` (default 3) limits how many run at once.

`vendor/` holds hls.js (for browsers other than Safari) and the Archivo font, with their licences.
