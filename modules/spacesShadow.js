// Cisco Spaces parallel run — temporary, until the CMX cutover.
//
// CMX stops working when IT upgrades the wireless controllers in January 2027,
// and Cisco Spaces (Detect and Locate) replaces it.  Until then this module
// reads Spaces every 15 minutes, two minutes after each CMX cycle, and appends
// one line per cycle to STORED_DATA_DIR/spaces_shadow/YYYY-MM.jsonl holding
//   - the CMX counts the collector has just written, and
//   - the Spaces devices on each floor, counted by which checks they pass.
// It never writes to the database and never changes what the public pages or
// the dashboard show.  scripts/spaces_compare.js reads the files.
//
// Why counts by check rather than one number: we do not know yet which filter
// makes Spaces agree with CMX, and past readings cannot be fetched again.  Each
// device gets a set of flags and the line stores how many devices had each set,
// so any combination of checks can be evaluated afterwards.
//
//   R  signal: maxDetectedRssi.rssi between -70 and -1 (same as the collector)
//   T  located in the last 30 minutes (lastLocatedAt)
//   V  SSID passes today's rule: not visitor, not gaming (an empty SSID passes)
//   B  inside the floor's counting area (modules/floorBounds.js)
//   A  associated (connected to the Wi-Fi)
//   N  source NOTIFICATION (no SSID or IP) rather than COMPUTE
//   S  on a campus network: MiamiOH-* other than Visitor, or eduroam
//   F  on the fixed-device list   } config/spaces-exclude.json, re-read every
//   W  on the staff list          } cycle, so edits apply without a restart
//
// Nothing that identifies a device or a person is stored or logged.  MAC
// addresses and usernames are compared against the lists in memory only.
//
// Runs only when SPACES_API_KEY is set.  Delete this module, its entry in
// app.js and scripts/spaces_compare.js once the collector reads Spaces itself.

const fs    = require("fs");
const path  = require("path");
const axios = require("axios");
const { validRssi, isWithinBounds } = require("./deviceUtils");
const { KING_FLOOR_BOUNDS, REC_FLOOR_BOUNDS } = require("./floorBounds");

const APP_TZ     = process.env.TZ || "America/New_York";
const BASE_URL   = process.env.SPACES_BASE_URL || "https://dnaspaces.io";
const RECENT_MS  = 30 * 60 * 1000;   // validTime() in deviceUtils uses the same 30 minutes
const CMX_MAX_AGE_MS = 10 * 60 * 1000;
const MAX_PAGES  = 20;

const STORED_DATA_DIR = process.env.STORED_DATA_DIR
  ? path.resolve(process.env.STORED_DATA_DIR)
  : path.resolve(__dirname, "..", "stored_data");
const OUT_DIR = path.join(STORED_DATA_DIR, "spaces_shadow");

const CONFIG_DIR   = process.env.NODE_CONFIG_DIR || path.resolve(__dirname, "..", "config");
const EXCLUDE_FILE = path.join(CONFIG_DIR, "spaces-exclude.json");

// Floor IDs from the Spaces map hierarchy (looked up with scripts/spaces_probe.js
// on 15 Dec 2026).  If IT rebuilds the hierarchy at the cutover they change:
// run the probe again and update them here.
const BUILDINGS = {
  king: [
    { floor: "ground", id: "80ff70ea-66c1-4a9a-955d-d8095c66796c", bounds: KING_FLOOR_BOUNDS.ground }, // KNG BASEMENT
    { floor: "first",  id: "d7b9ea85-12c0-43e2-830b-acad2c97d852", bounds: KING_FLOOR_BOUNDS.first },  // KNG 1ST FLOOR
    { floor: "second", id: "ad201efb-2beb-4b11-ba0c-192711c9fb91", bounds: KING_FLOOR_BOUNDS.second }, // KNG 2ND FLOOR
    { floor: "third",  id: "a1cf5fc1-2010-4c30-8dbc-85bdf53ae646", bounds: KING_FLOOR_BOUNDS.third },  // KNG 3RD FLOOR
  ],
  rec: [
    { floor: "ground", id: "87e5d6e2-2140-4aa0-8e91-449cabe169cf", bounds: REC_FLOOR_BOUNDS.ground },  // REC Ground
    { floor: "first",  id: "9d4cfc19-2dc7-4445-830e-312880c9370c", bounds: REC_FLOOR_BOUNDS.first },   // REC 1st
  ],
};

// Its own axios instance: the shared one carries the CMX retry policy and logs.
const http = axios.create({ baseURL: BASE_URL, timeout: 30000, headers: { Accept: "application/json" } });

const stamp = () => new Date().toLocaleString("en-US", { timeZone: APP_TZ });
const apiKey = () => (process.env.SPACES_API_KEY || "").trim();

function enabled() {
  return apiKey() !== "";
}

// Logs when the key expires (it is a JWT; the expiry is in its readable middle
// part).  Never logs the key itself.
function logKeyExpiry() {
  try {
    const payload = JSON.parse(Buffer.from(apiKey().split(".")[1], "base64url").toString("utf8"));
    if (!payload.exp) return;
    const exp  = new Date(payload.exp * 1000);
    const days = Math.floor((exp - Date.now()) / 86400000);
    console.log(`[${stamp()}] [Spaces shadow] enabled; API key expires ${exp.toISOString().slice(0, 10)} (${days} days)`);
  } catch {
    console.log(`[${stamp()}] [Spaces shadow] enabled; could not read the key's expiry date`);
  }
}

// ---------------------------------------------------------------------------
// Exclusion lists
// ---------------------------------------------------------------------------
const normUser = (u) =>
  typeof u === "string" ? u.trim().toLowerCase().replace(/^.*\\/, "").replace(/@.*$/, "") : "";
const normMac = (m) =>
  typeof m === "string" ? m.toLowerCase().replace(/[^0-9a-f]/g, "") : "";

function loadLists() {
  const empty = { fixedUsers: new Set(), fixedMacs: new Set(), staffUsers: new Set(), error: null };
  let raw;
  try {
    raw = fs.readFileSync(EXCLUDE_FILE, "utf8");
  } catch (err) {
    return err.code === "ENOENT" ? empty : { ...empty, error: `cannot read ${EXCLUDE_FILE}: ${err.code}` };
  }
  try {
    const j = JSON.parse(raw);
    const list = (v) => (Array.isArray(v) ? v : []);
    return {
      fixedUsers: new Set(list(j.fixedDevices && j.fixedDevices.usernames).map(normUser).filter(Boolean)),
      fixedMacs:  new Set(list(j.fixedDevices && j.fixedDevices.macs).map(normMac).filter((m) => m.length === 12)),
      staffUsers: new Set(list(j.staff && j.staff.usernames).map(normUser).filter(Boolean)),
      error: null,
    };
  } catch (err) {
    return { ...empty, error: `${EXCLUDE_FILE} is not valid JSON (${err.message})` };
  }
}

// ---------------------------------------------------------------------------
// One device -> its flag string, e.g. "RTVBAS".  "-" when no check passes.
// ---------------------------------------------------------------------------
function parseTime(v) {
  if (typeof v === "number") return v;
  if (typeof v !== "string" || v === "") return null;
  const t = /^\d+$/.test(v) ? Number(v) : Date.parse(v);
  return Number.isNaN(t) ? null : t;
}

function flagsFor(c, bounds, lists, now) {
  let f = "";
  if (validRssi(c.maxDetectedRssi && c.maxDetectedRssi.rssi)) f += "R";
  const t = parseTime(c.lastLocatedAt);
  if (t !== null && now - t < RECENT_MS) f += "T";
  const ssid = typeof c.ssid === "string" ? c.ssid : "";
  const s = ssid.toLowerCase();
  if (!s.includes("visitor") && !s.includes("gaming")) f += "V";
  const xy = Array.isArray(c.coordinates) ? c.coordinates : [];
  if (isWithinBounds(Number(xy[0]), Number(xy[1]), bounds)) f += "B";
  if (c.associated === true) f += "A";
  if (c.source === "NOTIFICATION") f += "N";
  if (/^(miamioh-(?!visitor)|eduroam$)/i.test(ssid)) f += "S";
  const user = normUser(c.userName);
  const mac  = normMac(c.macAddress);
  if ((user && lists.fixedUsers.has(user)) || (mac && lists.fixedMacs.has(mac))) f += "F";
  if (user && lists.staffUsers.has(user)) f += "W";
  return f || "-";
}

// ---------------------------------------------------------------------------
// Spaces requests
// ---------------------------------------------------------------------------
function describeError(err) {
  if (err.response) return `HTTP ${err.response.status}`;
  return err.code || err.message;
}

// Every page of active clients on one floor.  Paging has only been seen at
// night (one page); if Spaces ignores the page number we stop and say so.
async function fetchFloor(floorId) {
  const seen = new Map();
  let pages = 0;
  let morePage = false;
  let incomplete = false;
  for (let page = 1; page <= MAX_PAGES; page++) {
    const res = await http.get("/api/location/v1/clients", {
      params:  page > 1 ? { floorId, page } : { floorId },
      headers: { Authorization: `Bearer ${apiKey()}` },
    });
    pages = page;
    const results = Array.isArray(res.data && res.data.results) ? res.data.results : [];
    let added = 0;
    for (const c of results) {
      const key = c.deviceId || c.macAddress || `#${seen.size}`;
      if (!seen.has(key)) { seen.set(key, c); added++; }
    }
    morePage = !!(res.data && res.data.morePage);
    if (!morePage) break;
    if (page > 1 && added === 0) { incomplete = true; break; }
  }
  if (morePage) incomplete = true;
  return { clients: seen, pages, incomplete };
}

// Counts one building.  A device listed on two floors counts once, on the first.
async function readBuilding(floors, lists, now) {
  const out = {};
  const counted = new Set();
  for (const { floor, id, bounds } of floors) {
    try {
      const { clients, pages, incomplete } = await fetchFloor(id);
      const flags = {};
      let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
      for (const [key, c] of clients) {
        if (counted.has(key)) continue;
        counted.add(key);
        const f = flagsFor(c, bounds, lists, now);
        flags[f] = (flags[f] || 0) + 1;
        const xy = Array.isArray(c.coordinates) ? c.coordinates.map(Number) : [];
        if (Number.isFinite(xy[0]) && Number.isFinite(xy[1])) {
          minX = Math.min(minX, xy[0]); maxX = Math.max(maxX, xy[0]);
          minY = Math.min(minY, xy[1]); maxY = Math.max(maxY, xy[1]);
        }
      }
      out[floor] = {
        ok: true, pages, incomplete, flags,
        // Range of positions seen, to check the units still match the bounds.
        xy: minX <= maxX ? [minX, maxX, minY, maxY].map((v) => Math.round(v)) : null,
      };
    } catch (err) {
      out[floor] = { ok: false, error: describeError(err) };
    }
  }
  return out;
}

// The row the CMX collector wrote at the start of this quarter hour, if any.
// None during the silent hours, or when CMX failed.
async function latestCmx(model) {
  try {
    const row = await require("./prisma")[model].findFirst({
      orderBy: { timeStamp: "desc" },
      select:  { timeStamp: true, patrons: true, countByFloor: true },
    });
    if (!row || Date.now() - row.timeStamp.getTime() > CMX_MAX_AGE_MS) return null;
    return { ts: row.timeStamp.toISOString(), patrons: row.patrons, countByFloor: row.countByFloor };
  } catch (err) {
    const msg = String(err.message).replace(/\s+/g, " ").trim().slice(0, 200);
    console.error(`[${stamp()}] [Spaces shadow] could not read the CMX row (${model}): ${msg}`);
    return null;
  }
}

// How many devices on a building's floors carry all of `need` and none of `not`.
function countWhere(building, need, not = "") {
  let n = 0;
  for (const f of Object.values(building)) {
    if (!f.ok) continue;
    for (const [key, count] of Object.entries(f.flags)) {
      if ([...need].every((ch) => key.includes(ch)) && ![...not].some((ch) => key.includes(ch))) n += count;
    }
  }
  return n;
}

let running = false;

async function run() {
  if (!enabled() || running) return;
  running = true;
  try {
    const now   = Date.now();
    const lists = loadLists();
    if (lists.error) console.error(`[${stamp()}] [Spaces shadow] ${lists.error} — no exclusions this cycle`);

    const king = await readBuilding(BUILDINGS.king, lists, now);
    const rec  = await readBuilding(BUILDINGS.rec, lists, now);
    const record = {
      ts: new Date(now).toISOString(),
      king: { cmx: await latestCmx("deviceData"), floors: king },
      rec:  { cmx: await latestCmx("recData"),    floors: rec },
      lists: { fixedUsers: lists.fixedUsers.size, fixedMacs: lists.fixedMacs.size, staff: lists.staffUsers.size },
    };

    const month = new Date(now).toLocaleDateString("en-CA", { timeZone: APP_TZ }).slice(0, 7);
    fs.mkdirSync(OUT_DIR, { recursive: true });
    fs.appendFileSync(path.join(OUT_DIR, `${month}.jsonl`), JSON.stringify(record) + "\n");

    const summary = (name, b, cmx) => {
      const failed = Object.entries(b).filter(([, f]) => !f.ok).map(([fl, f]) => `${fl} ${f.error}`);
      return `${name} raw ${countWhere(b, "")}, CMX-like ${countWhere(b, "RTVB")}` +
        ` (CMX ${cmx ? cmx.patrons : "-"})` + (failed.length ? ` FAILED: ${failed.join(", ")}` : "");
    };
    console.log(
      `[${stamp()}] [Spaces shadow] ${summary("King", king, record.king.cmx)} | ${summary("Rec", rec, record.rec.cmx)}`
    );
  } catch (err) {
    console.error(`[${stamp()}] [Spaces shadow] cycle failed: ${err.message}`);
  } finally {
    running = false;
  }
}

module.exports = { enabled, logKeyExpiry, run, flagsFor, loadLists, countWhere, BUILDINGS };
