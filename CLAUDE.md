# CLAUDE.md

Guidance for AI coding agents working in **GM-PCScreen** (`c:\Users\kazemi\Desktop\TV`).

## Project Overview

GM-PCScreen is a cross-platform Electron + Node.js desktop client and web bridge for ALi / GM-Screen satellite receivers (tested against `SR-230H4K`). It scans the LAN for receivers, authenticates over TCP, fetches satellites/transponders/channels, proxies live RTSP/RTP MPEG-TS streams (with optional FFmpeg audio/video transcoding) to an HTML5 `<video>` player (`mpegts.js`), displays channel EPGs, and exposes a virtual remote controller.

## Repository Structure

```text
.
├── server.js                  # Node HTTP API + STB TCP (20000), RTSP (554), UDP RTP/RTCP (10022/10023) & LAN UDP discovery (25860)
├── index.html                 # Single-file SPA (CSS + HTML + vanilla JS, LTR/RTL aware, mpegts.js client)
├── electron-main.js           # Electron shell: starts local HTTP server on ephemeral port and opens BrowserWindow
├── package.json               # Dependencies (ffmpeg-static, mpegts.js) & electron-builder targets (Win/Mac/Linux)
├── locales/                   # Auto-discovered i18n JSON bundles (16 languages: LTR & RTL)
│   ├── en.json                # Canonical reference locale (fallback for missing keys + stbKeys)
│   └── ...                    # lrc, ckb, fa, azb, glk, mzn, tly, ar, de, es, fr, kmr, os, ru, tr
├── build/icon.png             # Electron app icon used by electron-builder
├── logo.png                   # App logo (served by /logo.png with mtime+size ETag cache busting)
├── README.md                  # Project documentation
├── screenshot.png             # UI screenshot referenced by README.md
└── .github/workflows/
    └── release.yml            # CI build & GitHub Release workflow for tagged releases
```

## Development & Build Commands

- Run web/server mode directly: `npm start` (starts HTTP server on `127.0.0.1:3000`)
- Run desktop Electron app: `npm run electron`
- Unpacked Electron build: `npm run pack`
- Distributables: `npm run dist`, `npm run dist:win`, `npm run dist:mac`, `npm run dist:linux`
- Syntax check backend: `node --check server.js`
- Verify `index.html` inline `<script>` parses cleanly via `vm.Script` and confirm all `locales/*.json` match `locales/en.json` keys and `{placeholder}` variables whenever touching frontend JS or locales.

## Architecture & Key Invariants

### 1. STB Binary & Network Protocol (`server.js`)
- **Single-connection limit**: The STB accepts only **one** active TCP control client on port `20000`. All runtime operations (`keepalive`, `now-playing`, `epg`, `channel` switching, `remote`) MUST share `persistentSess` via `sess.queryQueued(...)`. Never open a second control TCP socket while `persistentSess` is active.
- **Framing**:
  - Outgoing requests: `Start<7-digit zero-padded byte length>End<JSON or XML payload>`
  - Receiver greeting on connect: 108 bytes (`GREETING_BYTES`) discarded before reading frames
  - Incoming frames: `GCDH` (4B) + `compLen` (`uint32le`) + `reqId` (`uint32le`) + reserved (4B) + `zlib`-deflated JSON (`compLen === 0` indicates an empty ACK).
- **Important Request IDs**:
  - `998`: XML auth handshake (`buildAuth`)
  - `26`: Keepalive probe (empty ACK frame, sent every 3s when session is idle — guard with `!_sessionBusy && !persistentSess?._busy`)
  - `3`: Returns active TV `ServiceID` (`[{"Data": "<ServiceID>"}]`), used as ~40ms fast path in `syncCurrentPlayingFromStb()`
  - `0`, `12`, `15`, `22`, `24`: Paginated channels (`PAGE_SIZE = 100`), favorites, STB info (`ProductName`, `ChannelNum`, `StbStatus`, etc.), satellites, transponders
  - `5`: Channel EPG (`daily_epg_list` -> `event_list` -> `event_content_list`). Firmware variants may spell title as `event_titile`; times arrive as zero-padded 3–4 digit `HHMM` strings or integer minutes since midnight fallback. Cached for 60s (`epgCache`, bypassed via `?refresh=1`).
  - `1000` / `1009` / `1012` / `1060`: Channel tune, RTSP PLAY notify, stream stop, satellite/dish switch
  - `1040`: Virtual remote key event (`{"array":[{"KeyValue":"<code>"}],"request":"1040"}`), exposed via `POST /api/remote`
  - `2001` / `2009`: Unsolicited STB async push frames (e.g. `2001` fires when the physical remote switches TV channels or a transponder locks).

### 2. Streaming, Standby Detection & External Remote Sync
- **Video pipeline**: `RtspSession` negotiates `SETUP` + `PLAY` on port `554` using UDP RTP/RTCP ports `10022`/`10023`. `extractRtpPayload` strips RTP headers and writes MPEG-TS to HTTP `/stream` clients (`raw`, `aac`, or `transcode` via `ffmpeg-static`).
- **Physical remote switches while streaming**:
  - Same-transponder remote switches fire `reqId=2001` and update `req=3` while keeping the active RTSP/UDP stream running uninterrupted.
  - Cross-transponder remote switches move the receiver's single tuner away, killing the active RTSP session (`454 Session Not Found`) and stopping RTP packets while TCP `20000` stays open.
  - `/api/stream/status` checks `syncCurrentPlayingFromStb()` (`req=3`) on stall/`2001`/`rtspClosed` before assuming standby (`receiverOff`). When an external switch occurs, `index.html` (`handleExternalStbChannelSwitch`) retunes the stream with `fromExternalSwitch: true` instead of showing a connection/standby error.

### 3. UI & Layout Conventions (`index.html`)
- **Theme**: Dark cyan-blue glassmorphism (`--cyan`, `--cyanBright`, `--cyanLight`). Keep `.ltr-num` on numeric readouts (`ServiceIndex`, frequencies, EPG time ranges) and `dir="ltr"` / `.rcu-ltr` on hardware directional layouts (D-pad, numeric keypad, media buttons) so RTL languages stay visually coherent.
- **Overlays that preserve main workspace geometry**:
  - `#tv-epg-overlay`: Frosted translucent overlay inside `#tv-bezel` (`inset-inline-end`), stopping `click`/`mousedown`/`dblclick` propagation so interacting with EPG does not toggle fullscreen.
  - `#rcu-drawer`: Slide-over remote drawer docked over `#guide-panel` (`max-height: calc(100vh - 82px)` with compact flex body) so `#tv-bezel` and `#tv-controls` remain unobstructed.
- **Channel Numbering**: `ServiceIndex` is global across the receiver (`All Satellites`). When a specific satellite is selected, `getDisplayChannelNum()` renders `_satIndexNum` (`1..N` per satellite, with TV and Radio numbered separately) to match the STB UI. Switching satellites scrolls to the current playing channel if it belongs to that view, or resets scroll to top (`scrollTop = 0`).

---

## Localization & Language Resources

### Discovery, Ordering & Packaging
- **Auto-discovery**: `server.js` (`GET /api/locales`) scans every `*.json` file in `resolveLocalesDir()` (`GM_LOCALES_DIR` -> Electron `process.resourcesPath/locales` -> `./locales`). Adding a new `.json` file automatically registers it in the UI language selector (`#lang-select`).
- **Electron packaging note**: `locales` is copied via `extraResources` in `package.json`; keep `resolveLocalesDir()` working in both dev and packaged builds.
- **Dropdown Order**: `server.js` pins regional/priority languages first in this exact order:
  1. `lrc` (Lurish)
  2. `ckb` (Sorani Kurdish)
  3. `fa` (Persian)
  4. `azb` (Azerbaijani Turkish — Arabic script)
  5. `glk` (Gilaki)
  6. `mzn` (Mazandarani)
  7. `tly` (Talysh)
  All remaining locales follow alphabetically by `meta.name` (`ar`, `en`, `fr`, `de`, `kmr`, `os`, `ru`, `es`, `tr`). Default initial language on first run is `en`, saved in `localStorage` under `gm-pcscreen-lang`.

### Locale Schema Checklist
Every file in `locales/<code >.json` MUST match [locales/en.json](locales/en.json):
1. `meta`: `{ "code": "<file_stem>", "name": "<English Name>", "nativeName": "<Endonym>", "dir": "ltr" | "rtl" }`
2. `strings`: exact key parity with `en.json` (`159` keys), preserving all `{variable}` placeholders verbatim (`{host}`, `{done}`, `{total}`, `{name}`, `{count}`, `{model}`, `{secs}`, `{msg}`, `{err}`, `{info}`, `{mode}`, `{reason}`, `{satCount}`, `{tpCount}`, `{chCount}`, `{player}`, `{ffmpeg}`, `{key}`).
3. `stbKeys`: exact key parity with `en.json` (`49` keys) for Receiver Info modal field names (`MaxNumOfPrograms`, `MaxNumOfTransponders`, `MaxNumOfSatellites`, etc.).

### Authoritative References for Low-Resource & Regional Languages

When updating or auditing translations for scarce-resource languages, consult these script and orthography references rather than guessing or falling back to Persian/Turkish/Russian calques:

- **Lurish (`lrc.json`)** — `"dir": "rtl"`
  - Orthography & vocabulary reference (Papeik alphabet): https://t.me/s/thelurishacademy
  - Uses Papeik letters such as `ٱ` (short a), `ؽ` (y-like vowel), `ۏ` (labialized/rounded o-u), `ڤ` (v/w), `ئ` / `ۊ`, and authentic Southern/Central Luri morphology (`دِ هال...`, `ڤا`, `ٱ`).
- **Talysh (`tly.json`)** — `"dir": "ltr"`
  - Orthography & vocabulary reference (`Tolışə zıvon` Latin standard): https://tly.wikipedia.org/wiki/S%C9%99rlovh%C9%99 and https://en.wikipedia.org/wiki/Talysh_language
  - Uses the 29-letter Talysh Latin alphabet (`Ə ə`, `I ı`, `İ i`, `Ğ ğ`, `Ş ş`, `Ç ç`, `Ö ö`, `Ü ü`; distinguish dotted `İ i` from dotless `I ı`).
- **Gilaki (`glk.json`)** — `"dir": "rtl"`
  - Orthography & UI terms reference: https://glk.wikipedia.org/wiki/%DA%AF%D8%AA%CB%87_%D9%88%D9%84%DA%AF
  - Uses Gilaki Wikipedia Perso-Arabic conventions including the `ˇ` ezafe/genitive marker (e.g., `گتˇ ولگ`, `شبکهˇ مئن`) and Gilaki verbal/lexical forms (`ویجین`, `وگردین`, `دؤبؤستن`, `بئن`, `گودن`).
- **Mazandarani (`mzn.json`)** — `"dir": "rtl"`
  - Orthography & UI terms reference: https://mzn.wikipedia.org/wiki/%DA%AF%D8%AA_%D8%B5%D9%81%D8%AD%D9%87
  - Uses Mazandarani / Tabari Wikipedia Perso-Arabic conventions (`گت`, `زوون`, `رج`, `دچی‌ین`, `پئی‌جو`, `هارشی‌ین`, `هاکردن`).
- **Ossetian (`os.json`)** — `"dir": "ltr"`
  - Orthography & UI terms reference (Iron dialect Cyrillic): https://os.wikipedia.org/wiki/%D0%A1%C3%A6%D0%B9%D1%80%D0%B0%D0%B3_%D1%84%D0%B0%D1%80%D1%81
  - Uses Cyrillic plus `Æ æ` and standard digraphs (`гъ`, `дж`, `дз`, `хъ`, `къ`, `пъ`, `тъ`, `цъ`, `чъ`; avoid substituting Russian-only terminology when native Iron equivalents like `агурын`, `æвзаг`, `фарс`, `иу кæнын` exist).
- **Azerbaijani Turkish in Arabic Script (`azb.json`)** — `"dir": "rtl"`
  - Orthography & UI terms reference (South Azerbaijani): https://azb.wikipedia.org/wiki/%D8%A2%D9%86%D8%A7_%D8%B5%D9%81%D8%AD%D9%87
  - Uses South Azerbaijani Perso-Arabic conventions (`تۆرکجه`, `ۆ` for ü, `ؤ` for ö, pure Arabic-script suffixes — never mix Latin `ı` or `ğ` inside Arabic-script words).
- **Sorani Kurdish (`ckb.json`) & Kurmanji Kurdish (`kmr.json`)**
  - Sorani (`ckb`, `"dir": "rtl"`, Central Kurdish Arabic script): https://ckb.wikipedia.org
  - Kurmanji (`kmr`, `"dir": "ltr"`, Hawar/Bedirxan Latin `Ç ç, Ê ê, Î î, Ş ş, Û û`): https://ku.wikipedia.org
