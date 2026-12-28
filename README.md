# GM-PCScreen

<p align="left">
  <img src="build/icon.png" alt="GM-PCScreen Logo" width="96" height="96">
</p>

**GM-PCScreen** is a cross-platform desktop and web client for discovering GM-Screen satellite/TV receivers on your local network and streaming live RTSP/MPEG-TS channels directly on your computer.

> **Note:** This project is a reverse-engineered version of the official **GM-Screen** Android app ([mktvsmart.screen](https://play.google.com/store/apps/details?id=mktvsmart.screen&hl=en)). It was built entirely with the assistance of AI.

![GM-PCScreen Screenshot](screenshot.png)

---

## Features

- **Automatic LAN Receiver Discovery:** Detects receivers via UDP broadcast (`25860`) and subnet RTSP/control-port probing, plus manual `IP:Port` connection.
- **Safe Channel Loading:** Locks device switching while loading the channel guide and includes instant cancellation on both client and server.
- **Same-Transponder Independent Viewing:** Watch channels on the same transponder (`Same TP`) without changing the channel on the physical TV, or use the TV button on any row to tune the physical TV as well.
- **Built-in Live Player + Compatibility Modes:** Plays MPEG-TS streams directly in-app via `mpegts.js` with automatic fallback to `ffmpeg-static` (`AAC Audio` or `H.264 + AAC` transcoding) when a broadcast uses unsupported codecs.
- **Theater & Fullscreen Controls:** Double-click video for fullscreen, auto-hiding OSD & cursor when the mouse is idle, keyboard shortcuts (`/` search, `↑`/`↓` channel step, `M` mute, `F` fullscreen, `E` EPG, `R` remote), and JSON channel list export.
- **Neumorphic UI, Dark/Light Modes & Custom Color Palettes:** Tactile neumorphic interface defaulting to **Dark Mode** and **Ocean Cyan** (`#06b6d4`), with a topbar theme toggle and palette popover offering preset swatches (**Ocean Cyan**, **Cobalt Blue**, **Flame Orange**, **Emerald**, **Violet**, **Amber**, **Rose**), a custom color picker, and a soft light-gray **Light Mode**—all persisted across launches. Dynamically themes the main gradient logo ring, active controls, and same-transponder (`Same TP`) overlays while keeping receiver connection dots semantic (green connected, amber connecting, red off).
- **Channel Program Guide (EPG Overlay):** Toggle an interactive frosted EPG overlay directly on the video player (`EPG` button or `E` key) showing multi-day schedules, live program progress, and automatic updates on channel switch.
- **Built-in Virtual STB Remote Controller:** Toggle a sleek floating remote drawer (`Remote` button or `R` key) without interrupting the video view, supporting power, numeric keys, D-pad/OK, volume/channel rockers, color keys, PVR transport controls, and optional keyboard capture.
- **File-Based Multi-Language Support (LTR & RTL):** Ships with 18 languages displayed in a compact native-script neumorphic grid popover (loaded dynamically from `locales/*.json` and persisted across launches): **Luri (`lrc`)**, **Sorani Kurdish (`ckb`)**, **Persian (`fa`)**, **Azerbaijani Turkish (Arabic, `azb`)**, **Gilaki (`glk`)**, **Mazandarani (`mzn`)**, **Talysh (`tly`)**, **Arabic (`ar`)**, **Armenian (`hy`)**, **English (`en`, default)**, **French (`fr`)**, **German (`de`)**, **Italian (`it`)**, **Kurmanji Kurdish (`kmr`)**, **Ossetian (`os`)**, **Russian (`ru`)**, **Spanish (`es`)**, and **Turkish (`tr`)**.

---

## Running Locally

### Prerequisites
- [Node.js](https://nodejs.org/) (v20+)

### Install & Run

```bash
npm install
```

- **Desktop App (Electron):**
  ```bash
  npm run electron
  ```
- **Web Server Mode (Browser at `http://127.0.0.1:3000`):**
  ```bash
  npm start
  ```

---

## Building Standalone Installers

Build standalone packages for your current operating system into `dist/`:

```bash
npm run dist        # Build for current OS
npm run dist:win    # Windows (.exe installer & portable)
npm run dist:mac    # macOS (.dmg & .zip)
npm run dist:linux  # Linux (.AppImage & .deb)
```

---

## Adding a New Language

Language files live in the `locales/` directory (and in `resources/locales/` inside packaged Electron builds).  
To add a new language:

1. Copy `locales/en.json` to `locales/<code>.json`.
2. Update `meta` (`code`, `name`, `nativeName`, and `"dir": "ltr"` or `"rtl"`).
3. Translate the entries under `strings` and `stbKeys`.
4. Reload or open the language dropdown—new `.json` files are discovered automatically.

