/**
 * GM-PCScreen receiver bridge — Node.js HTTP server  (enhanced / low-latency)
 * Zero npm dependencies: uses built-in http, net, zlib, path, fs, dgram
 *
 * Key improvements over original:
 *  - Persistent control session: one TCP connection is kept alive for the lifetime
 *    of a "connected" state. Channel switches, keepalives and now-playing polls all
 *    share it — eliminates 400 ms of TCP+auth overhead per operation.
 *  - Keepalive sent over the persistent session (no new TCP per tick).
 *  - now-playing fast-path: tracks last-known ServiceIndex to fetch only one page.
 *  - startStream 500 ms pre-RTSP delay removed for same-transponder switches.
 *  - req=2001 tune-wait reduced: 5 s fast timeout with 15 s fallback instead of 30 s.
 *  - Parallel TEARDOWN+1012 already existed; we also pre-connect the RTSP socket
 *    while TEARDOWN is in flight to hide its RTT.
 *  - /api/keepalive endpoint no longer opens a new TCP session; it piggybacks on
 *    the persistent session.
 *  - /api/now-playing likewise uses the persistent session.
 */

"use strict";
const http = require("http");
const net = require("net");
const zlib = require("zlib");
const path = require("path");
const fs = require("fs");
const dgram = require("dgram");
const os = require("os");
const { spawn } = require("child_process");
const { EventEmitter } = require("events");

const HTTP_PORT = 3000;
let activeHttpPort = HTTP_PORT;
const RECV_PORT = 20000;
const DISCOVERY_PORT = 25860;
const PAGE_SIZE = 100;
const FRAME_MAGIC = Buffer.from("GCDH");
const GREETING_BYTES = 108;
let activePopupController = null;
let popupPlaybackState = null;
let _popupStreamSeq = 0;

function readAppVersion() {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, "package.json"), "utf8"));
    return typeof pkg?.version === "string" ? pkg.version.trim() : "";
  } catch (_) {
    return "";
  }
}

const RTP_PORT = 10022;
const RTCP_PORT = 10023;

let ffmpegPath = null;
try {
  let p = require("ffmpeg-static");
  if (p) {
    p = p.replace(/app\.asar([\\/])/, "app.asar.unpacked$1");
    if (fs.existsSync(p)) ffmpegPath = p;
  }
} catch (_) { }

function resolveLocalesDir() {
  if (process.env.GM_LOCALES_DIR && fs.existsSync(process.env.GM_LOCALES_DIR)) {
    return process.env.GM_LOCALES_DIR;
  }
  if (process.resourcesPath) {
    const resLocales = path.join(process.resourcesPath, "locales");
    if (fs.existsSync(resLocales)) return resLocales;
  }
  return path.join(__dirname, "locales");
}

let _customSettingsPath = null;

function resolveSettingsPath() {
  if (_customSettingsPath) return _customSettingsPath;
  if (process.env.GM_SETTINGS_PATH) return process.env.GM_SETTINGS_PATH;
  return path.join(os.homedir(), ".gm-pcscreen", "settings.json");
}

function readSettings() {
  try {
    const p = resolveSettingsPath();
    if (!fs.existsSync(p)) return {};
    const raw = fs.readFileSync(p, "utf8").replace(/^\uFEFF/, "");
    const parsed = JSON.parse(raw);
    return (parsed && typeof parsed === "object") ? parsed : {};
  } catch (_) {
    return {};
  }
}

function writeSettings(patch) {
  try {
    const p = resolveSettingsPath();
    const next = { ...readSettings(), ...patch };
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, JSON.stringify(next, null, 2), "utf8");
    return next;
  } catch (err) {
    console.warn("  ⚠ Failed to save settings:", err.message);
    return null;
  }
}

const mpegtsPath = path.join(__dirname, "node_modules", "mpegts.js", "dist", "mpegts.js");
const VLC_CANDIDATES = [
  "C:\\Program Files\\VideoLAN\\VLC\\vlc.exe",
  "C:\\Program Files (x86)\\VideoLAN\\VLC\\vlc.exe",
];
const vlcPath = VLC_CANDIDATES.find(p => fs.existsSync(p)) ?? null;

// ─────────────────────────── LAN Receiver Discovery ──────────────────────────

const discoveredDevices = new Map(); // host -> { host, port, model, rawModel, source, lastSeen }
let discoverySock = null;

function parseDiscoveryPacket(buf, rinfo) {
  if (!buf || buf.length !== GREETING_BYTES) return null;
  const dec = Buffer.allocUnsafe(buf.length);
  for (let i = 0; i < buf.length; i++) dec[i] = buf[i] ^ 0x5b;

  // Bytes 36..39 (0x24..0x27) carry the STB IPv4 address in network byte order
  const ipFromPayload = `${dec[36]}.${dec[37]}.${dec[38]}.${dec[39]}`;
  const host = (ipFromPayload !== "0.0.0.0" && !ipFromPayload.startsWith("127."))
    ? ipFromPayload
    : rinfo?.address;
  if (!host) return null;

  // Bytes 79..95 (0x4f..0x5f) hold the NUL-terminated reversed model string (e.g. "K4H032-RS" -> "SR-230H4K")
  let rawModel = "";
  for (let i = 79; i < 95 && dec[i] !== 0; i++) {
    if (dec[i] >= 32 && dec[i] < 127) rawModel += String.fromCharCode(dec[i]);
  }
  const model = rawModel.endsWith("-RS")
    ? rawModel.split("").reverse().join("")
    : (rawModel || "GM-Screen Receiver");

  return {
    host,
    port: RECV_PORT,
    model,
    rawModel,
    source: "udp-broadcast",
    lastSeen: Date.now(),
  };
}

function startDiscoveryListener() {
  if (discoverySock) return;
  const sock = dgram.createSocket({ type: "udp4", reuseAddr: true });
  sock.on("error", err => {
    console.warn("  ⚠ Discovery UDP listener unavailable:", err.message);
    try { sock.close(); } catch (_) { }
    discoverySock = null;
  });
  sock.on("message", (msg, rinfo) => {
    const dev = parseDiscoveryPacket(msg, rinfo);
    if (!dev) return;
    const isNew = !discoveredDevices.has(dev.host);
    discoveredDevices.set(dev.host, dev);
    if (isNew) {
      console.log(`  📡 Discovered receiver: ${dev.model} @ ${dev.host}:${dev.port}`);
    }
  });
  sock.bind(DISCOVERY_PORT, "0.0.0.0", () => {
    try { sock.setBroadcast(true); } catch (_) { }
  });
  discoverySock = sock;
}

function probeTcpPort(host, port, timeoutMs = 350) {
  return new Promise((resolve) => {
    const sock = net.createConnection({ host, port });
    let done = false;
    const finish = (ok) => {
      if (done) return;
      done = true;
      sock.destroy();
      resolve(ok);
    };
    sock.setTimeout(timeoutMs);
    sock.once("connect", () => finish(true));
    sock.once("timeout", () => finish(false));
    sock.once("error", () => finish(false));
  });
}

function verifyRtspReceiver(host, timeoutMs = 600) {
  return new Promise((resolve) => {
    const sock = net.createConnection({ host, port: 554 });
    let done = false;
    let buf = "";
    const finish = (ok) => {
      if (done) return;
      done = true;
      sock.destroy();
      resolve(ok);
    };
    sock.setTimeout(timeoutMs);
    sock.once("connect", () => {
      sock.write("OPTIONS * RTSP/1.0\r\nCSeq: 0\r\nUser-Agent: RTSPClientLib/Java\r\n\r\n");
    });
    sock.on("data", chunk => {
      buf += chunk.toString("utf8");
      if (buf.includes("\r\n\r\n")) {
        const isRtsp = buf.startsWith("RTSP/1.");
        const isReceiver = /feng|ali/i.test(buf);
        finish(isRtsp && isReceiver);
      }
    });
    sock.once("timeout", () => finish(false));
    sock.once("error", () => finish(false));
    sock.once("close", () => finish(false));
  });
}

const IGNORED_IFACE_RE = /^(tun|tap|utun|wg|ppp|slirp|docker|veth|br-|virbr|vmnet|vbox|tailscale|zerotier|npcap|loopback)|vethernet|wsl|hyper-v|vpn|bluetooth/i;

function getLocalSubnets() {
  const nets = os.networkInterfaces();
  const prefixes = new Map();
  for (const [ifName, addrs] of Object.entries(nets)) {
    if (IGNORED_IFACE_RE.test(ifName)) continue;
    for (const addr of addrs || []) {
      if (addr.family !== "IPv4" || addr.internal) continue;
      if (addr.address.startsWith("169.254.")) continue;
      // Only scan normal LAN subnets (/24 etc.), skip point-to-point /28../32 tunnel masks
      const maskParts = (addr.netmask || "").split(".").map(Number);
      if (maskParts.length === 4 && (maskParts[3] > 128 || maskParts[2] < 252)) continue;
      const parts = addr.address.split(".");
      if (parts.length === 4) {
        const prefix = parts.slice(0, 3).join(".");
        if (!prefixes.has(prefix)) prefixes.set(prefix, new Set());
        prefixes.get(prefix).add(addr.address);
      }
    }
  }
  return prefixes;
}

async function scanLanForReceivers() {
  const udpWait = new Promise(r => setTimeout(r, 1600));
  const subnets = getLocalSubnets();
  const targets = [];

  for (const [prefix, selfIps] of subnets.entries()) {
    for (let i = 1; i <= 254; i++) {
      const ip = `${prefix}.${i}`;
      if (selfIps.has(ip)) continue;
      if (ip === persistentHost) continue;
      targets.push(ip);
    }
  }

  let cursor = 0;
  const CONCURRENCY = 64;
  const worker = async () => {
    while (cursor < targets.length) {
      const ip = targets[cursor++];
      const existing = discoveredDevices.get(ip);
      if (existing && (Date.now() - existing.lastSeen) < 10000) continue;
      const open20k = await probeTcpPort(ip, RECV_PORT, 350);
      if (!open20k) continue;
      // Verify via RTSP port 554 so VPN/proxy interfaces never produce false positives
      const isStb = await verifyRtspReceiver(ip, 600);
      if (isStb && !discoveredDevices.has(ip)) {
        discoveredDevices.set(ip, {
          host: ip,
          port: RECV_PORT,
          model: "GM-Screen Receiver",
          rawModel: "",
          source: "tcp+rtsp-scan",
          lastSeen: Date.now(),
        });
      }
    }
  };

  await Promise.all([
    udpWait,
    ...Array.from({ length: Math.min(CONCURRENCY, targets.length) }, worker),
  ]);

  if (persistentHost && !discoveredDevices.has(persistentHost)) {
    discoveredDevices.set(persistentHost, {
      host: persistentHost,
      port: persistentPort || RECV_PORT,
      model: cache?.stb?.ProductName || "Connected Receiver",
      rawModel: "",
      source: "connected",
      lastSeen: Date.now(),
    });
  }

  return [...discoveredDevices.values()].sort((a, b) => b.lastSeen - a.lastSeen);
}

// ─────────────────────────── Protocol helpers ────────────────────────────────

function buildFrame(payload) {
  const enc = Buffer.from(payload, "utf8");
  const header = Buffer.from(`Start${String(enc.length).padStart(7, "0")}End`, "ascii");
  return Buffer.concat([header, enc]);
}

function buildChannelChange(serviceId) {
  return buildFrame(JSON.stringify({
    array: [{ ProgramId: serviceId, TvState: "0" }],
    request: "1000",
  }));
}

function buildStreamNotify(serviceId) {
  return buildFrame(JSON.stringify({
    array: [{ ProgramId: serviceId, TvState: "0" }],
    request: "1009",
  }));
}

function buildKeepAlive() {
  return buildFrame(JSON.stringify({ request: "26" }));
}

function buildGetCurrentServiceId() {
  return buildFrame(JSON.stringify({ request: "3" }));
}

function buildAuth(serial, uuid) {
  return buildFrame(
    `<?xml version='1.0' encoding='UTF-8' standalone='yes' ?>` +
    `<Command request="998"><data>${serial}</data><uuid>${uuid}</uuid></Command>`
  );
}

function buildReq(id, extra = {}) {
  return buildFrame(JSON.stringify({ request: String(id), ...extra }));
}

function buildPage(from, to) {
  return buildFrame(JSON.stringify({
    FromIndex: String(from), ToIndex: String(to), request: "0"
  }));
}

function buildStreamStop() {
  return buildFrame(JSON.stringify({ request: "1012" }));
}

function buildSatSwitch(satIndex) {
  return buildFrame(JSON.stringify({
    array: [{ SatIndexSelected: String(satIndex) }],
    request: "1060",
  }));
}

const REMOTE_KEYS = {
  power: 42, mute: 23, menu: 6, exit: 7,
  up: 1, left: 3, right: 4, down: 2, ok: 5,
  red: 8, green: 9, yellow: 10, blue: 11,
  "0": 12, "1": 13, "2": 14, "3": 15, "4": 16, "5": 17,
  "6": 18, "7": 19, "8": 20, "9": 21,
  tv_radio: 22, recall: 29,
  page_left: 37, page_right: 38,
  vol_down: 36, vol_up: 35,
  epg: 32, txt: 34, sub: 31, usb: 43,
  record: 58, play: 61, pause: 63, stop: 62,
  rewind: 64, fast_forward: 65, backward: 59, forward: 60,
};

const REMOTE_ALIASES = {
  p: "power", m: "mute", u: "up", d: "down", l: "left", r: "right",
  vu: "vol_up", vd: "vol_down", pgup: "page_right", pgdn: "page_left",
  "ch+": "page_right", "ch-": "page_left", tv: "tv_radio", "tv/r": "tv_radio",
  ff: "fast_forward", prev: "backward", next: "forward", rec: "record",
  back: "exit", enter: "ok",
};

function resolveRemoteKeyCode(input) {
  if (input === null || input === undefined) return null;
  const raw = String(input).trim().toLowerCase();
  if (!raw) return null;
  const name = REMOTE_ALIASES[raw] || raw;
  if (Object.prototype.hasOwnProperty.call(REMOTE_KEYS, name)) {
    return { key: name, code: REMOTE_KEYS[name] };
  }
  if (/^\d+$/.test(raw)) {
    return { key: raw, code: parseInt(raw, 10) };
  }
  return null;
}

function buildRemoteKey(code) {
  return buildFrame(JSON.stringify({
    array: [{ KeyValue: String(code) }],
    request: "1040",
  }));
}

function buildEpgRequest(serviceIds) {
  const ids = Array.isArray(serviceIds) ? serviceIds : [serviceIds];
  return buildFrame(JSON.stringify({
    array: ids.map(id => ({ ProgramId: String(id) })),
    request: "5",
  }));
}

function parseEpgMinutes(value) {
  if (value === null || value === undefined || value === "") return null;
  const s = String(value).trim();
  if (/^\d{3,4}$/.test(s)) {
    const padded = s.padStart(4, "0");
    const h = parseInt(padded.slice(0, 2), 10);
    const m = parseInt(padded.slice(2, 4), 10);
    if (h >= 0 && h <= 23 && m >= 0 && m <= 59) return h * 60 + m;
  }
  if (/^\d+$/.test(s)) {
    const m = parseInt(s, 10);
    if (m >= 0 && m < 24 * 60) return m;
  }
  return null;
}

function formatEpgTime(value) {
  if (value === null || value === undefined || value === "") return "??:??";
  const s = String(value).trim();
  if (/^\d{3,4}$/.test(s)) {
    const padded = s.padStart(4, "0");
    return `${padded.slice(0, 2)}:${padded.slice(2, 4)}`;
  }
  const mins = parseEpgMinutes(value);
  if (mins !== null) {
    return `${String(Math.floor(mins / 60)).padStart(2, "0")}:${String(mins % 60).padStart(2, "0")}`;
  }
  return s;
}

function normalizeEpgResponse(epgRaw, serviceId) {
  const prog = Array.isArray(epgRaw) ? epgRaw[0] : epgRaw;
  if (!prog || typeof prog !== "object") {
    return { serviceId, progNo: null, originalNetId: null, transportStreamId: null, days: [] };
  }

  const dailyList = Array.isArray(prog.daily_epg_list) ? prog.daily_epg_list : [];
  const days = dailyList.map((day, dayOffset) => {
    const rawEvents = Array.isArray(day?.event_list) ? day.event_list : [];
    const events = rawEvents.map((ev) => {
      const startRaw = ev.event_start_time ?? ev.start_time ?? ev.startTime ?? ev.time;
      const endRaw = ev.event_end_time ?? ev.end_time ?? ev.endTime;
      const start = formatEpgTime(startRaw);
      const end = endRaw !== undefined && endRaw !== null ? formatEpgTime(endRaw) : null;
      const startMinutes = parseEpgMinutes(startRaw);
      const endMinutes = parseEpgMinutes(endRaw);

      const contents = Array.isArray(ev.event_content_list) ? ev.event_content_list : [];
      const titles = [];
      const descriptions = [];
      for (const content of contents) {
        const title = content?.event_title || content?.event_titile || content?.event_name || content?.title;
        if (title && !titles.includes(title)) titles.push(title);
      }
      if (!titles.length) {
        const fallbackTitle = ev.event_name || ev.name || ev.title || "";
        if (fallbackTitle) titles.push(fallbackTitle);
      }
      for (const content of contents) {
        const desc = content?.event_desc || content?.event_description;
        if (desc && !titles.includes(desc) && !descriptions.includes(desc)) {
          descriptions.push(desc);
        }
      }

      return { start, end, startMinutes, endMinutes, titles, descriptions };
    });

    return {
      dayOffset,
      eventValidNum: day?.event_valid_num ?? events.length,
      events,
    };
  });

  return {
    serviceId,
    progNo: prog.prog_no ?? null,
    originalNetId: prog.original_net_id ?? null,
    transportStreamId: prog.transport_stream_id ?? null,
    days,
  };
}

const POL = { 0: "H", 1: "V", 2: "L", 3: "R" };
const FEC = {
  0: "Auto", 1: "1/2", 2: "3/4", 3: "5/6", 4: "7/8",
  5: "3/5", 6: "4/5", 7: "8/9", 8: "9/10", 15: "None"
};
const MOD = { 0: "DVB-S", 1: "DVB-S2" };
const MTYPE = { 0: "qpsk", 1: "8psk", 2: "16apsk", 3: "32apsk" };

function decodeServiceId(sid) {
  if (!sid || sid.length < 12) return { satIndex: null, tpIndex: null, dvbSvcId: null };
  // Standard ALi ServiceID is 14 digits: SSSS (4) + TTTTT (5) + PPPPP (5)
  // e.g. "00230105700028" -> satIndex=23, tpIndex=1057, dvbSvcId="00028"
  const tpEnd = sid.length >= 14 ? 9 : 8;
  return {
    satIndex: parseInt(sid.slice(0, 4), 10),
    tpIndex: parseInt(sid.slice(4, tpEnd), 10),
    dvbSvcId: sid.slice(tpEnd),
  };
}

function buildRtspUrl(host, ch) {
  if (ch._freq == null || !ch._pol || ch._pol === "?" || ch._sr == null) {
    throw new Error(`Missing transponder metadata for ${ch.ServiceName} (ServiceID=${ch.ServiceID}, tpIndex=${ch._tpIndex})`);
  }
  const pol = ch._pol.toLowerCase();
  const msys = ch.ModulationSystem === 1 ? "dvbs2" : "dvbs";
  const mtype = MTYPE[ch.ModulationType] ?? "qpsk";
  const ro = ch.RollOff != null ? (ch.RollOff / 100).toFixed(2) : "0.35";
  const plts = ch.PilotTones === 1 ? "on" : "off";
  const apid = ch.AudioArray?.[0]?.PID ?? 0;
  const subtpid = ch.SubtArray?.[0]?.PID ?? 0;
  const dvbSvcId = ch._dvbSvcId ?? ch.ServiceID?.slice(9) ?? "00000";
  const prognumber = parseInt(dvbSvcId, 10) || 0;
  const pids = [ch.VideoPID, apid, ch.TTXPID ?? 8191, subtpid, ch.PMTPID].join(",");

  const q = [
    `alisatid=${ch._satIndex ?? 0}`,
    `freq=${ch._freq}`,
    `pol=${pol}`,
    `msys=${msys}`,
    `mtype=${mtype}`,
    `ro=${ro}`,
    `plts=${plts}`,
    `sr=${ch._sr}`,
    `fec=${ch._fecIdx ?? 0}`,
    `camode=0`,
    `vpid=${ch.VideoPID}`,
    `apid=${apid}`,
    `ttxpid=${ch.TTXPID ?? 8191}`,
    `subtpid=${subtpid}`,
    `pmt=${ch.PMTPID}`,
    `prognumber=${prognumber}`,
    `pids=${pids}`,
  ].join("&");

  return `rtsp://${host}:554/?${q}`;
}

function enrich(channels, transponders, satellites) {
  const tpMap = new Map(transponders.map(t => [t.TPIndex, t]));
  const satMap = new Map(satellites.map(s => [s.SatIndex, s]));

  return channels.map(ch => {
    const { satIndex, tpIndex, dvbSvcId } = decodeServiceId(ch.ServiceID);
    const sat = satMap.get(satIndex) ?? {};
    const tp = tpMap.get(tpIndex) ?? {};
    return {
      ...ch,
      _satIndex: satIndex,
      _satName: sat.SatName ?? "Unknown",
      _satAngle: sat.SatAngle != null ? sat.SatAngle / 10 : null,
      _satDir: sat.SatDir === 1 ? "E" : "W",
      _tpIndex: tpIndex,
      _freq: tp.Freq ?? null,
      _sr: tp.SR ?? null,
      _pol: POL[tp.POL] ?? "?",
      _fec: FEC[tp.FEC] ?? "?",
      _fecIdx: tp.FEC ?? 0,
      _mod: MOD[ch.ModulationSystem] ?? "?",
      _dvbSvcId: dvbSvcId,
    };
  });
}

// ─────────────────────────── Receiver TCP client ─────────────────────────────

class ReceiverSession extends EventEmitter {
  constructor(host, port) {
    super();
    this.host = host;
    this.port = port;
    this.socket = null;
    this._buf = Buffer.alloc(0);
    this._greetingDone = false;
    this._greetingBuf = Buffer.alloc(0);
    // Queue used only by the persistent session (queryQueued).
    // Throwaway sessions (fetchAll, RTSP pre-connect) use query() directly
    // because they issue requests sequentially from a single async call chain
    // and do not need serialisation.
    this._queryQueue = [];
    this._busy = false;
    this._pendingSock = null;
    this._abortConnect = null;
    this._abortActiveQuery = null;
  }

  connect() {
    return new Promise((resolve, reject) => {
      let settled = false;
      const sock = net.createConnection({ host: this.host, port: this.port, timeout: 10000 });
      this._pendingSock = sock;

      const finishReject = (err) => {
        if (settled) return;
        settled = true;
        this._pendingSock = null;
        this._abortConnect = null;
        reject(err);
      };

      this._abortConnect = () => {
        sock.removeAllListeners();
        sock.destroy();
        finishReject(new Error("Connection cancelled"));
      };

      const onConnectError = (err) => finishReject(err);
      const onConnectTimeout = () => {
        sock.destroy();
        finishReject(new Error("Connection timed out"));
      };
      sock.once("error", onConnectError);
      sock.once("timeout", onConnectTimeout);
      sock.once("connect", () => {
        if (settled) return;
        settled = true;
        this._pendingSock = null;
        this._abortConnect = null;
        sock.removeListener("error", onConnectError);
        sock.removeListener("timeout", onConnectTimeout);
        sock.setTimeout(0); // timeout above is only for TCP handshake, not idle lifetime
        sock.setNoDelay(true);
        sock.on("error", err => this.emit("error", err));
        this.socket = sock;
        resolve();
      });
      sock.on("data", chunk => this._onData(chunk));
      sock.on("close", () => {
        this.emit("close");
        if (this._abortActiveQuery) {
          const abortFn = this._abortActiveQuery;
          this._abortActiveQuery = null;
          abortFn(new Error("Session closed"));
        }
        // Reject any queued operations so callers don't hang forever
        for (const { reject: rej } of this._queryQueue) {
          rej(new Error("Session closed"));
        }
        this._queryQueue = [];
        this._busy = false;
      });
    });
  }

  _onData(chunk) {
    if (!this._greetingDone) {
      this._greetingBuf = Buffer.concat([this._greetingBuf, chunk]);
      if (this._greetingBuf.length >= GREETING_BYTES) {
        this._buf = this._greetingBuf.slice(GREETING_BYTES);
        this._greetingBuf = Buffer.alloc(0);
        this._greetingDone = true;
        this._tryParse();
      }
      return;
    }
    this._buf = Buffer.concat([this._buf, chunk]);
    this._tryParse();
  }

  _tryParse() {
    while (true) {
      const idx = this._buf.indexOf(FRAME_MAGIC);
      if (idx === -1 || this._buf.length < idx + 16) break;
      const compLen = this._buf.readUInt32LE(idx + 4);
      const reqId = this._buf.readUInt32LE(idx + 8);
      const dataStart = idx + 16;
      if (this._buf.length < dataStart + compLen) break;
      const compressed = this._buf.slice(dataStart, dataStart + compLen);
      this._buf = this._buf.slice(dataStart + compLen);
      if (compLen === 0) {
        this.emit("frame", reqId, null);
        continue;
      }
      try {
        const raw = zlib.inflateSync(compressed);
        const data = JSON.parse(raw.toString("utf8"));
        this.emit("frame", reqId, data);
      } catch (e) {
        this.emit("error", new Error(`Frame parse error req=${reqId}: ${e.message}`));
      }
    }
  }

  send(buf) {
    return new Promise((resolve, reject) => {
      if (!this.socket || this.socket.destroyed) return reject(new Error("Socket not connected"));
      this.socket.write(buf, err => err ? reject(err) : resolve());
    });
  }

  close() {
    if (this._abortConnect) {
      try { this._abortConnect(); } catch (_) { }
    }
    if (this._pendingSock) {
      try { this._pendingSock.destroy(); } catch (_) { }
      this._pendingSock = null;
    }
    if (this.socket) { this.socket.destroy(); this.socket = null; }
  }

  /**
   * Simple query: send reqBuf and wait for the FIRST frame with matching reqId.
   * Safe for throwaway sessions where the caller is the only sender (no
   * concurrent queries that could intercept each other's responses).
   * This is the original behaviour from the un-modified server.js.
   */
  query(reqId, reqBuf, timeoutMs = 30000) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.removeListener("frame", onFrame);
        reject(new Error(`Timeout req=${reqId}`));
      }, timeoutMs);
      const onFrame = (id, data) => {
        if (id !== reqId) return;
        this.removeListener("frame", onFrame);
        clearTimeout(timer);
        resolve(data);
      };
      this.on("frame", onFrame);
      this.send(reqBuf).catch(err => {
        this.removeListener("frame", onFrame);
        clearTimeout(timer);
        reject(err);
      });
    });
  }

  /**
   * Queued query: serialises requests so that concurrent callers on the
   * SAME socket (e.g. now-playing poll arriving while a keepalive is in
   * flight on the persistent session) don't steal each other's frames.
   * Use this only on the persistent session.
   */
  queryQueued(reqId, reqBuf, timeoutMs = 30000) {
    return new Promise((resolve, reject) => {
      this._queryQueue.push({ reqId, reqBuf, timeoutMs, resolve, reject });
      this._drainQueue();
    });
  }

  _drainQueue() {
    if (this._busy || this._queryQueue.length === 0) return;
    this._busy = true;
    const { reqId, reqBuf, timeoutMs, resolve, reject } = this._queryQueue.shift();
    let settled = false;

    const cleanup = () => {
      this.removeListener("frame", onFrame);
      clearTimeout(timer);
      if (this._abortActiveQuery === abortCurrent) this._abortActiveQuery = null;
      this._busy = false;
    };

    const abortCurrent = (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };
    this._abortActiveQuery = abortCurrent;

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanup();
      this._drainQueue();
      reject(new Error(`Timeout req=${reqId}`));
    }, timeoutMs);

    const onFrame = (id, data) => {
      if (id !== reqId || settled) return;
      settled = true;
      cleanup();
      this._drainQueue();
      resolve(data);
    };
    this.on("frame", onFrame);
    this.send(reqBuf).catch(err => {
      if (settled) return;
      settled = true;
      cleanup();
      this._drainQueue();
      reject(err);
    });
  }
}

// ─────────────────────────── Persistent control session ──────────────────────
//
// Instead of opening a new TCP connection for every keepalive / now-playing poll
// / channel switch, we keep ONE authenticated session alive for the duration of
// the app's connected state.  A reconnect is attempted automatically if the STB
// closes the socket (e.g. after a long idle period).

let persistentSess = null;   // ReceiverSession | null
let persistentHost = null;
let persistentPort = null;
let _kaTimer = null;   // setInterval handle for req=26 keepalives
let _sessionBusy = false;  // true while fetch/channel-switch owns the session
let activeFetch = null;    // { host, port, cancelled, sess } | null

function createCancelError() {
  const err = new Error("Channel loading cancelled");
  err.cancelled = true;
  return err;
}

async function openPersistentSession(host, port, fetchCtx = null) {
  if (fetchCtx?.cancelled) throw createCancelError();
  if (
    persistentSess &&
    persistentSess.socket &&
    !persistentSess.socket.destroyed &&
    persistentHost === host &&
    Number(persistentPort) === Number(port)
  ) {
    if (fetchCtx) fetchCtx.sess = persistentSess;
    return persistentSess;
  }
  const hadPrevious = Boolean(persistentSess || activeStream);
  if (activeStream) {
    try { await stopStream(persistentSess); } catch (_) { }
  }
  closePersistentSession();
  if (hadPrevious) await new Promise(r => setTimeout(r, 150));
  if (fetchCtx?.cancelled) throw createCancelError();
  persistentHost = host;
  persistentPort = port;

  const sess = new ReceiverSession(host, port);
  if (fetchCtx) fetchCtx.sess = sess;

  try {
    await sess.connect();
    if (fetchCtx?.cancelled) throw createCancelError();
    await sess.send(buildAuth("", randomUUID()));
    if (fetchCtx?.cancelled) throw createCancelError();

    // PCAP-verified behaviour when STB has reached its max-connections limit:
    //   1. STB accepts the TCP SYN and sends the 108-byte greeting (normal)
    //   2. STB receives our auth frame and sends only a TCP ACK — no data
    //   3. STB then sits silent forever — no FIN, no RST, no error frame
    //
    // Detection: send a req=26 keepalive probe immediately after auth.
    // On a live session the STB acks req=26 with an empty GCDH frame in <200ms.
    // If no frame arrives within 2000ms the STB ignored us → max connections.
    await new Promise((resolve, reject) => {
      const PROBE_TIMEOUT = 2000;
      let resolved = false;

      const done = (err) => {
        if (resolved) return;
        resolved = true;
        clearTimeout(timer);
        sess.removeListener("frame", onFrame);
        sess.removeListener("close", onClose);
        if (err) {
          // Clean up so getSession() doesn't loop trying to reconnect
          persistentHost = null;
          persistentPort = null;
          reject(err);
        } else {
          resolve();
        }
      };

      const timer = setTimeout(() => {
        done(new Error(
          "Receiver did not respond after auth — " +
          "another client may already be connected (maximum connections reached). " +
          "Disconnect the other client and try again."
        ));
      }, PROBE_TIMEOUT);

      // Any frame response means the STB accepted us
      const onFrame = () => done(null);
      const onClose = () => {
        if (fetchCtx?.cancelled) return done(createCancelError());
        done(new Error(
          "Receiver closed the connection after auth — " +
          "another client is already connected (maximum connections reached). " +
          "Disconnect the other client and try again."
        ));
      };
      sess.on("frame", onFrame);
      sess.once("close", onClose);

      // Send the probe — req=26 (keepalive) gets an immediate empty ack frame
      sess.send(buildKeepAlive()).catch(err => done(err));
    });
  } catch (err) {
    sess.close();
    if (persistentHost === host) {
      persistentHost = null;
      persistentPort = null;
    }
    if (fetchCtx?.cancelled && !err.cancelled) throw createCancelError();
    throw err;
  }

  sess.on("error", err => {
    console.warn("  ⚠ Persistent session error:", err.message);
  });

  sess.on("close", () => {
    if (persistentSess === sess) {
      persistentSess = null;
      console.log("  ⚠ Persistent session closed — will reconnect on next request");
    }
  });

  // Track unsolicited STB push frames (e.g. req=2001 fired when physical remote switches TV channel)
  let remoteSyncPending = false;
  sess.on("frame", (reqId) => {
    if (reqId === 2009 && activeStream?.externalSwitch) {
      const sw = activeStream.externalSwitch;
      const extAt = Date.now() + 9000;
      if (extAt > sw.readyAt) sw.readyAt = extAt;
      sw.isSatChange = true;
      return;
    }
    if (reqId !== 2001 || _sessionBusy || !cache || remoteSyncPending) return;
    remoteSyncPending = true;
    setTimeout(async () => {
      try {
        if (_sessionBusy || persistentSess !== sess || !sess.socket || sess.socket.destroyed) return;
        const tvCh = await syncCurrentPlayingFromStb(sess, { allowPageScan: false });
        if (tvCh && activeStream && tvCh._tpIndex !== activeStream.channel?._tpIndex) {
          await beginExternalSwitch(activeStream, tvCh);
        }
      } catch (_) {
      } finally {
        remoteSyncPending = false;
      }
    }, 250);
  });

  persistentSess = sess;
  console.log(`  ✔ Persistent session open → ${host}:${port}`);

  // req=26 every 3 s — keeps the STB from dropping us AND keeps the stream alive
  _kaTimer = setInterval(async () => {
    if (_sessionBusy || persistentSess?._busy) return;  // fetch/switch/query owns the session; skip
    try {
      if (persistentSess) await persistentSess.send(buildKeepAlive());
    } catch (e) {
      console.warn("  keepalive send failed:", e.message);
    }
  }, 3000);

  return sess;
}

function closePersistentSession() {
  if (_kaTimer) { clearInterval(_kaTimer); _kaTimer = null; }
  if (persistentSess) { persistentSess.close(); persistentSess = null; }
  persistentHost = null;
  persistentPort = null;
}

/**
 * Returns the live persistent session, reconnecting if needed.
 * Never opens a fresh session if host/port haven't been set yet.
 */
async function getSession() {
  if (!persistentHost) throw new Error("Not connected to any receiver");
  if (persistentSess && persistentSess.socket && !persistentSess.socket.destroyed) {
    return persistentSess;
  }
  console.log("  ↺ Reconnecting persistent session…");
  return openPersistentSession(persistentHost, persistentPort);
}

function isStbStandby(stb) {
  if (!stb || typeof stb !== "object") return false;
  for (const [rawKey, rawVal] of Object.entries(stb)) {
    const k = rawKey.toLowerCase().replace(/[\s_-]+/g, "");
    const v = String(rawVal ?? "").trim().toLowerCase();
    if (/standby/.test(k)) {
      if (v === "1" || v === "true" || v === "on" || v === "yes" || v === "standby") return true;
    }
    if (k === "powermode" || k === "powerstate" || k === "powerstatus" || k === "poweron" || k === "power" || k === "stbstatus") {
      if (v === "0" || v === "false" || v === "off" || v === "standby") return true;
    }
  }
  return false;
}

async function queryStbStatus(sess) {
  let req14 = null;
  let req15 = null;
  try {
    const r14 = await sess.queryQueued(14, buildReq(14), 2500);
    req14 = Array.isArray(r14) ? r14[0] : r14;
  } catch (_) { }
  try {
    const r15 = await sess.queryQueued(15, buildReq(15), 2500);
    req15 = Array.isArray(r15) ? r15[0] : r15;
  } catch (_) { }

  const combined = { ...(req15 || {}), ...(req14 || {}) };
  if (isStbStandby(combined)) return { state: "off", info: combined, explicit: true };
  if (combined.PowerMode === 1 || String(combined.PowerMode) === "1") {
    return { state: "on", info: combined, explicit: true };
  }
  return { state: "unknown", info: combined, explicit: false };
}

function setDevicePowerState(host, powerState) {
  if (!host) return;
  const dev = discoveredDevices.get(host);
  if (dev) dev.powerState = powerState;
  if (cache && persistentHost === host) cache.powerState = powerState;
}

// ─────────────────────────── RTSP client + RTP proxy ─────────────────────────

class RtspSession {
  constructor(host, port = 554) {
    this.host = host;
    this.port = port;
    this.socket = null;
    this.session = null;
    this.cseq = -1;
    this._buf = Buffer.alloc(0);
  }

  connect() {
    return new Promise((resolve, reject) => {
      const sock = net.createConnection({ host: this.host, port: this.port, timeout: 8000 });
      const onConnectError = (err) => reject(err);
      const onConnectTimeout = () => {
        sock.destroy();
        reject(new Error("RTSP connect timeout"));
      };
      sock.once("error", onConnectError);
      sock.once("timeout", onConnectTimeout);
      sock.once("connect", () => {
        sock.removeListener("error", onConnectError);
        sock.removeListener("timeout", onConnectTimeout);
        sock.setTimeout(0); // do not auto-destroy idle RTSP socket while UDP RTP flows
        sock.setNoDelay(true);
        sock.on("error", err => {
          if (this.socket === sock && sock.listenerCount("error") <= 1) {
            console.warn("RTSP socket error:", err.message);
          }
        });
        this.socket = sock;
        resolve();
      });
      sock.on("data", chunk => { this._buf = Buffer.concat([this._buf, chunk]); });
    });
  }

  request(method, url, extraHeaders = {}) {
    return new Promise((resolve, reject) => {
      if (!this.socket || this.socket.destroyed) {
        return reject(new Error(`RTSP ${method} → socket not connected`));
      }
      const seq = ++this.cseq;
      const hdrs = [["CSeq", seq]];
      if (this.session) hdrs.push(["Session", this.session]);
      for (const entry of Object.entries(extraHeaders)) hdrs.push(entry);
      hdrs.push(["User-Agent", "RTSPClientLib/Java"]);
      const msg = [
        `${method} ${url} RTSP/1.0`,
        ...hdrs.map(([k, v]) => `${k}: ${v}`),
        "", "",
      ].join("\r\n");

      this._buf = Buffer.alloc(0);
      let settled = false;

      const cleanup = () => {
        clearTimeout(deadline);
        this.socket?.removeListener("data", onData);
        this.socket?.removeListener("close", onClose);
        this.socket?.removeListener("error", onError);
      };
      const fail = (err) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(err);
      };
      const onClose = () => fail(new Error(`RTSP ${method} → connection closed`));
      const onError = (err) => fail(new Error(`RTSP ${method} → ${err.message}`));
      const onData = () => {
        if (settled) return;
        const s = this._buf.toString("utf8");
        const headerEnd = s.indexOf("\r\n\r\n");
        if (headerEnd === -1) return;
        settled = true;
        cleanup();
        const lines = s.slice(0, headerEnd).split("\r\n");
        const status = parseInt((lines[0].split(" ")[1]) ?? "0", 10);
        const headers = {};
        for (const l of lines.slice(1)) {
          const c = l.indexOf(":");
          if (c > 0) headers[l.slice(0, c).trim().toLowerCase()] = l.slice(c + 1).trim();
        }
        if (status < 200 || status >= 300) {
          return reject(new Error(`RTSP ${method} → ${status}`));
        }
        if (headers["session"]) this.session = headers["session"].split(";")[0];
        resolve({ status, headers });
      };

      const deadline = setTimeout(() => fail(new Error(`RTSP ${method} → timeout`)), 8000);
      this.socket.on("data", onData);
      this.socket.once("close", onClose);
      this.socket.once("error", onError);
      this.socket.write(msg);
      // In case data arrived synchronously or buffered
      if (this._buf.length > 0) onData();
    });
  }

  keepalive() { return this.request("OPTIONS", "*"); }
  setup(rtspUrl) {
    return this.request("SETUP", rtspUrl, {
      "Transport": `RTP/AVP;unicast;client_port=${RTP_PORT}-${RTCP_PORT}`,
    });
  }
  play(streamUrl) { return this.request("PLAY", streamUrl); }

  async teardown(setupUrl) {
    try { await this.request("TEARDOWN", setupUrl, { "Connection": "close" }); } catch (_) { }
    this.socket?.destroy();
    this.socket = null;
  }
}

/**
 * Strip RFC 3550 RTP header (fixed 12B + CSRC list + optional extension + optional padding)
 * and return the underlying MPEG-TS payload subarray, or null if malformed/empty.
 */
function extractRtpPayload(msg) {
  if (!msg || msg.length <= 12) return null;
  const v = msg[0] >> 6;
  if (v !== 2) return null;
  const cc = msg[0] & 0x0f;
  const hasExt = (msg[0] & 0x10) !== 0;
  const hasPad = (msg[0] & 0x20) !== 0;
  let offset = 12 + cc * 4;
  if (hasExt) {
    if (msg.length < offset + 4) return null;
    const extWords = msg.readUInt16BE(offset + 2);
    offset += 4 + extWords * 4;
  }
  let end = msg.length;
  if (hasPad) {
    const padLen = msg[msg.length - 1];
    if (padLen > 0 && padLen <= end - offset) end -= padLen;
  }
  return end > offset ? msg.subarray(offset, end) : null;
}

// Active stream state
let activeStream = null;  // { rtspSess, udpSock, rtcpSock, setupUrl, clients, channel }
// True when the STB has an active RTSP session that needs TEARDOWN before a new SETUP.
// Set to true when we open the persistent session (STB is always playing something on boot).
// Reset to false inside stopStream(), set back to true inside startStream().
let stbHasActiveRtsp = false;

async function teardownRtspOnly(stream) {
  if (!stream || stream.rtspTornDown) return;
  stream.rtspTornDown = true;
  stbHasActiveRtsp = false;
  const { rtspSess, udpSock, rtcpSock, setupUrl, clients, ffmpegProcs } = stream;
  for (const res of clients) { try { res.end(); } catch (_) { } }
  clients.clear();
  for (const proc of ffmpegProcs || []) { try { proc.kill(); } catch (_) { } }
  ffmpegProcs?.clear();
  try { await rtspSess.teardown(setupUrl); } catch (_) { }
  try { udpSock.close(); } catch (_) { }
  try { rtcpSock?.close(); } catch (_) { }
}

async function beginExternalSwitch(stream, tvCh) {
  if (!stream || !tvCh) return;
  const isSatChange = Boolean(
    tvCh._satIndex != null &&
    stream.channel?._satIndex != null &&
    tvCh._satIndex !== stream.channel._satIndex
  );
  const waitMs = isSatChange ? 18000 : 8000;
  const prevTargetSid = stream.externalSwitch?.channel?.ServiceID;

  if (!stream.externalSwitch || prevTargetSid !== tvCh.ServiceID) {
    console.log(`  ↻ STB remote switched → ${tvCh.ServiceName} (${tvCh.ServiceID}, satChange=${isSatChange}); settling ${waitMs / 1000}s`);
    stream.externalSwitch = {
      channel: tvCh,
      isSatChange,
      waitMs,
      readyAt: Date.now() + waitMs,
    };
  }
  await teardownRtspOnly(stream);
}

async function stopStream(sess, { skip1012 = false } = {}) {
  stbHasActiveRtsp = false;   // mark before async ops so re-entrant calls don't double-teardown
  if (!activeStream) {
    // No local proxy running, but STB may still have an RTSP session open.
    // Send req=1012 and wait briefly for its ack so it doesn't race with req=1000.
    if (sess && !skip1012) await sess.queryQueued(1012, buildStreamStop(), 2000).catch(() => { });
    return;
  }
  const stream = activeStream;
  activeStream = null;
  if (stream.rtspTornDown) return;
  const { rtspSess, udpSock, rtcpSock, setupUrl, clients, ffmpegProcs } = stream;
  for (const res of clients) { try { res.end(); } catch (_) { } }
  clients.clear();
  for (const proc of ffmpegProcs || []) { try { proc.kill(); } catch (_) { } }
  ffmpegProcs?.clear();
  await Promise.allSettled([
    rtspSess.teardown(setupUrl),
    (sess && !skip1012) ? sess.queryQueued(1012, buildStreamStop(), 2000) : Promise.resolve(),
  ]);
  try { udpSock.close(); } catch (_) { }
  try { rtcpSock?.close(); } catch (_) { }
  console.log("  ■ Stream stopped");
}

function bindUdp(sock, port) {
  return new Promise((resolve, reject) => {
    const cleanup = () => sock.removeListener("error", onError);
    const onError = (err) => { cleanup(); reject(err); };
    sock.once("error", onError);
    sock.bind(port, "0.0.0.0", () => {
      cleanup();
      resolve();
    });
  });
}

/**
 * Start streaming a channel.
 *
 * Latency optimisations applied here:
 *  1. TEARDOWN + req=1012 are issued in parallel (unchanged from original).
 *  2. While TEARDOWN is in flight we pre-connect a fresh RTSP TCP socket so
 *     that by the time TEARDOWN completes we're ready to SETUP immediately.
 *  3. The 500 ms "STB free slot" wait is dropped for same-transponder switches
 *     (no tune needed → STB didn't change anything on the RF side).
 *  4. The req=2001 tune wait uses a 5 s fast-path timeout that is extended to
 *     15 s only if 2001 hasn't arrived yet.  Most same-satellite TP switches
 *     lock in < 3 s.
 */
let _activeSwitchId = 0;

async function startStream(host, ch, sess, { needsTune, needsSatSwitch, newSatIndex, sendChannelChange, fromExternalSwitch = false }) {
  const switchId = ++_activeSwitchId;
  const rtspUrl = buildRtspUrl(host, ch);
  const tvServiceIdAtStart = (sendChannelChange || fromExternalSwitch)
    ? ch.ServiceID
    : (cache?.channels?.find(c => c.Playing === 1)?.ServiceID ?? ch.ServiceID ?? null);

  // ── Tear down previous stream (skip req=1012 if STB remote already tuned itself) ──
  if (activeStream || stbHasActiveRtsp) await stopStream(sess, { skip1012: Boolean(fromExternalSwitch) });

  // ── Pre-connect RTSP socket only when no slow motorized dish move is needed ──
  // During cross-satellite dish rotation, a pre-opened TCP:554 socket sits idle
  // for 15-40s and gets closed by the STB ("RTSP SETUP -> connection closed").
  let earlyRtsp = null;
  const earlyRtspPromise = !needsSatSwitch
    ? (async () => {
      const r = new RtspSession(host);
      await r.connect();
      earlyRtsp = r;
    })().catch(() => { earlyRtsp = null; })
    : Promise.resolve();

  // Hold the busy flag for satellite switch + tune + RTSP setup so the 3s
  // keepalive timer doesn't interleave req=26 mid-sequence.
  _sessionBusy = true;
  let rtspSess = null;
  const udpSock = dgram.createSocket("udp4");
  const rtcpSock = dgram.createSocket("udp4");
  let got2009Any = false;

  try {
    // Fast pre-check: if STB explicitly reports PowerMode=0 / Standby, fail immediately without waiting on dish/RTSP
    try {
      const preStatus = await queryStbStatus(sess);
      if (preStatus.state === "off") {
        setDevicePowerState(host, "off");
        const offErr = new Error("Receiver is turned off (standby)");
        offErr.receiverOff = true;
        throw offErr;
      }
    } catch (preErr) {
      if (preErr.receiverOff) throw preErr;
    }

    // ── Satellite switch ─────────────────────────────────────────────
    if (needsSatSwitch) {
      const SAT_TIMEOUT_MS = 120000;
      sendSSE(sseClients, "sat-switching", { satIndex: newSatIndex, satName: ch._satName || "", timeoutMs: SAT_TIMEOUT_MS });
      await sess.queryQueued(1060, buildSatSwitch(newSatIndex), SAT_TIMEOUT_MS);

      await new Promise((resolve, reject) => {
        let got2009 = false;
        const start = Date.now();

        const cleanup = () => {
          clearTimeout(timer);
          clearInterval(ticker);
          sess.removeListener("frame", onFrame);
          sess.removeListener("close", onClose);
        };
        const timer = setTimeout(() => {
          cleanup();
          const err = new Error(`Satellite switch timeout after ${SAT_TIMEOUT_MS / 1000}s`);
          err.dishTimeout = true;
          reject(err);
        }, SAT_TIMEOUT_MS);
        const onClose = () => {
          cleanup();
          const err = new Error("Session closed during satellite switch");
          err.controlLost = true;
          reject(err);
        };
        const ticker = setInterval(() => {
          if (switchId !== _activeSwitchId) {
            cleanup();
            const err = new Error("Channel switch superseded");
            err.superseded = true;
            reject(err);
            return;
          }
          const elapsed = Date.now() - start;
          sendSSE(sseClients, "sat-progress", {
            elapsed, timeoutMs: SAT_TIMEOUT_MS, got2009,
            message: got2009 ? "Dish moving, waiting for signal lock…" : "Rotating dish, waiting for signal lock…",
          });
        }, 1000);
        const onFrame = (id) => {
          if (id === 2009) {
            got2009 = true;
            got2009Any = true;
            sendSSE(sseClients, "sat-progress", { elapsed: Date.now() - start, timeoutMs: SAT_TIMEOUT_MS, got2009: true, message: "Dish moving…" });
          }
          if (id === 2001) {
            cleanup();
            sendSSE(sseClients, "sat-locked", { elapsed: Date.now() - start });
            resolve();
          }
        };
        sess.on("frame", onFrame);
        sess.once("close", onClose);
      });
    }

    if (switchId !== _activeSwitchId) {
      const err = new Error("Channel switch superseded");
      err.superseded = true;
      throw err;
    }

    // ── Tell STB to switch TV service (req=1000) only when requested / tuning ──
    if (sendChannelChange) {
      await sess.queryQueued(1000, buildChannelChange(ch.ServiceID), needsSatSwitch ? 60000 : 15000);
    }

    if (needsTune) {
      // Cross-transponder: wait for async req=2001 lock push (8s normal, extended up to 90s if dish is still moving)
      await new Promise((resolve) => {
        const start = Date.now();
        let maxWait = needsSatSwitch ? 20000 : 8000;
        let lockTicker = null;
        const cleanup = () => {
          clearTimeout(timer);
          if (lockTicker) clearInterval(lockTicker);
          sess.removeListener("frame", onFrame);
          sess.removeListener("close", cleanup);
        };
        let timer = setTimeout(() => { cleanup(); resolve(); }, maxWait);
        const onFrame = (id) => {
          if (id === 2009) {
            got2009Any = true;
            // Dish is actively moving: extend lock wait up to 90s total from start
            const remaining = Math.max(5000, 90000 - (Date.now() - start));
            clearTimeout(timer);
            timer = setTimeout(() => { cleanup(); resolve(); }, remaining);
            if (!lockTicker) {
              lockTicker = setInterval(() => {
                sendSSE(sseClients, "sat-progress", {
                  elapsed: Date.now() - start, timeoutMs: 90000, got2009: true, message: "Dish moving…",
                });
              }, 1000);
            }
          }
          if (id === 2001) {
            if (got2009Any) sendSSE(sseClients, "sat-locked", { elapsed: Date.now() - start });
            cleanup();
            resolve();
          }
        };
        sess.on("frame", onFrame);
        sess.once("close", cleanup);
      });
      // Confirm current service (req=3) — fire-and-forget
      sess.send(buildGetCurrentServiceId()).catch(() => { });
    }

    if (switchId !== _activeSwitchId) {
      const err = new Error("Channel switch superseded");
      err.superseded = true;
      throw err;
    }

    // ── UDP receive sockets ───────────────────────────────────────────
    // The Android app asks for RTP/RTCP 10022-10023. Bind both before SETUP so
    // Windows does not answer early receiver packets with ICMP port-unreachable.
    await Promise.all([
      bindUdp(udpSock, RTP_PORT),
      bindUdp(rtcpSock, RTCP_PORT),
    ]);
    udpSock.on("error", e => console.warn("RTP socket error:", e.message));
    rtcpSock.on("error", e => console.warn("RTCP socket error:", e.message));

    // ── RTSP SETUP → PLAY ───────────────────────────────────────────
    await earlyRtspPromise;
    rtspSess = (earlyRtsp?.socket && !earlyRtsp.socket.destroyed) ? earlyRtsp : new RtspSession(host);
    if (!rtspSess.socket || rtspSess.socket.destroyed) await rtspSess.connect();

    // Short pause after a tune or external-switch req=1000 refresh so the STB
    // TV pipeline & RF front-end settle before we hit it with RTSP SETUP.
    if (needsTune || (sendChannelChange && fromExternalSwitch)) {
      await new Promise(r => setTimeout(r, needsSatSwitch ? 450 : (fromExternalSwitch ? 400 : 200)));
    }

    let setupResp;
    const maxRetries = needsSatSwitch ? 5 : ((needsTune || fromExternalSwitch) ? 2 : 0);
    for (let attempt = 0; ; attempt++) {
      try {
        setupResp = await rtspSess.setup(rtspUrl);
        break;
      } catch (setupErr) {
        if (switchId !== _activeSwitchId) {
          const err = new Error("Channel switch superseded");
          err.superseded = true;
          throw err;
        }
        if (attempt >= maxRetries || !/RTSP /i.test(setupErr.message)) {
          throw setupErr;
        }
        try { rtspSess.socket?.destroy(); } catch (_) { }
        const waitMs = 1200 + attempt * 1000;
        if (needsSatSwitch) {
          sendSSE(sseClients, "sat-progress", {
            elapsed: waitMs, timeoutMs: 30000, got2009: got2009Any,
            message: "Waiting for satellite signal lock…",
          });
        }
        await new Promise(r => setTimeout(r, waitMs));
        rtspSess = new RtspSession(host);
        await rtspSess.connect();
      }
    }
    const streamID = setupResp.headers["com.ses.streamid"] ?? "1";
    const streamUrl = `rtsp://${host}:554/stream=${streamID}`;
    await rtspSess.play(streamUrl);

    // req=1009 after PLAY (PCAP-verified)
    await sess.send(buildStreamNotify(ch.ServiceID));
  } catch (e) {
    try { udpSock.close(); } catch (_) { }
    try { rtcpSock.close(); } catch (_) { }
    try { rtspSess?.socket?.destroy(); } catch (_) { }
    if (e.superseded || e.dishTimeout || e.controlLost) throw e;

    // Distinguish dish/signal timeout vs actual receiver standby
    if (/Timeout req=(1000|1060)/i.test(e.message) && (needsSatSwitch || got2009Any)) {
      e.dishTimeout = true;
      throw e;
    }

    if (/RTSP /i.test(e.message) && sess?.socket && !sess.socket.destroyed) {
      try {
        const stbStatus = await queryStbStatus(sess);
        if (stbStatus.state === "off") {
          setDevicePowerState(host, "off");
          e.receiverOff = true;
        } else if (needsSatSwitch || got2009Any) {
          e.dishTimeout = true;
        } else {
          await sess.queryQueued(26, buildKeepAlive(), 2000);
          let switchedAway = false;
          try {
            const tvNow = await syncCurrentPlayingFromStb(sess, { allowPageScan: false });
            if (tvNow && tvNow._tpIndex !== ch._tpIndex) switchedAway = true;
          } catch (_) { }
          if (!switchedAway && !fromExternalSwitch && stbStatus.state !== "on") {
            setDevicePowerState(host, "off");
            e.receiverOff = true;
          }
        }
      } catch (_) { }
    }
    throw e;
  } finally {
    _sessionBusy = false;
  }

  const targetVideoPid = Number(ch.VideoPID) || 0;
  const targetAudioPids = new Set(
    (Array.isArray(ch.AudioArray) ? ch.AudioArray : [])
      .map(a => Number(a?.PID))
      .filter(p => p > 0 && p < 8191)
  );
  const targetPmtPid = Number(ch.PMTPID) || 0;
  const isValidPid = (p) => p > 0 && p < 8191;

  const clients = new Set();
  const ffmpegProcs = new Set();
  const streamState = {
    rtspSess,
    udpSock,
    rtcpSock,
    setupUrl: rtspUrl,
    clients,
    ffmpegProcs,
    channel: ch,
    host,
    needsSatSwitch: Boolean(needsSatSwitch),
    needsTune: Boolean(needsTune),
    got2009: got2009Any,
    tvServiceIdAtStart,
    externalChannelChange: null,
    rtspClosed: false,
    startedAt: Date.now(),
    firstRtpAt: 0,
    rtpPacketCount: 0,
    lastRtpAt: 0,
    clearAvPackets: 0,
    scrambledAvPackets: 0,
    psiPackets: 0,
    scrambled: false,
  };
  rtspSess.socket?.once("close", () => { streamState.rtspClosed = true; });

  udpSock.on("message", (msg) => {
    const ts = extractRtpPayload(msg);
    if (!ts) return;
    const now = Date.now();
    if (!streamState.firstRtpAt) streamState.firstRtpAt = now;
    streamState.rtpPacketCount++;
    streamState.lastRtpAt = now;
    for (let off = 0; off + 188 <= ts.length; off += 188) {
      if (ts[off] !== 0x47) break;
      const pid = ((ts[off + 1] & 0x1f) << 8) | ts[off + 2];
      if (pid === 8191) continue;
      const scram = (ts[off + 3] & 0xc0) >> 6;
      const isAvPid = (isValidPid(targetVideoPid) && pid === targetVideoPid) || targetAudioPids.has(pid);
      if (scram !== 0) {
        if (isAvPid || (pid >= 32 && pid !== targetPmtPid)) streamState.scrambledAvPackets++;
      } else if (isAvPid) {
        streamState.clearAvPackets++;
      } else if (pid < 32 || pid === targetPmtPid) {
        streamState.psiPackets++;
      }
    }
    if (streamState.rtpPacketCount === 1) {
      setDevicePowerState(host, "on");
      console.log(`  ✔ Receiving RTP/MPEG-TS packets on UDP :${RTP_PORT} (${ts.length} bytes)`);
    }
    for (const target of clients) {
      try {
        if (!target.destroyed && !target.writableEnded) target.write(ts);
      } catch (_) { clients.delete(target); }
    }
  });

  activeStream = streamState;
  stbHasActiveRtsp = true;
  const localStreamUrl = `http://127.0.0.1:${activeHttpPort}/stream`;
  console.log(`  ▶ Streaming ${ch.ServiceName}  →  ${localStreamUrl}`);
  return { streamUrl: localStreamUrl, rtspUrl };
}

// ─────────────────────────── Fetch all channel data ──────────────────────────

async function fetchAll(host, port, onProgress, fetchCtx = null) {
  // The STB only allows ONE TCP control connection at a time.
  // Open (or reuse) the persistent session — never open a second connection.
  const sess = await openPersistentSession(host, port, fetchCtx);
  const checkCancelled = () => {
    if (fetchCtx?.cancelled) throw createCancelError();
  };

  _sessionBusy = true;
  try {
    // Sequential queries through the shared session (serialised by queryQueued).
    // Promise.all would deadlock here because the queue only runs one at a time.
    checkCancelled();
    const satRaw = await sess.queryQueued(22, buildReq(22));
    checkCancelled();
    const tpRaw = await sess.queryQueued(24, buildReq(24));
    checkCancelled();
    const stbRaw = await sess.queryQueued(15, buildReq(15));
    checkCancelled();
    let stb14Obj = {};
    try {
      const stb14Raw = await sess.queryQueued(14, buildReq(14), 2500);
      stb14Obj = (Array.isArray(stb14Raw) ? stb14Raw[0] : stb14Raw) || {};
    } catch (_) { }
    checkCancelled();
    const favRaw = await sess.queryQueued(12, buildReq(12));
    checkCancelled();

    const satellites = Array.isArray(satRaw) ? satRaw : [satRaw];
    const transponders = Array.isArray(tpRaw) ? tpRaw : [tpRaw];
    const stbBase = Array.isArray(stbRaw) ? stbRaw[0] : stbRaw;
    const stb = { ...(stbBase || {}), ...stb14Obj };
    const fav = Array.isArray(favRaw) ? favRaw[0] : favRaw;

    const total = stb.ChannelNum ?? 0;
    const channels = [];

    for (let from = 0; from < total; from += PAGE_SIZE) {
      checkCancelled();
      const to = Math.min(from + PAGE_SIZE - 1, total - 1);
      const page = await sess.queryQueued(0, buildPage(from, to));
      checkCancelled();
      if (Array.isArray(page)) channels.push(...page);
      if (onProgress) onProgress(channels.length, total);
    }

    const enriched = enrich(channels, transponders, satellites);

    const bySat = {};
    for (const ch of enriched) {
      (bySat[ch._satName] ??= []).push(ch);
    }
    for (const arr of Object.values(bySat)) {
      arr.sort((a, b) => (a.ServiceIndex ?? 0) - (b.ServiceIndex ?? 0));
      let tvNum = 0;
      let radioNum = 0;
      for (const ch of arr) {
        ch._satIndexNum = ch.Radio ? ++radioNum : ++tvNum;
      }
    }

    const powerState = isStbStandby(stb) ? "off" : "on";
    setDevicePowerState(host, powerState);

    return { stb, powerState, satellites, transponders, fav, channels: enriched, bySat };
  } catch (err) {
    if (fetchCtx?.cancelled) {
      closePersistentSession();
      throw createCancelError();
    }
    throw err;
  } finally {
    _sessionBusy = false;
  }
}

function randomUUID() {
  return "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(/[xy]/g, c => {
    const r = Math.random() * 16 | 0;
    return (c === "x" ? r : (r & 0x3 | 0x8)).toString(16);
  }) + "-02:00:00:00:00:00";
}

// ─────────────────────────── HTTP server ─────────────────────────────────────

const sseClients = new Set();

function sendSSE(clients, event, data) {
  const msg = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const res of clients) {
    try { res.write(msg); } catch (_) { clients.delete(res); }
  }
}

let cache = null;

// Track last-known playing ServiceIndex for fast now-playing queries
let _lastKnownPlayingIdx = null;

function applyPlayingToCache(foundChannel) {
  if (!foundChannel || !cache) return foundChannel;
  const enriched = cache.channels.find(c =>
    (foundChannel.ServiceID && c.ServiceID === foundChannel.ServiceID) ||
    c.ServiceIndex === foundChannel.ServiceIndex
  ) ?? foundChannel;
  for (const ch of cache.channels) {
    ch.Playing = (ch.ServiceID === enriched.ServiceID) ? 1 : 0;
  }
  for (const arr of Object.values(cache.bySat || {})) {
    for (const ch of arr) {
      ch.Playing = (ch.ServiceID === enriched.ServiceID) ? 1 : 0;
    }
  }
  if (enriched.ServiceIndex != null) _lastKnownPlayingIdx = enriched.ServiceIndex;
  return enriched;
}

async function syncCurrentPlayingFromStb(sess, { allowPageScan = true } = {}) {
  if (!cache || !sess) return null;

  // Fast path 1: req=3 returns the active TV ServiceID directly (~40ms, zero page scans)
  try {
    const raw3 = await sess.queryQueued(3, buildGetCurrentServiceId(), 3000);
    const sid = (Array.isArray(raw3) ? raw3[0]?.Data : raw3?.Data) ?? null;
    if (typeof sid === "string" && sid.trim().length >= 8) {
      const match = cache.channels.find(c => c.ServiceID === sid.trim());
      if (match) return applyPlayingToCache(match);
    }
  } catch (_) { }

  if (!allowPageScan) return null;

  const total = cache.channels.length;
  let foundChannel = null;

  const fetchPage = async (from, to) => {
    const page = await sess.queryQueued(0, buildPage(from, to), 10000);
    return Array.isArray(page) ? page : [];
  };

  if (_lastKnownPlayingIdx != null && _lastKnownPlayingIdx >= 0 && _lastKnownPlayingIdx < total) {
    const idx = _lastKnownPlayingIdx;
    const from = Math.floor(idx / PAGE_SIZE) * PAGE_SIZE;
    const to = Math.min(from + PAGE_SIZE - 1, total - 1);
    const page = await fetchPage(from, to);
    foundChannel = page.find(c => c.Playing === 1) ?? null;
  }

  if (!foundChannel) {
    for (let from = 0; from < total; from += PAGE_SIZE) {
      const to = Math.min(from + PAGE_SIZE - 1, total - 1);
      const page = await fetchPage(from, to);
      const hit = page.find(c => c.Playing === 1);
      if (hit) { foundChannel = hit; break; }
    }
  }

  return foundChannel ? applyPlayingToCache(foundChannel) : null;
}
let _npPollCount = 0;
const epgCache = new Map(); // serviceId -> { ts, data }
const EPG_CACHE_TTL_MS = 60000;

const server = http.createServer((req, res) => {
  const url = new URL(req.url, `http://localhost:${activeHttpPort}`);
  const pathname = url.pathname;

  // ── SSE progress stream ──────────────────────────────────────────
  if (pathname === "/api/progress") {
    res.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
      "Connection": "keep-alive",
      "Access-Control-Allow-Origin": "*",
    });
    res.write(": connected\n\n");
    sseClients.add(res);
    req.on("close", () => sseClients.delete(res));
    return;
  }

  // ── Connect & fetch ──────────────────────────────────────────────
  if (pathname === "/api/fetch" && req.method === "POST") {
    let body = "";
    req.on("data", d => body += d);
    req.on("end", async () => {
      if (activeFetch && !activeFetch.cancelled) {
        return respond(res, 409, { error: "Channel loading already in progress — cancel first" });
      }
      let params;
      try { params = JSON.parse(body); }
      catch (_) { return respond(res, 400, { error: "Bad JSON" }); }

      const { host, port = RECV_PORT } = params;
      if (!host) return respond(res, 400, { error: "host required" });

      const fetchCtx = { host, port: Number(port), cancelled: false, sess: null };
      activeFetch = fetchCtx;

      res.writeHead(202, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ status: "fetching" }));

      sendSSE(sseClients, "start", { host, port });

      try {
        const data = await fetchAll(host, Number(port), (done, total) => {
          if (!fetchCtx.cancelled) sendSSE(sseClients, "progress", { done, total });
        }, fetchCtx);
        if (fetchCtx.cancelled) throw createCancelError();
        cache = data;
        epgCache.clear();

        // Update last-known playing index from fresh data
        const playing = cache.channels.find(c => c.Playing === 1);
        if (playing) _lastKnownPlayingIdx = playing.ServiceIndex;

        // The STB is always streaming something when we connect — mark so
        // the first channel switch always does a proper TEARDOWN first.
        stbHasActiveRtsp = true;

        sendSSE(sseClients, "done", { ok: true });
      } catch (err) {
        if (err.cancelled || fetchCtx.cancelled) {
          sendSSE(sseClients, "fetch-cancelled", { host, port });
        } else {
          sendSSE(sseClients, "fetch-error", { message: err.message });
        }
      } finally {
        if (activeFetch === fetchCtx) activeFetch = null;
      }
    });
    return;
  }

  // ── Cancel active connect & fetch ────────────────────────────────
  if (pathname === "/api/fetch/cancel" && req.method === "POST") {
    if (activeFetch) {
      activeFetch.cancelled = true;
      try { activeFetch.sess?.close(); } catch (_) { }
    }
    closePersistentSession();
    return respond(res, 200, { ok: true, cancelled: Boolean(activeFetch) });
  }

  // ── Disconnect from current receiver ─────────────────────────────
  if (pathname === "/api/disconnect" && req.method === "POST") {
    (async () => {
      try { await stopStream(persistentSess); } catch (_) { }
      closePersistentSession();
      cache = null;
      _lastKnownPlayingIdx = null;
      epgCache.clear();
      respond(res, 200, { ok: true });
    })();
    return;
  }

  // ── Cached data ──────────────────────────────────────────────────
  if (pathname === "/api/data" && req.method === "GET") {
    if (!cache) return respond(res, 404, { error: "No data — connect first" });
    return respond(res, 200, cache);
  }

  // ── Now-playing (uses persistent session, fast-path page only) ───
  if (pathname === "/api/now-playing" && req.method === "GET") {
    if (!cache) return respond(res, 404, { error: "No data — connect first" });

    const host = url.searchParams.get("host");
    const port = Number(url.searchParams.get("port") || RECV_PORT);
    const checkPower = url.searchParams.get("checkPower") === "1";
    if (!host) {
      const playing = cache.channels.find(c => c.Playing === 1) ?? null;
      return respond(res, 200, { playing, live: false, powerState: cache.powerState || "unknown" });
    }

    (async () => {
      try {
        if (_sessionBusy || activeStream?.externalSwitch) {
          // Session is owned by fetch, channel-switch, or external remote settle wait — return cached value
          const playing = activeStream?.externalSwitch?.channel || cache.channels.find(c => c.Playing === 1) || null;
          return respond(res, 200, { playing, live: false, busy: true, powerState: activeStream?.externalSwitch ? "on" : (cache.powerState || "unknown") });
        }
        const sess = await getSession();
        _npPollCount++;

        let powerState = cache.powerState || "on";
        try {
          const stbStatus = await queryStbStatus(sess);
          if (stbStatus.info && Object.keys(stbStatus.info).length) {
            cache.stb = { ...(cache.stb || {}), ...stbStatus.info };
            if (stbStatus.state === "off") {
              powerState = "off";
            } else if (stbStatus.state === "on" || checkPower || activeStream?.rtpPacketCount > 0) {
              powerState = "on";
            }
          }
        } catch (_) { }
        if (activeStream && activeStream.rtpPacketCount > 0 && powerState !== "off") {
          powerState = "on";
        }
        setDevicePowerState(host, powerState);

        const foundChannel = await syncCurrentPlayingFromStb(sess, { allowPageScan: true });

        respond(res, 200, { playing: foundChannel, live: true, powerState: cache.powerState || "on" });
      } catch (err) {
        const playing = cache.channels.find(c => c.Playing === 1) ?? null;
        respond(res, 200, { playing, live: false, error: err.message, powerState: cache.powerState || "unknown" });
      }
    })();
    return;
  }

  // ── Keepalive — now just confirms the persistent session is alive ─
  // The actual req=26 is already sent every 3 s by the persistent session's
  // setInterval.  This endpoint exists so the frontend can confirm connectivity.
  if (pathname === "/api/keepalive" && req.method === "POST") {
    let body = "";
    req.on("data", d => body += d);
    req.on("end", async () => {
      try {
        const sess = await getSession();
        // Send one extra keepalive on demand (harmless)
        await sess.send(buildKeepAlive());
        return respond(res, 200, { ok: true });
      } catch (err) {
        return respond(res, 500, { error: err.message });
      }
    });
    return;
  }

  // ── Channel change ───────────────────────────────────────────────
  if (pathname === "/api/channel" && req.method === "POST") {
    let body = "";
    req.on("data", d => body += d);
    req.on("end", async () => {
      if (!cache) return respond(res, 503, { error: "No data — connect first" });
      let params;
      try { params = JSON.parse(body); } catch (_) { return respond(res, 400, { error: "Bad JSON" }); }

      const { host, port = RECV_PORT, serviceId, switchTv = false, fromExternalSwitch = false } = params;
      if (!host || !serviceId) return respond(res, 400, { error: "host and serviceId required" });

      const ch = cache.channels.find(c => c.ServiceID === serviceId);
      if (!ch) return respond(res, 404, { error: "Channel not found in cache" });

      try {
        const sess = await getSession();
        if (fromExternalSwitch) {
          await syncCurrentPlayingFromStb(sess, { allowPageScan: false }).catch(() => { });
        }

        const currentlyPlaying = cache.channels.find(c => c.Playing === 1);
        const sameTransponder = fromExternalSwitch
          ? true
          : !!(currentlyPlaying && currentlyPlaying._tpIndex === ch._tpIndex);
        const needsTune = !sameTransponder;
        const needsSatSwitch = needsTune &&
          currentlyPlaying != null &&
          currentlyPlaying._satIndex !== ch._satIndex;
        const sendChannelChange = fromExternalSwitch ? true : Boolean(switchTv || needsTune);

        if (activePopupController?.getState().open && !ch?.Radio) {
          sendSSE(sseClients, "popup-tuning", {
            serviceId,
            channelName: ch.ServiceName || "",
          });
        }

        const { streamUrl, rtspUrl } = await startStream(
          host, ch, sess, {
          needsTune,
          needsSatSwitch,
          newSatIndex: ch._satIndex,
          sendChannelChange,
          fromExternalSwitch,
        }
        );

        // Only update TV Playing flags if we actually switched the TV channel
        if (sendChannelChange || fromExternalSwitch) {
          applyPlayingToCache(ch);
        }

        return respond(res, 200, {
          ok: true, sameTransponder, tvSwitched: Boolean(sendChannelChange || fromExternalSwitch), serviceId,
          channelName: ch.ServiceName,
          rtspUrl,
          streamUrl,
        });
      } catch (err) {
        if (err.superseded) {
          return respond(res, 409, { error: err.message, superseded: true, keepConnected: true });
        }
        if (err.dishTimeout) {
          return respond(res, 504, { error: err.message, dishTimeout: true, keepConnected: true, satName: ch._satName || "" });
        }
        if (err.receiverOff) {
          return respond(res, 503, { error: err.message, receiverOff: true, powerState: "off" });
        }
        const controlLost = Boolean(err.controlLost || /not connected to any receiver|session closed/i.test(err.message));
        return respond(res, 500, { error: err.message, controlLost, keepConnected: !controlLost });
      }
    });
    return;
  }

  // ── STB Remote Controller Key (request=1040) ────────────────────
  if (pathname === "/api/remote" && req.method === "POST") {
    let body = "";
    req.on("data", d => body += d);
    req.on("end", async () => {
      let params;
      try { params = JSON.parse(body); } catch (_) { return respond(res, 400, { error: "Bad JSON" }); }

      const resolved = resolveRemoteKeyCode(params?.key ?? params?.code);
      if (!resolved) return respond(res, 400, { error: "Unknown or invalid remote key" });

      try {
        if (_sessionBusy) {
          return respond(res, 503, { error: "Receiver busy", busy: true });
        }
        const sess = await getSession();
        await sess.queryQueued(1040, buildRemoteKey(resolved.code), 5000);
        return respond(res, 200, { ok: true, key: resolved.key, code: resolved.code });
      } catch (err) {
        if (/not connected/i.test(err.message)) {
          return respond(res, 503, { error: err.message });
        }
        return respond(res, 500, { error: err.message });
      }
    });
    return;
  }

  // ── Channel EPG (request=5) ──────────────────────────────────────
  if (pathname === "/api/epg" && req.method === "GET") {
    const serviceId = url.searchParams.get("serviceId");
    const refresh = url.searchParams.get("refresh") === "1";
    if (!serviceId) return respond(res, 400, { error: "serviceId required" });

    const cached = !refresh ? epgCache.get(serviceId) : null;
    if (cached && (Date.now() - cached.ts) < EPG_CACHE_TTL_MS) {
      return respond(res, 200, cached.data);
    }

    (async () => {
      try {
        if (_sessionBusy) {
          return respond(res, 503, { error: "Receiver busy", busy: true });
        }
        const sess = await getSession();
        const raw = await sess.queryQueued(5, buildEpgRequest(serviceId), 15000);
        const data = normalizeEpgResponse(raw, serviceId);
        epgCache.set(serviceId, { ts: Date.now(), data });
        return respond(res, 200, data);
      } catch (err) {
        return respond(res, 500, { error: err.message });
      }
    })();
    return;
  }

  // ── RTSP URL (no switch) ─────────────────────────────────────────
  if (pathname === "/api/rtsp-url" && req.method === "GET") {
    if (!cache) return respond(res, 404, { error: "No data" });
    const host = url.searchParams.get("host");
    const serviceId = url.searchParams.get("serviceId");
    if (!host || !serviceId) return respond(res, 400, { error: "host and serviceId required" });
    const ch = cache.channels.find(c => c.ServiceID === serviceId);
    if (!ch) return respond(res, 404, { error: "Channel not found" });
    return respond(res, 200, { rtspUrl: buildRtspUrl(host, ch), channelName: ch.ServiceName });
  }

  // ── Capabilities & vendor assets ─────────────────────────────────
  if (pathname === "/api/capabilities" && req.method === "GET") {
    return respond(res, 200, {
      version: readAppVersion(),
      electron: Boolean(activePopupController),
      alwaysOnTop: activePopupController ? activePopupController.getState().alwaysOnTop : false,
      mpegts: fs.existsSync(mpegtsPath),
      ffmpeg: Boolean(ffmpegPath),
      vlc: Boolean(vlcPath),
    });
  }

  // ── Popup video window control (Electron) ───────────────────────
  if (pathname === "/api/popup/status" && req.method === "GET") {
    const baseState = activePopupController ? activePopupController.getState() : { open: false, alwaysOnTop: false };
    return respond(res, 200, { ...baseState, electron: Boolean(activePopupController), state: popupPlaybackState });
  }

  if (pathname === "/api/popup/open" && req.method === "POST") {
    let body = "";
    req.on("data", d => body += d);
    req.on("end", () => {
      if (!activePopupController) {
        return respond(res, 501, { error: "Popup window mode is only available in the desktop app" });
      }
      let params = {};
      try { if (body) params = JSON.parse(body); } catch (_) { return respond(res, 400, { error: "Bad JSON" }); }
      const nextServiceId = params.serviceId || popupPlaybackState?.serviceId || null;
      const nextMode = params.mode || popupPlaybackState?.mode || "raw";
      const shouldReconnect = params.reconnect !== false && (
        params.reconnect === true ||
        !popupPlaybackState ||
        nextServiceId !== popupPlaybackState.serviceId ||
        nextMode !== popupPlaybackState.mode
      );
      if (shouldReconnect) _popupStreamSeq++;
      popupPlaybackState = {
        streamSeq: _popupStreamSeq,
        serviceId: nextServiceId,
        streamUrl: params.streamUrl || popupPlaybackState?.streamUrl || `http://127.0.0.1:${activeHttpPort}/stream`,
        mode: nextMode,
        streamMode: params.streamMode || popupPlaybackState?.streamMode || "auto",
        ffmpeg: typeof params.ffmpeg === "boolean" ? params.ffmpeg : Boolean(popupPlaybackState?.ffmpeg),
        channelName: params.channelName || popupPlaybackState?.channelName || "",
        satName: params.satName || popupPlaybackState?.satName || "",
        volume: typeof params.volume === "number" ? params.volume : (popupPlaybackState?.volume ?? 1),
        muted: typeof params.muted === "boolean" ? params.muted : Boolean(popupPlaybackState?.muted),
        lang: params.lang || popupPlaybackState?.lang || "en",
        theme: params.theme === "light" ? "light" : "dark",
        accent: params.accent || popupPlaybackState?.accent || "#06b6d4",
      };
      const resState = activePopupController.open({
        url: `http://127.0.0.1:${activeHttpPort}/popup`,
        title: popupPlaybackState.channelName ? `${popupPlaybackState.channelName} — GM-PCScreen` : "GM-PCScreen Popup",
        theme: popupPlaybackState.theme,
        focus: Boolean(params.focus),
      });
      sendSSE(sseClients, "popup-updated", popupPlaybackState);
      return respond(res, 200, { ok: true, ...resState, state: popupPlaybackState });
    });
    return;
  }

  if (pathname === "/api/popup/close" && req.method === "POST") {
    const resState = activePopupController ? activePopupController.close() : { open: false, alwaysOnTop: false };
    return respond(res, 200, { ok: true, ...resState });
  }

  if (pathname === "/api/popup/always-on-top" && req.method === "POST") {
    let body = "";
    req.on("data", d => body += d);
    req.on("end", () => {
      if (!activePopupController) {
        return respond(res, 501, { error: "Always on top toggle is only available in the desktop app" });
      }
      let params = {};
      try { if (body) params = JSON.parse(body); } catch (_) { return respond(res, 400, { error: "Bad JSON" }); }
      const flag = typeof params.alwaysOnTop === "boolean" ? params.alwaysOnTop : undefined;
      const resState = activePopupController.setAlwaysOnTop(flag);
      sendSSE(sseClients, "popup-always-on-top", resState);
      return respond(res, 200, { ok: true, ...resState });
    });
    return;
  }

  if (pathname === "/vendor/mpegts.js" && req.method === "GET") {
    if (!fs.existsSync(mpegtsPath)) {
      res.writeHead(404, { "Content-Type": "text/plain" });
      return res.end("mpegts.js not installed");
    }
    res.writeHead(200, {
      "Content-Type": "application/javascript; charset=utf-8",
      "Cache-Control": "public, max-age=86400",
    });
    return fs.createReadStream(mpegtsPath).pipe(res);
  }

  // ── LAN device auto-discovery ────────────────────────────────────
  if (pathname === "/api/discover" && req.method === "GET") {
    const quick = url.searchParams.get("quick") === "1";
    (async () => {
      try {
        const devices = quick
          ? [...discoveredDevices.values()].sort((a, b) => b.lastSeen - a.lastSeen)
          : await scanLanForReceivers();
        respond(res, 200, { devices });
      } catch (err) {
        respond(res, 500, { error: err.message, devices: [] });
      }
    })();
    return;
  }

  // ── Launch VLC on Windows ────────────────────────────────────────
  if (pathname === "/api/open-vlc" && req.method === "POST") {
    const streamUrl = `http://127.0.0.1:${activeHttpPort}/stream`;
    if (!vlcPath) {
      return respond(res, 200, { ok: true, launched: false, streamUrl });
    }
    try {
      const child = spawn(vlcPath, [streamUrl], { detached: true, stdio: "ignore" });
      child.unref();
      return respond(res, 200, { ok: true, launched: true, streamUrl });
    } catch (err) {
      return respond(res, 200, { ok: true, launched: false, streamUrl, error: err.message });
    }
  }

  // ── HTTP MPEG-TS stream proxy (raw or FFmpeg compat mode) ────────
  if (pathname === "/stream" && req.method === "GET") {
    if (!activeStream) {
      res.writeHead(404, { "Content-Type": "text/plain" });
      return res.end("No active stream. Pick a channel first.");
    }
    const mode = url.searchParams.get("mode") || "raw";
    res.writeHead(200, {
      "Content-Type": "video/MP2T",
      "Transfer-Encoding": "chunked",
      "Cache-Control": "no-cache",
      "Connection": "keep-alive",
      "Access-Control-Allow-Origin": "*",
    });

    if ((mode === "aac" || mode === "transcode") && ffmpegPath) {
      const isRadio = activeStream.channel?.Radio === 1;
      const args = [
        "-hide_banner", "-loglevel", "warning",
        "-fflags", "+discardcorrupt",
        "-analyzeduration", "2500000",
        "-probesize", "2500000",
        "-f", "mpegts", "-i", "pipe:0",
      ];
      if (isRadio) {
        args.push("-vn", "-map", "0:a:0?", "-c:a", "aac", "-ac", "2", "-b:a", "128k");
      } else if (mode === "aac") {
        args.push("-map", "0:v:0?", "-map", "0:a:0?", "-c:v", "copy", "-c:a", "aac", "-ac", "2", "-b:a", "128k");
      } else {
        args.push("-map", "0:v:0?", "-map", "0:a:0?", "-c:v", "libx264", "-preset", "ultrafast", "-tune", "zerolatency", "-profile:v", "baseline", "-pix_fmt", "yuv420p", "-c:a", "aac", "-ac", "2", "-b:a", "128k");
      }
      args.push("-muxdelay", "0", "-muxpreload", "0", "-f", "mpegts", "pipe:1");

      console.log(`  ▶ Web stream (${mode}) attached for ${activeStream.channel?.ServiceName}`);
      const ff = spawn(ffmpegPath, args, { stdio: ["pipe", "pipe", "pipe"] });
      const streamRef = activeStream;
      const watch = { mode, startedAt: Date.now(), bytesOut: 0 };
      streamRef.transcodeWatch = watch;
      streamRef.clients.add(ff.stdin);
      streamRef.ffmpegProcs.add(ff);

      ff.stdin.on("error", () => { });
      ff.stdout.on("data", chunk => { watch.bytesOut += chunk.length; });
      ff.stdout.pipe(res);
      ff.stderr.on("data", chunk => console.warn("ffmpeg:", chunk.toString().trim()));

      const cleanupFf = () => {
        streamRef.clients.delete(ff.stdin);
        streamRef.ffmpegProcs.delete(ff);
        if (streamRef.transcodeWatch === watch) streamRef.transcodeWatch = null;
        try { ff.kill(); } catch (_) { }
      };
      req.on("close", cleanupFf);
      ff.on("exit", () => {
        streamRef.clients.delete(ff.stdin);
        streamRef.ffmpegProcs.delete(ff);
        if (streamRef.transcodeWatch === watch) streamRef.transcodeWatch = null;
        if (!res.writableEnded) res.end();
      });
      return;
    }

    console.log(`  ▶ Web stream (raw) attached for ${activeStream.channel?.ServiceName}`);
    activeStream.clients.add(res);
    req.on("close", () => activeStream?.clients.delete(res));
    return;
  }

  // ── Stream health / receiver power check ─────────────────────────
  if (pathname === "/api/stream/status" && req.method === "GET") {
    (async () => {
      if (!activeStream) {
        return respond(res, 200, {
          active: false,
          rtpPackets: 0,
          elapsedMs: 0,
          lastRtpAgoMs: null,
          receiverOff: cache?.powerState === "off",
          powerState: cache?.powerState || "unknown",
        });
      }

      const elapsedMs = Date.now() - activeStream.startedAt;
      const rtpPackets = activeStream.rtpPacketCount;
      const lastRtpAgoMs = activeStream.lastRtpAt ? (Date.now() - activeStream.lastRtpAt) : null;
      let receiverOff = cache?.powerState === "off";

      if (activeStream.externalSwitch) {
        const sw = activeStream.externalSwitch;
        const remainingWaitMs = Math.max(0, sw.readyAt - Date.now());
        if (remainingWaitMs > 0) {
          return respond(res, 200, {
            active: true,
            rtpPackets,
            elapsedMs,
            lastRtpAgoMs,
            receiverOff: false,
            powerState: "on",
            externalChannelChangePending: true,
            externalChannelChange: false,
            remainingWaitMs,
            isSatChange: sw.isSatChange,
            newServiceId: sw.channel.ServiceID,
            newChannel: sw.channel,
          });
        }
        // Only query req=3 once settle wait has completed (keeps STB quiet while dish/tuner locks)
        if (!_sessionBusy && persistentSess && persistentSess.socket && !persistentSess.socket.destroyed) {
          try {
            const latestTv = await syncCurrentPlayingFromStb(persistentSess, { allowPageScan: false });
            if (latestTv && latestTv.ServiceID !== activeStream.externalSwitch.channel.ServiceID) {
              await beginExternalSwitch(activeStream, latestTv);
              const updatedSw = activeStream.externalSwitch;
              return respond(res, 200, {
                active: true,
                rtpPackets,
                elapsedMs,
                lastRtpAgoMs,
                receiverOff: false,
                powerState: "on",
                externalChannelChangePending: true,
                externalChannelChange: false,
                remainingWaitMs: Math.max(0, updatedSw.readyAt - Date.now()),
                isSatChange: updatedSw.isSatChange,
                newServiceId: updatedSw.channel.ServiceID,
                newChannel: updatedSw.channel,
              });
            }
          } catch (_) { }
        }
        return respond(res, 200, {
          active: true,
          rtpPackets,
          elapsedMs,
          lastRtpAgoMs,
          receiverOff: false,
          powerState: "on",
          externalChannelChangePending: false,
          externalChannelChange: true,
          newServiceId: sw.channel.ServiceID,
          newChannel: sw.channel,
        });
      }

      const sinceFirstRtpMs = activeStream.firstRtpAt ? (Date.now() - activeStream.firstRtpAt) : 0;
      const isScrambleMarked = Boolean(activeStream.channel?.Scramble);
      const scrambledByStream =
        activeStream.clearAvPackets === 0 &&
        (
          (activeStream.scrambledAvPackets >= 8 && sinceFirstRtpMs >= 2500) ||
          (isScrambleMarked && activeStream.psiPackets >= 6 && sinceFirstRtpMs >= 3000)
        );
      const scrambled = Boolean(activeStream.scrambled || scrambledByStream);
      if (scrambled) activeStream.scrambled = true;

      const tw = activeStream.transcodeWatch;
      const transcodeStalled = Boolean(
        !scrambled &&
        tw &&
        tw.mode === "transcode" &&
        tw.bytesOut === 0 &&
        rtpPackets > 0 &&
        sinceFirstRtpMs >= 14000 &&
        (Date.now() - tw.startedAt) >= 18000
      );

      const rtpGapMs = (isScrambleMarked && activeStream.clearAvPackets === 0) ? 5000 : 4000;
      const stalled = (rtpPackets === 0 && elapsedMs >= 5000) ||
        (rtpPackets > 0 && lastRtpAgoMs !== null && lastRtpAgoMs >= rtpGapMs) ||
        (activeStream.rtspClosed && (lastRtpAgoMs === null || lastRtpAgoMs >= 1500)) ||
        transcodeStalled;

      const satName = activeStream.channel?._satName || "";
      const isDishSwitch = Boolean(activeStream.needsSatSwitch || activeStream.got2009);
      const baseGrace = isScrambleMarked ? 10000 : 9000;
      const tuningGraceMs = isDishSwitch ? 45000 : (activeStream.needsTune ? 15000 : baseGrace);
      const receivingPackets = Boolean(rtpPackets > 0 && lastRtpAgoMs !== null && lastRtpAgoMs < 4000);
      const transcodeBytesOut = tw ? tw.bytesOut : 0;
      let weakSignal = Boolean(activeStream.weakSignal);
      const dishTimeoutLatched = Boolean(activeStream.dishTimeout);

      if (dishTimeoutLatched) {
        return respond(res, 200, {
          active: true,
          rtpPackets,
          elapsedMs,
          lastRtpAgoMs,
          receiverOff: false,
          scrambled: false,
          weakSignal: false,
          waitingForSignal: false,
          tuningDish: false,
          dishTimeout: true,
          satName,
          channelName: activeStream.channel?.ServiceName || "",
          externalChannelChange: false,
          powerState: "on",
        });
      }

      if (scrambled) {
        setDevicePowerState(activeStream.host, "on");
        return respond(res, 200, {
          active: true,
          rtpPackets,
          elapsedMs,
          lastRtpAgoMs,
          receiverOff: false,
          scrambled: true,
          weakSignal: false,
          channelName: activeStream.channel?.ServiceName || "",
          waitingForSignal: false,
          tuningDish: false,
          dishTimeout: false,
          satName,
          externalChannelChange: false,
          powerState: "on",
        });
      }

      if (weakSignal) {
        return respond(res, 200, {
          active: true,
          rtpPackets,
          elapsedMs,
          lastRtpAgoMs,
          receiverOff: false,
          weakSignal: true,
          channelName: activeStream.channel?.ServiceName || "",
          waitingForSignal: false,
          tuningDish: false,
          dishTimeout: false,
          satName,
          externalChannelChange: false,
          powerState: "on",
        });
      }

      if (rtpPackets === 0 && elapsedMs < tuningGraceMs) {
        // Still waiting for motorized dish / tuner lock — check req=14 PowerMode only if explicit standby
        let explicitOff = false;
        if (elapsedMs >= 3500 && persistentSess && persistentSess.socket && !persistentSess.socket.destroyed && !_sessionBusy) {
          try {
            const stbStatus = await queryStbStatus(persistentSess);
            if (stbStatus.state === "off") explicitOff = true;
          } catch (_) { }
        }
        if (explicitOff) {
          receiverOff = true;
          setDevicePowerState(activeStream.host, "off");
        } else {
          return respond(res, 200, {
            active: true,
            rtpPackets,
            elapsedMs,
            lastRtpAgoMs,
            receiverOff: false,
            waitingForSignal: true,
            tuningDish: isDishSwitch,
            tuningGraceSecs: Math.round(tuningGraceMs / 1000),
            satName,
            externalChannelChange: false,
            powerState: "on",
          });
        }
      }

      if (!receiverOff && stalled && persistentSess && persistentSess.socket && !persistentSess.socket.destroyed && !_sessionBusy) {
        try {
          // Check req=3 first: if physical remote switched TV to another transponder, RTP stops without STB turning off
          const tvCh = await syncCurrentPlayingFromStb(persistentSess, { allowPageScan: false });
          if (
            tvCh &&
            (tvCh._tpIndex !== activeStream.channel?._tpIndex ||
              (activeStream.tvServiceIdAtStart &&
                tvCh.ServiceID !== activeStream.tvServiceIdAtStart &&
                tvCh.ServiceID !== activeStream.channel?.ServiceID &&
                lastRtpAgoMs >= 2500))
          ) {
            await beginExternalSwitch(activeStream, tvCh);
            const sw = activeStream.externalSwitch;
            const remainingWaitMs = Math.max(0, sw.readyAt - Date.now());
            setDevicePowerState(activeStream.host, "on");
            return respond(res, 200, {
              active: true,
              rtpPackets,
              elapsedMs,
              lastRtpAgoMs,
              receiverOff: false,
              powerState: "on",
              externalChannelChangePending: remainingWaitMs > 0,
              externalChannelChange: remainingWaitMs === 0,
              remainingWaitMs,
              isSatChange: sw.isSatChange,
              newServiceId: sw.channel.ServiceID,
              newChannel: sw.channel,
            });
          }

          // Query req=14 (PowerMode) + req=15 (StbStatus) before assuming standby
          const stbStatus = await queryStbStatus(persistentSess);
          if (stbStatus.state === "off") {
            receiverOff = true;
            setDevicePowerState(activeStream.host, "off");
          } else if (isDishSwitch && rtpPackets === 0) {
            activeStream.dishTimeout = true;
            setDevicePowerState(activeStream.host, "on");
            return respond(res, 200, {
              active: true,
              rtpPackets,
              elapsedMs,
              lastRtpAgoMs,
              receiverOff: false,
              weakSignal: false,
              dishTimeout: true,
              satName,
              channelName: activeStream.channel?.ServiceName || "",
              externalChannelChange: false,
              powerState: "on",
            });
          } else if (
            stbStatus.state === "on" &&
            ((rtpPackets === 0 && elapsedMs >= tuningGraceMs) ||
              (rtpPackets > 0 && lastRtpAgoMs !== null && lastRtpAgoMs >= 9000) ||
              transcodeStalled)
          ) {
            weakSignal = true;
            activeStream.weakSignal = true;
            setDevicePowerState(activeStream.host, "on");
          } else if (!stbStatus.explicit) {
            await persistentSess.queryQueued(26, buildKeepAlive(), 2000);
            receiverOff = true;
            setDevicePowerState(activeStream.host, "off");
          }
        } catch (_) { }
      }

      return respond(res, 200, {
        active: true,
        rtpPackets,
        elapsedMs,
        lastRtpAgoMs,
        receivingPackets,
        transcodeBytesOut,
        receiverOff,
        scrambled: false,
        weakSignal,
        channelName: activeStream.channel?.ServiceName || "",
        waitingForSignal: false,
        tuningDish: false,
        dishTimeout: false,
        satName,
        externalChannelChange: false,
        powerState: receiverOff ? "off" : (rtpPackets > 0 || weakSignal ? "on" : (cache?.powerState || "unknown")),
      });
    })();
    return;
  }

  // ── Stop stream ──────────────────────────────────────────────────
  if (pathname === "/api/stream/stop" && req.method === "POST") {
    (async () => {
      try { await stopStream(persistentSess); } catch (_) { }
      respond(res, 200, { ok: true });
    })();
    return;
  }

  // ── Static frontend ──────────────────────────────────────────────
  if (pathname === "/popup" || pathname === "/popup.html") {
    const popupPath = path.join(__dirname, "popup.html");
    if (!fs.existsSync(popupPath)) {
      res.writeHead(404, { "Content-Type": "text/plain" });
      return res.end("popup.html not found");
    }
    let html = fs.readFileSync(popupPath, "utf8");
    const logoPath = path.join(__dirname, "logo.png");
    if (fs.existsSync(logoPath)) {
      const stat = fs.statSync(logoPath);
      const ver = `${Math.floor(stat.mtimeMs)}-${stat.size}`;
      html = html.replace(/\/logo\.png/g, `/logo.png?v=${encodeURIComponent(ver)}`);
    }
    res.writeHead(200, {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-cache, must-revalidate",
    });
    return res.end(html);
  }

  if (pathname === "/" || pathname === "/index.html") {
    let html = fs.readFileSync(path.join(__dirname, "index.html"), "utf8");
    const logoPath = path.join(__dirname, "logo.png");
    if (fs.existsSync(logoPath)) {
      const stat = fs.statSync(logoPath);
      const ver = `${Math.floor(stat.mtimeMs)}-${stat.size}`;
      html = html.replace(/\/logo\.png/g, `/logo.png?v=${encodeURIComponent(ver)}`);
    }
    res.writeHead(200, {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-cache, must-revalidate",
    });
    return res.end(html);
  }

  if (pathname === "/logo.png" && req.method === "GET") {
    const logoPath = path.join(__dirname, "logo.png");
    if (!fs.existsSync(logoPath)) {
      res.writeHead(404, { "Content-Type": "text/plain" });
      return res.end("logo.png not found");
    }
    const stat = fs.statSync(logoPath);
    const etag = `"${Math.floor(stat.mtimeMs)}-${stat.size}"`;
    if (req.headers["if-none-match"] === etag) {
      res.writeHead(304, {
        "ETag": etag,
        "Cache-Control": "no-cache, must-revalidate",
      });
      return res.end();
    }
    res.writeHead(200, {
      "Content-Type": "image/png",
      "ETag": etag,
      "Cache-Control": "no-cache, must-revalidate",
    });
    return fs.createReadStream(logoPath).pipe(res);
  }

  // ── Localization files ───────────────────────────────────────────
  if (pathname === "/api/locales" && req.method === "GET") {
    const localesDir = resolveLocalesDir();
    const order = ["lrc", "ckb", "fa", "azb", "glk", "mzn", "tly", "os"];
    const locales = [];
    if (fs.existsSync(localesDir)) {
      for (const file of fs.readdirSync(localesDir)) {
        if (!file.endsWith(".json")) continue;
        try {
          const raw = fs.readFileSync(path.join(localesDir, file), "utf8").replace(/^\uFEFF/, "");
          const parsed = JSON.parse(raw);
          const code = file.replace(/\.json$/, "");
          locales.push({
            code,
            name: parsed?.meta?.name || code,
            nativeName: parsed?.meta?.nativeName || parsed?.meta?.name || code,
            dir: parsed?.meta?.dir === "rtl" ? "rtl" : "ltr",
          });
        } catch (err) {
          console.warn(`  ⚠ Ignoring invalid locale file locales/${file}:`, err.message);
        }
      }
    }
    locales.sort((a, b) => {
      const ia = order.indexOf(a.code);
      const ib = order.indexOf(b.code);
      if (ia !== -1 && ib !== -1) return ia - ib;
      if (ia !== -1) return -1;
      if (ib !== -1) return 1;
      return (a.name || a.code).localeCompare(b.name || b.code, "en", { sensitivity: "base" });
    });
    const settings = readSettings();
    res.writeHead(200, {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-cache, must-revalidate",
      "Access-Control-Allow-Origin": "*",
    });
    return res.end(JSON.stringify({
      locales,
      savedLanguage: settings.language || null,
      savedTheme: settings.theme || "dark",
      savedAccent: settings.accent || "#06b6d4",
    }));
  }

  // ── Persistent user preferences (language, theme, accent) ────────
  if (pathname === "/api/preferences" && req.method === "GET") {
    const settings = readSettings();
    return respond(res, 200, {
      language: settings.language || null,
      theme: settings.theme || "dark",
      accent: settings.accent || "#06b6d4",
    });
  }

  if (pathname === "/api/preferences" && req.method === "POST") {
    let body = "";
    req.on("data", d => body += d);
    req.on("end", () => {
      let params;
      try { params = JSON.parse(body); } catch (_) { return respond(res, 400, { error: "Bad JSON" }); }
      const patch = {};
      if (params && "language" in params) {
        const lang = typeof params.language === "string" ? params.language.trim() : "";
        if (!/^[a-zA-Z0-9_-]+$/.test(lang)) {
          return respond(res, 400, { error: "Invalid language code" });
        }
        const localeFile = path.join(resolveLocalesDir(), `${lang}.json`);
        if (!fs.existsSync(localeFile)) {
          return respond(res, 404, { error: "Locale not found" });
        }
        patch.language = lang;
      }
      if (params && "theme" in params) {
        const theme = typeof params.theme === "string" ? params.theme.trim() : "";
        if (theme !== "dark" && theme !== "light") {
          return respond(res, 400, { error: "Invalid theme mode" });
        }
        patch.theme = theme;
      }
      if (params && "accent" in params) {
        const accent = typeof params.accent === "string" ? params.accent.trim() : "";
        if (!/^#[0-9a-fA-F]{6}$/.test(accent)) {
          return respond(res, 400, { error: "Invalid accent color" });
        }
        patch.accent = accent.toLowerCase();
      }
      if (!Object.keys(patch).length) {
        return respond(res, 400, { error: "No valid preferences provided" });
      }
      const saved = writeSettings(patch);
      if (!saved) return respond(res, 500, { error: "Failed to persist preferences" });
      return respond(res, 200, {
        ok: true,
        language: saved.language || null,
        theme: saved.theme || null,
        accent: saved.accent || null,
      });
    });
    return;
  }

  const localeMatch = pathname.match(/^\/locales\/([a-zA-Z0-9_-]+)\.json$/);
  if (localeMatch && req.method === "GET") {
    const localePath = path.join(resolveLocalesDir(), `${localeMatch[1]}.json`);
    if (!fs.existsSync(localePath)) {
      return respond(res, 404, { error: "Locale not found" });
    }
    const stat = fs.statSync(localePath);
    const etag = `"${Math.floor(stat.mtimeMs)}-${stat.size}"`;
    if (req.headers["if-none-match"] === etag) {
      res.writeHead(304, {
        "ETag": etag,
        "Cache-Control": "no-cache, must-revalidate",
      });
      return res.end();
    }
    res.writeHead(200, {
      "Content-Type": "application/json; charset=utf-8",
      "ETag": etag,
      "Cache-Control": "no-cache, must-revalidate",
    });
    return fs.createReadStream(localePath).pipe(res);
  }

  respond(res, 404, { error: "Not found" });
});

function respond(res, status, body) {
  const json = JSON.stringify(body);
  res.writeHead(status, {
    "Content-Type": "application/json",
    "Access-Control-Allow-Origin": "*",
  });
  res.end(json);
}

let _rtspKaTimer = null;

function startServer({ port = HTTP_PORT, host = "127.0.0.1", settingsPath = null, popupController = null } = {}) {
  _customSettingsPath = settingsPath || null;
  activePopupController = popupController || null;
  if (activePopupController) {
    activePopupController.onClosed = () => {
      sendSSE(sseClients, "popup-closed", { ok: true });
    };
  }
  server.requestTimeout = 0; // Allow long motorized-dish switches without HTTP timeout
  return new Promise((resolve, reject) => {
    startDiscoveryListener();
    const onError = (err) => reject(err);
    server.once("error", onError);
    server.listen(port, host, () => {
      server.removeListener("error", onError);
      const addr = server.address();
      activeHttpPort = (addr && typeof addr === "object") ? addr.port : port;
      if (!_rtspKaTimer) {
        _rtspKaTimer = setInterval(async () => {
          if (!activeStream) return;
          const { rtspSess } = activeStream;
          if (!rtspSess?.socket || rtspSess.socket.destroyed) return;
          try { await rtspSess.keepalive(); }
          catch (e) {
            if (activeStream?.rtspSess === rtspSess) activeStream.rtspClosed = true;
            if (!/454|closed/i.test(e.message)) {
              console.warn("RTSP keepalive failed:", e.message);
            }
          }
        }, 25000);
      }
      resolve({ server, port: activeHttpPort });
    });
  });
}

async function stopServer() {
  if (_rtspKaTimer) { clearInterval(_rtspKaTimer); _rtspKaTimer = null; }
  try { activePopupController?.close(); } catch (_) { }
  activePopupController = null;
  popupPlaybackState = null;
  _popupStreamSeq = 0;
  try { await stopStream(persistentSess); } catch (_) { }
  closePersistentSession();
  try { discoverySock?.close(); } catch (_) { }
  discoverySock = null;
  if (server.listening) {
    await new Promise(resolve => server.close(() => resolve()));
  }
}

if (require.main === module) {
  startServer({ port: HTTP_PORT }).then(({ port }) => {
    console.log(`\n  GM-PCScreen receiver client (enhanced)`);
    console.log(`  ──────────────────────────────────────`);
    console.log(`  Open  http://127.0.0.1:${port}  in your browser\n`);
  }).catch(err => {
    console.error("Failed to start server:", err.message);
    process.exit(1);
  });

  process.on("SIGINT", async () => { await stopServer(); process.exit(0); });
  process.on("SIGTERM", async () => { await stopServer(); process.exit(0); });
}

module.exports = {
  decodeServiceId,
  buildRtspUrl,
  enrich,
  extractRtpPayload,
  parseDiscoveryPacket,
  getLocalSubnets,
  verifyRtspReceiver,
  RtspSession,
  REMOTE_KEYS,
  REMOTE_ALIASES,
  resolveRemoteKeyCode,
  startServer,
  stopServer,
};
