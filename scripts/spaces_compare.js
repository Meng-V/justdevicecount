/**
 * spaces_compare.js — compare the Cisco Spaces parallel run with CMX.
 *
 * Reads STORED_DATA_DIR/spaces_shadow/*.jsonl (written by modules/spacesShadow.js)
 * and, for several candidate filters, shows how the Spaces count compares with
 * the CMX count written in the same quarter hour.  Counts only: the files hold
 * nothing that identifies a device or a person.
 *
 * Usage (on the server):
 *   cd /opt/devicecount/current
 *   STORED_DATA_DIR=/home/qum/stored_data node scripts/spaces_compare.js
 *   ... --from 2026-12-17 --to 2026-12-31     (dates in Eastern time, inclusive)
 *
 * Flags each device can carry (see modules/spacesShadow.js):
 *   R signal ok   T located in last 30 min   V SSID not visitor/gaming
 *   B inside the counting area   A connected   N NOTIFICATION source
 *   S campus network   F fixed-device list   W staff list
 */
"use strict";

const fs   = require("fs");
const path = require("path");

const APP_TZ = process.env.TZ || "America/New_York";
const STORED_DATA_DIR = process.env.STORED_DATA_DIR
  ? path.resolve(process.env.STORED_DATA_DIR)
  : path.resolve(__dirname, "..", "stored_data");
const DIR = path.join(STORED_DATA_DIR, "spaces_shadow");

// [label, flags the device must have, flags it must not have]
const RULES = [
  ["raw: everything Spaces lists",          "",      ""],
  ["CMX checks (signal, 30 min, SSID, area)", "RTVB",  ""],
  ["CMX checks + connected only",            "RTVBA", ""],
  ["CMX checks, no NOTIFICATION",            "RTVB",  "N"],
  ["campus networks (signal, 30 min, area)", "RTBS",  ""],
  ["campus networks - fixed devices",        "RTBS",  "F"],
  ["campus networks - fixed - staff",        "RTBS",  "FW"],
  ["CMX checks - fixed - staff",             "RTVB",  "FW"],
];

const FLOORS = { king: ["ground", "first", "second", "third"], rec: ["ground", "first"] };
const NAMES  = { king: "King Library", rec: "Recreation Center" };

function arg(name) {
  const i = process.argv.indexOf(name);
  return i > 0 ? process.argv[i + 1] : null;
}

const localDate = (iso) => new Date(iso).toLocaleDateString("en-CA", { timeZone: APP_TZ });

function readRecords(from, to) {
  if (!fs.existsSync(DIR)) return [];
  const out = [];
  for (const file of fs.readdirSync(DIR).filter((f) => f.endsWith(".jsonl")).sort()) {
    for (const line of fs.readFileSync(path.join(DIR, file), "utf8").split("\n")) {
      if (!line.trim()) continue;
      let r;
      try { r = JSON.parse(line); } catch { continue; }
      const d = localDate(r.ts);
      if ((from && d < from) || (to && d > to)) continue;
      out.push(r);
    }
  }
  return out;
}

function countFloor(f, need, not) {
  let n = 0;
  for (const [key, count] of Object.entries(f.flags || {})) {
    if ([...need].every((ch) => key.includes(ch)) && ![...not].some((ch) => key.includes(ch))) n += count;
  }
  return n;
}

const mean = (xs) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : NaN);

function pearson(xs, ys) {
  const mx = mean(xs), my = mean(ys);
  let sxy = 0, sxx = 0, syy = 0;
  for (let i = 0; i < xs.length; i++) {
    sxy += (xs[i] - mx) * (ys[i] - my);
    sxx += (xs[i] - mx) ** 2;
    syy += (ys[i] - my) ** 2;
  }
  return sxx && syy ? sxy / Math.sqrt(sxx * syy) : NaN;
}

const fmt = (v, d = 1) => (Number.isFinite(v) ? v.toFixed(d) : "-");
const pad = (s, n) => String(s).padEnd(n);
const lpad = (s, n) => String(s).padStart(n);

function report(kind, records) {
  const floors = FLOORS[kind];
  // A cycle is usable when every floor answered and paging completed.
  const usable = records.filter((r) => {
    const b = r[kind];
    return b && floors.every((fl) => b.floors[fl] && b.floors[fl].ok && !b.floors[fl].incomplete);
  });
  const paired = usable.filter((r) => r[kind].cmx);
  const noCmx  = usable.filter((r) => !r[kind].cmx);
  const failed = records.length - usable.length;

  console.log(`\n=== ${NAMES[kind]} ===`);
  console.log(`cycles: ${records.length} read, ${paired.length} with a CMX reading, ` +
    `${noCmx.length} without (mostly overnight silent hours), ${failed} with a failed or incomplete floor`);
  if (!usable.length) return;

  const cmxTotal = paired.map((r) => r[kind].cmx.patrons);
  console.log(`\nWhole building, cycles with both readings — CMX mean ${fmt(mean(cmxTotal))}`);
  console.log(`  ${pad("filter", 42)}${lpad("Spaces", 8)}${lpad("diff", 8)}${lpad("|diff|", 8)}${lpad("ratio", 7)}${lpad("corr", 6)}${lpad("closed", 8)}`);
  for (const [label, need, not] of RULES) {
    const sp   = paired.map((r) => floors.reduce((s, fl) => s + countFloor(r[kind].floors[fl], need, not), 0));
    const diff = sp.map((v, i) => v - cmxTotal[i]);
    const closed = noCmx.map((r) => floors.reduce((s, fl) => s + countFloor(r[kind].floors[fl], need, not), 0));
    console.log(
      `  ${pad(label, 42)}${lpad(fmt(mean(sp)), 8)}${lpad(fmt(mean(diff)), 8)}` +
      `${lpad(fmt(mean(diff.map(Math.abs))), 8)}${lpad(fmt(mean(sp) / mean(cmxTotal), 2), 7)}` +
      `${lpad(fmt(pearson(sp, cmxTotal), 2), 6)}${lpad(fmt(mean(closed)), 8)}`
    );
  }
  console.log("  diff = Spaces - CMX per cycle; ratio = Spaces mean / CMX mean; corr = how closely");
  console.log("  the two rise and fall together (1.00 = perfectly); closed = Spaces mean when CMX");
  console.log("  has no reading, i.e. the always-on devices overnight.");

  console.log(`\nPer floor, means over cycles with both readings (Spaces / CMX):`);
  console.log(`  ${pad("filter", 42)}${floors.map((fl) => lpad(fl, 13)).join("")}`);
  const cmxFloor = floors.map((_, i) => mean(paired.map((r) => r[kind].cmx.countByFloor[i])));
  for (const [label, need, not] of RULES) {
    const cells = floors.map((fl, i) => {
      const sp = mean(paired.map((r) => countFloor(r[kind].floors[fl], need, not)));
      return lpad(`${fmt(sp)} / ${fmt(cmxFloor[i])}`, 13);
    });
    console.log(`  ${pad(label, 42)}${cells.join("")}`);
  }

  const fixed = usable.map((r) => floors.reduce((s, fl) => s + countFloor(r[kind].floors[fl], "RTBF", ""), 0));
  const staff = usable.map((r) => floors.reduce((s, fl) => s + countFloor(r[kind].floors[fl], "RTBW", ""), 0));
  console.log(`\nOn the lists (signal, 30 min, area), mean per cycle: fixed devices ${fmt(mean(fixed))}, ` +
    `staff ${fmt(mean(staff))}  (max ${Math.max(...fixed)} / ${Math.max(...staff)})`);
}

function main() {
  const from = arg("--from");
  const to   = arg("--to");
  const records = readRecords(from, to);
  console.log(`Spaces vs CMX — ${DIR}${from || to ? ` (${from || "start"} to ${to || "now"})` : ""}`);
  if (!records.length) {
    console.log(from || to
      ? "No records in that date range."
      : "No records yet. Is SPACES_API_KEY set on the server, and has the app run past :02/:17/:32/:47?");
    return;
  }
  const last = records[records.length - 1];
  console.log(`${records.length} cycles, ${localDate(records[0].ts)} to ${localDate(last.ts)}; ` +
    `lists now: fixed ${last.lists.fixedUsers} usernames + ${last.lists.fixedMacs} MACs, staff ${last.lists.staff}`);
  report("king", records);
  report("rec", records);
}

main();
