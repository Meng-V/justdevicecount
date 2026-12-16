/**
 * spaces_probe.js — a one-off, read-only look at the Cisco Spaces API.
 *
 * WHY THIS EXISTS
 *   CMX stops working after IT's controller upgrade in January 2027, and the
 *   collector has to read from Cisco Spaces (Detect and Locate) instead.
 *   Cisco's public docs leave out details we need (floor filter, paging, field
 *   names), so this script asks the API before any collector code changes.
 *
 * WHAT IT DOES
 *   1. Finds the floor IDs under King Library and the Recreational Sports Center.
 *   2. Asks for the active clients on each of those floors and prints counts,
 *      field names and tallies.
 *   GET requests only; it writes nothing. It never prints the API key, MAC
 *   addresses, usernames or IP addresses.
 *
 * RUN (from your own terminal, so the key never appears on screen)
 *   read -s Space_Key && export Space_Key     # paste the key, press Enter
 *   node scripts/spaces_probe.js
 *   unset Space_Key
 */
"use strict";

const BASE = "https://dnaspaces.io";
const KEY = (process.env.SPACES_API_KEY || process.env.Space_Key || "").trim();
const BUILDINGS = /king library|recreational sports center/i;
const MAX_PAGES = 20;
const RECENT_MS = 30 * 60 * 1000; // the collector ignores devices not seen for 30 min

// Cisco documents a v1 and a v2 hierarchy endpoint; use whichever answers.
const HIERARCHY_PATHS = [
  "/api/location/v1/map/hierarchy",
  "/api/location/v2/map/locationhierarchy",
];
const CLIENTS_PATH = "/api/location/v1/clients";

// Strips anything identifying from text we print (error messages, count bodies).
function scrub(text) {
  return String(text)
    .replace(/eyJ[\w-]+(\.[\w-]+){0,2}/g, "[token]")
    .replace(/\b([0-9a-f]{2}[:-]){5}[0-9a-f]{2}\b/gi, "[mac]")
    .replace(/\b\d{1,3}(\.\d{1,3}){3}\b/g, "[ip]")
    .replace(/\s+/g, " ")
    .slice(0, 200);
}

async function get(path) {
  try {
    const res = await fetch(BASE + path, {
      headers: { Authorization: `Bearer ${KEY}`, Accept: "application/json" },
      signal: AbortSignal.timeout(30000),
    });
    const text = await res.text();
    let body = null;
    try { body = JSON.parse(text); } catch { /* not JSON */ }
    return { status: res.status, body, text };
  } catch (err) {
    return { status: 0, body: null, text: err.message };
  }
}

function explain(path, r) {
  const hint =
    r.status === 401 ? " (key rejected: wrong or expired)" :
    r.status === 403 ? " (no permission for this endpoint)" :
    r.status === 404 ? " (no such endpoint)" :
    r.status === 0 ? " (no response)" : "";
  return `  GET ${path} -> ${r.status || "failed"}${hint}: ${scrub(r.text)}`;
}

// Walks any JSON shape and collects every object that has a name, with the
// names of its ancestors, so the script does not depend on one response format.
// Lineage lists (a child's copy of its ancestors) are skipped to avoid duplicates.
function collectNodes(node, trail = [], out = []) {
  if (Array.isArray(node)) {
    for (const item of node) collectNodes(item, trail, out);
  } else if (node && typeof node === "object") {
    let next = trail;
    if (typeof node.name === "string") {
      out.push({
        name: node.name,
        id: node.id ?? node.mapId ?? node.uuid ?? null,
        level: node.level ?? node.type ?? node.inferredLocationTypes ?? null,
        trail,
      });
      next = [...trail, node.name];
    }
    for (const [key, value] of Object.entries(node)) {
      if (/^(locationHierarchy|parent)/i.test(key)) continue;
      if (value && typeof value === "object") collectNodes(value, next, out);
    }
  }
  return out;
}

const levelOf = (n) => (Array.isArray(n.level) ? n.level.join("/") : String(n.level ?? "-"));

function isFloor(n) {
  const lv = levelOf(n);
  if (lv !== "-") return /floor/i.test(lv);
  return /floor|ground|basement|\b\d+(st|nd|rd|th)\b/i.test(n.name);
}

// Finds a field at the top level or one level down (e.g. maxDetectedRssi.rssi).
function findField(record, re) {
  for (const [k, v] of Object.entries(record)) if (re.test(k)) return v;
  for (const v of Object.values(record)) {
    if (v && typeof v === "object" && !Array.isArray(v)) {
      for (const [k2, v2] of Object.entries(v)) if (re.test(k2)) return v2;
    }
  }
  return undefined;
}

function tally(records, pick) {
  const counts = {};
  let present = false;
  for (const c of records) {
    const v = pick(c);
    if (v === undefined) continue;
    present = true;
    const key = v === null || v === "" ? "(empty)" : String(v);
    counts[key] = (counts[key] || 0) + 1;
  }
  if (!present) return "field not present";
  return Object.entries(counts).sort((a, b) => b[1] - a[1]).map(([k, v]) => `${k} ${v}`).join(", ");
}

const typeOf = (v) => (Array.isArray(v) ? "array" : v === null ? "null" : typeof v);

function fieldNames(records) {
  const names = new Map();
  for (const c of records) {
    for (const [k, v] of Object.entries(c)) {
      if (v && typeof v === "object" && !Array.isArray(v)) {
        for (const [k2, v2] of Object.entries(v)) names.set(`${k}.${k2}`, typeOf(v2));
      } else {
        names.set(k, typeOf(v));
      }
    }
  }
  return [...names].sort(([a], [b]) => a.localeCompare(b)).map(([k, t]) => `${k}:${t}`);
}

function resultsOf(body) {
  if (Array.isArray(body)) return body;
  if (body && Array.isArray(body.results)) return body.results;
  return [];
}

function printFields(records) {
  if (!records.length) return;
  console.log("\nFields in a client record (names and types only):");
  const names = fieldNames(records);
  for (let i = 0; i < names.length; i += 4) console.log("  " + names.slice(i, i + 4).join("   "));
}

// Fetches every page of active clients for one floor. Devices are keyed by MAC
// in memory only, to spot repeats across pages; nothing is printed or saved.
async function fetchFloor(floorId) {
  const devices = new Map();
  const notes = [];
  let topKeys = null;
  let morePage = false;
  let pages = 0;
  for (let page = 1; page <= MAX_PAGES; page++) {
    const path = `${CLIENTS_PATH}?floorId=${encodeURIComponent(floorId)}` + (page > 1 ? `&page=${page}` : "");
    const r = await get(path);
    if (r.status !== 200 || !r.body) {
      notes.push(explain(path, r));
      break;
    }
    pages = page;
    topKeys = topKeys || (Array.isArray(r.body) ? ["(array)"] : Object.keys(r.body));
    let added = 0;
    for (const c of resultsOf(r.body)) {
      const k = c.macAddress || c.deviceId || `#${devices.size}`;
      if (!devices.has(k)) { devices.set(k, c); added++; }
    }
    morePage = r.body.morePage === true;
    if (!morePage) break;
    if (page > 1 && added === 0) { notes.push("    the page parameter seems to be ignored"); break; }
  }
  if (morePage && pages === MAX_PAGES) notes.push(`    stopped after ${MAX_PAGES} pages`);
  return { records: [...devices.values()], pages, morePage, topKeys, notes };
}

async function main() {
  if (!KEY) {
    console.error("Space_Key is not set. Run:  read -s Space_Key && export Space_Key");
    process.exit(1);
  }
  console.log(`Cisco Spaces probe — ${new Date().toLocaleString()}\n`);

  // 1. Floor IDs
  console.log("1. Location hierarchy");
  let nodes = null;
  for (const path of HIERARCHY_PATHS) {
    const r = await get(path);
    if (r.status === 200 && r.body) {
      console.log(`  GET ${path} -> 200`);
      nodes = collectNodes(r.body);
      break;
    }
    console.log(explain(path, r));
    if (r.status === 401) process.exit(1);
  }

  const seen = new Set();
  const relevant = (nodes || []).filter((n) => {
    if (n.id == null) return false; // e.g. the "Oxford" site label repeated inside each floor
    if (![n.name, ...n.trail].some((s) => BUILDINGS.test(s))) return false;
    const key = n.id ?? [...n.trail, n.name].join(">");
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  if (nodes) {
    console.log(`  ${nodes.length} named nodes in total; ${relevant.length} under King Library / Recreational Sports Center:`);
    for (const n of relevant) {
      const from = n.trail.findIndex((s) => BUILDINGS.test(s));
      const path = [...n.trail.slice(from < 0 ? n.trail.length : from), n.name].join(" > ");
      console.log(`    ${levelOf(n).padEnd(12)} ${path}   id=${n.id ?? "?"}`);
    }
  }
  const floors = relevant.filter((n) => n.id && isFloor(n));

  // Without floor IDs, ask for everything once so the per-floor IDs still show up.
  if (!floors.length) {
    console.log("\n  No floors found; asking for all active clients instead.");
    const r = await get(CLIENTS_PATH);
    if (r.status !== 200 || !r.body) { console.log(explain(CLIENTS_PATH, r)); return; }
    const results = resultsOf(r.body);
    console.log(`  top-level keys: ${Array.isArray(r.body) ? "(array)" : Object.keys(r.body).join(", ")}`);
    console.log(`  ${results.length} records, more pages: ${r.body.morePage === true ? "yes" : "no"}`);
    console.log(`  per floorId: ${tally(results, (c) => c.floorId)}`);
    printFields(results);
    return;
  }

  // 2. Active clients per floor
  console.log(`\n2. Active clients per floor (${floors.length} floors)`);
  const all = [];
  let countMissing = false;
  let shownKeys = false;
  for (const floor of floors) {
    const building = floor.trail.filter((s) => BUILDINGS.test(s)).pop() || "";
    console.log(`\n  ${building} > ${floor.name}`);
    const f = await fetchFloor(floor.id);
    for (const note of f.notes) console.log(note);
    if (f.topKeys && !shownKeys) {
      console.log(`    response top-level keys: ${f.topKeys.join(", ")}`);
      shownKeys = true;
    }
    if (f.pages) {
      const recs = f.records;
      all.push(...recs);
      const rssi = recs.filter((c) => Number(findField(c, /^rssi$/i)) >= -70).length;
      const recent = recs.filter((c) => {
        const v = c.lastLocatedAt ?? c.lastLocationAt ?? c.lastSeen;
        const t = typeof v === "number" ? v : Date.parse(v);
        return !Number.isNaN(t) && Date.now() - t < RECENT_MS;
      }).length;
      const withUser = tally(recs, (c) => {
        const u = findField(c, /^user(name)?$/i);
        return u === undefined ? undefined : (u ? "yes" : "no");
      });
      console.log(`    devices: ${recs.length}   pages: ${f.pages}   more pages left: ${f.morePage ? "yes" : "no"}`);
      console.log(`    associated: ${tally(recs, (c) => c.associated)}`);
      console.log(`    computeType: ${tally(recs, (c) => c.computeType)}`);
      // Only campus network names are printed: other SSIDs can be hotspot names
      // or MAC-like strings that identify a person or device.
      console.log(`    ssid: ${tally(recs, (c) => {
        const s = findField(c, /^ssid$/i);
        if (s === undefined || !s) return s;
        return /^MiamiOH/i.test(s) ? s : "other network";
      })}`);
      console.log(`    has a username: ${withUser}`);
      console.log(`    source: ${tally(recs, (c) => findField(c, /source/i))}`);
      console.log(`    RSSI >= -70: ${rssi}   seen in last 30 min: ${recent}`);
      console.log(`    records from another floor (filter ignored?): ${recs.filter((c) => c.floorId !== undefined && c.floorId !== floor.id).length}`);
    }
    if (!countMissing) {
      const p = `${CLIENTS_PATH}/count?floorId=${encodeURIComponent(floor.id)}`;
      const r = await get(p);
      if (r.status === 404) countMissing = true;
      console.log(`    count endpoint: ${r.status} ${scrub(r.text)}`);
    }
  }
  printFields(all);
}

main().catch((err) => {
  console.error(scrub(err && err.stack ? err.stack : err));
  process.exit(1);
});
