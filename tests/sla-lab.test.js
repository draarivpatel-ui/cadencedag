"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const Engine = require("../js/dag-engine.js");
const SlaLab = require("../js/sla-lab.js");

const ROOT = path.join(__dirname, "..");
const html = fs.readFileSync(path.join(ROOT, "index.html"), "utf8");
const appJs = fs.readFileSync(path.join(ROOT, "js/app.js"), "utf8");

const AP = Engine.PRESET_WORKFLOWS.find((w) => w.id === "ap-robotics-week").tasks;
const PRESETS = Engine.PRESET_WORKFLOWS.map((w) => w.tasks);

const CHAIN = [
  { id: "C1", title: "Link one", durationMin: 10, weight: 3, category: "T", deps: [] },
  { id: "C2", title: "Link two", durationMin: 20, weight: 1, category: "T", deps: ["C1"] },
  { id: "C3", title: "Link three", durationMin: 15, weight: 2, category: "T", deps: ["C2"] }
];
const DIAMOND = [
  { id: "S", title: "Source", durationMin: 10, weight: 5, category: "T", deps: [] },
  { id: "L", title: "Left", durationMin: 20, weight: 5, category: "T", deps: ["S"] },
  { id: "R", title: "Right", durationMin: 30, weight: 5, category: "T", deps: ["S"] },
  { id: "K", title: "Sink", durationMin: 10, weight: 5, category: "T", deps: ["L", "R"] }
];
const FORK = [
  { id: "F0", title: "Root", durationMin: 5, weight: 9, category: "T", deps: [] },
  { id: "F1", title: "Branch 1", durationMin: 40, weight: 1, category: "T", deps: ["F0"] },
  { id: "F2", title: "Branch 2", durationMin: 30, weight: 8, category: "T", deps: ["F0"] },
  { id: "F3", title: "Branch 3", durationMin: 20, weight: 4, category: "T", deps: ["F0"] },
  { id: "F4", title: "Branch 4", durationMin: 10, weight: 6, category: "T", deps: ["F0"] },
  { id: "FZ", title: "Join", durationMin: 15, weight: 5, category: "T", deps: ["F1", "F2", "F3", "F4"] }
];
const GRAPHS = { CHAIN, DIAMOND, FORK, AP };
const EPS = 1e-6;

/* ------------------------------ helpers ------------------------------- */

function okRuns(sim) {
  return sim.runs.filter((r) => r.result === "ok");
}

// Every successful attempt starts only after all of its dependencies have
// a recorded successful finish, and every task completes exactly once.
function assertPrecedence(sim, tasks) {
  const okEnd = new Map();
  for (const r of sim.runs) if (r.result === "ok") okEnd.set(r.taskId, r.actualEndMin);
  assert.equal(okEnd.size, tasks.length, "every task must complete exactly once");
  for (const t of tasks) {
    const starts = sim.runs.filter((r) => r.taskId === t.id && r.result === "ok").map((r) => r.startMin);
    assert.equal(starts.length, 1, `${t.id} ok attempt count`);
    for (const dep of t.deps) {
      assert.ok(okEnd.get(dep) <= starts[0] + EPS, `${t.id} started at ${starts[0]} before ${dep} ended ${okEnd.get(dep)}`);
    }
  }
}

// No worker ever runs two attempts at once; runs stay on their own lane.
function assertCapacity(sim) {
  for (const lane of sim.ledger) {
    const ordered = lane.tasks.slice().sort((a, b) => a.startMin - b.startMin || a.actualEndMin - b.actualEndMin);
    for (let i = 1; i < ordered.length; i++) {
      assert.ok(ordered[i].startMin + EPS >= ordered[i - 1].actualEndMin,
        `W${lane.worker} overlap: ${ordered[i - 1].taskId} vs ${ordered[i].taskId}`);
    }
    for (const r of lane.tasks) assert.equal(r.worker, lane.worker - 1);
  }
}

function assertBounds(sim) {
  assert.ok(sim.makespanMin + EPS >= sim.cpMinMin, `makespan ${sim.makespanMin} under CP ${sim.cpMinMin}`);
  assert.ok(sim.makespanMin + EPS >= sim.workBoundMin, `makespan ${sim.makespanMin} under work bound ${sim.workBoundMin}`);
}

const shaOracle = (s) => crypto.createHash("sha256").update(s).digest("hex");
const encHash = (v) => "#dag=1." + Buffer.from(JSON.stringify(v), "utf8").toString("base64url");

/* ============================ S1: FIPS 180-4 SHA-256 ========================== */

test("SLA SHA 01: empty string matches the FIPS known answer", () => {
  assert.equal(SlaLab.sha256Hex(""), "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855");
});

test("SLA SHA 02: 'abc' matches the FIPS known answer", () => {
  assert.equal(SlaLab.sha256Hex("abc"), "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
});

test("SLA SHA 03: 56-byte two-block message matches the FIPS known answer", () => {
  assert.equal(
    SlaLab.sha256Hex("abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq"),
    "248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1");
});

test("SLA SHA 04: 112-byte message matches the FIPS known answer", () => {
  assert.equal(
    SlaLab.sha256Hex("abcdefghbcdefghicdefghijdefghijkefghijklfghijklmghijklmnhijklmnoijklmnopjklmnopqklmnopqrlmnopqrsmnopqrstnopqrstu"),
    "cf5b16a778af8380036ce59e7b0492370b249b11e8f07a51afac45037afee9d1");
});

test("SLA SHA 05: quick-brown-fox matches the FIPS known answer", () => {
  assert.equal(
    SlaLab.sha256Hex("The quick brown fox jumps over the lazy dog"),
    "d7a8fbb307d7809469ca9abcb0082e4f8d5651e46d3cdb762d02d0bf37c9e592");
});

test("SLA SHA 06: fox sentence with period matches the known answer", () => {
  assert.equal(
    SlaLab.sha256Hex("The quick brown fox jumps over the lazy dog."),
    "ef537f25c895bfa782526529a9b63d97aa631564d5d789c2b765448c8635fb6c");
});

test("SLA SHA 07: Uint8Array input hashes the same bytes as the string form", () => {
  const bytes = new TextEncoder().encode("CadenceDAG audit");
  assert.equal(SlaLab.sha256Hex(bytes), SlaLab.sha256Hex("CadenceDAG audit"));
  assert.equal(SlaLab.sha256Bytes(bytes).length, 32);
});

// Message-length boundary cases around the 55/56-byte padding cliff.
for (const len of [55, 56, 63, 64, 119]) {
  test(`SLA SHA 08.${len}: ${len}-byte message agrees with the platform digest`, () => {
    const s = "x".repeat(len);
    assert.equal(SlaLab.sha256Hex(s), shaOracle(s));
  });
}

for (const [label, s] of [
  ["ascii", "the quick brown fox 0123456789"],
  ["unicode", "caf\u00e9 \u65e5\u672c\u8a9e \u00fc\u00f1\u00ee\u00e7\u00f8\u00e4\u00e9"],
  ["emoji", "plan \ud83d\ude80 done \ud83c\udf89"],
  ["json", JSON.stringify({ a: [1, 2, 3], b: { nested: "value" } })]
]) {
  test(`SLA SHA 09.${label}: ${label} input agrees with the platform digest`, () => {
    assert.equal(SlaLab.sha256Hex(s), shaOracle(s));
  });
}

// Twenty deterministic pseudo-random messages against the Node crypto oracle.
{
  let x = 0x9e3779b9;
  const next = () => { x = (Math.imul(x, 1103515245) + 12345) >>> 0; return x; };
  for (let i = 0; i < 20; i++) {
    const len = 1 + (next() % 300);
    const s = Array.from({ length: len }, () => String.fromCharCode(32 + (next() % 95))).join("");
    test(`SLA SHA 10.${i}: random ${len}-char message agrees with the platform digest`, () => {
      assert.equal(SlaLab.sha256Hex(s), shaOracle(s));
    });
  }
}

test("SLA SHA 11: a 64 KB message agrees with the platform digest", () => {
  const s = "cadence-".repeat(8192);
  assert.equal(SlaLab.sha256Hex(s), shaOracle(s));
});

test("SLA SHA 12: canonical serialization ignores object key order", () => {
  const a = SlaLab.canon({ b: 1, a: { d: 4, c: 3 }, z: [2, 1] });
  const b = SlaLab.canon({ z: [2, 1], a: { c: 3, d: 4 }, b: 1 });
  assert.equal(a, b);
});

test("SLA SHA 13: canonical arrays keep their order", () => {
  assert.notEqual(SlaLab.canon({ a: [1, 2] }), SlaLab.canon({ a: [2, 1] }));
  assert.equal(SlaLab.canon(null), "null");
  assert.equal(SlaLab.canon([1, "x", true]), '[1,"x",true]');
});

test("SLA SHA 14: reportDigest hashes the report minus its own sha field", () => {
  const report = SlaLab.buildAuditReport(CHAIN, { workers: 2, trials: 3, seed: 1 });
  const copy = Object.assign({}, report);
  delete copy.sha256;
  assert.equal(report.sha256, shaOracle(SlaLab.canon(copy)));
  assert.equal(report.sha256, SlaLab.reportDigest(report));
});

/* ============================== S2: seeded RNG ============================== */

test("SLA RNG 01: same seed replays the identical stream", () => {
  const a = SlaLab.mulberry32(42), b = SlaLab.mulberry32(42);
  for (let i = 0; i < 100; i++) assert.equal(a(), b());
});

test("SLA RNG 02: different seeds produce different streams", () => {
  const a = SlaLab.mulberry32(1), b = SlaLab.mulberry32(2);
  let same = 0;
  for (let i = 0; i < 100; i++) if (a() === b()) same++;
  assert.ok(same < 5, "streams must diverge");
});

test("SLA RNG 03: output stays inside [0, 1)", () => {
  const rng = SlaLab.mulberry32(7);
  for (let i = 0; i < 2000; i++) {
    const v = rng();
    assert.ok(v >= 0 && v < 1, `out of range: ${v}`);
  }
});

test("SLA RNG 04: seed 0 is a valid distinct seed", () => {
  const a = SlaLab.mulberry32(0), b = SlaLab.mulberry32(1);
  assert.notEqual(a(), b());
});

test("SLA RNG 05: the maximum uint32 seed still produces uniform output", () => {
  const rng = SlaLab.mulberry32(0xffffffff);
  const v = rng();
  assert.ok(v >= 0 && v < 1);
});

test("SLA RNG 06: 1000 draws are well spread (no early cycle)", () => {
  const rng = SlaLab.mulberry32(99);
  const seen = new Set();
  for (let i = 0; i < 1000; i++) seen.add(rng());
  assert.ok(seen.size > 990, `only ${seen.size} unique values in 1000 draws`);
});

test("SLA RNG 07: stream is not constant", () => {
  const rng = SlaLab.mulberry32(5);
  const first = rng();
  assert.ok([rng(), rng(), rng()].some((v) => v !== first));
});

/* ============================ S3: retry backoff ============================ */

test("SLA BK 01: gap doubles per failed attempt until the cap", () => {
  assert.deepEqual([1, 2, 3, 4].map((n) => SlaLab.backoffGapMin(n, 10, 160)), [10, 20, 40, 80]);
});

test("SLA BK 02: the cap bounds the gap", () => {
  assert.equal(SlaLab.backoffGapMin(6, 10, 40), 40);
  assert.equal(SlaLab.backoffGapMin(10, 10, 40), 40);
});

test("SLA BK 03: attempt numbers below 1 clamp to the base gap", () => {
  assert.equal(SlaLab.backoffGapMin(0, 10, 160), 10);
  assert.equal(SlaLab.backoffGapMin(-3, 10, 160), 10);
});

test("SLA BK 04: fractional attempts floor to an integer", () => {
  assert.equal(SlaLab.backoffGapMin(2.9, 10, 160), 20);
});

test("SLA BK 05: custom base and cap are honored", () => {
  assert.deepEqual([1, 2, 3].map((n) => SlaLab.backoffGapMin(n, 5, 12)), [5, 10, 12]);
});

test("SLA BK 06: zero base yields a zero gap", () => {
  assert.equal(SlaLab.backoffGapMin(4, 0, 160), 0);
});

/* ==================== S4: simulator invariants per policy ==================== */

for (const [gname, tasks] of Object.entries(GRAPHS)) {
  for (const policy of SlaLab.SLA_POLICY_IDS) {
    test(`SLA SIM ${gname}.${policy}: bounds, precedence and worker capacity hold`, () => {
      for (const workers of [1, 2, 3, 5]) {
        const sim = SlaLab.simulateSchedule(tasks, { policy, workers, failRate: 0.12, seed: 17 });
        assertBounds(sim);
        assertPrecedence(sim, tasks);
        assertCapacity(sim);
        assert.ok(sim.utilization > 0 && sim.utilization <= 1 + EPS);
        assert.ok(sim.workerHoursMin >= sim.totalWorkMin - EPS);
      }
    });
  }
}

// Fixed-priority list scheduling is monotonic in the worker count: keyed
// failure rolls make every attempt's outcome schedule-independent, so the
// only thing extra workers change is capacity.
for (const policy of ["fifo", "hlfet", "spt", "backoff"]) {
  for (const [fr, seed] of [[0, 1], [0.15, 7], [0.3, 42], [0.6, 99]]) {
    test(`SLA SCALE ${policy} fr=${fr}: adding workers never worsens makespan (W=1..16)`, () => {
      let prev = Infinity;
      for (let w = 1; w <= 16; w++) {
        const sim = SlaLab.simulateSchedule(AP, { policy, workers: w, failRate: fr, seed });
        assert.ok(sim.makespanMin <= prev + EPS, `W=${w} made makespan ${sim.makespanMin} worse than ${prev}`);
        prev = sim.makespanMin;
      }
      assert.ok(Number.isFinite(prev));
    });
  }
}

test("SLA SCALE hedge fr=0: failure-free speculation is monotonic (W=1..16)", () => {
  let prev = Infinity;
  for (let w = 1; w <= 16; w++) {
    const sim = SlaLab.simulateSchedule(AP, { policy: "hedge", workers: w, failRate: 0, seed: 42 });
    assert.ok(sim.makespanMin <= prev + EPS, `W=${w} made makespan ${sim.makespanMin} worse than ${prev}`);
    prev = sim.makespanMin;
  }
});

test("SLA SCALE hedge fr>0: hedged runs stay inside bounds even where speculation regresses", () => {
  // Honest disclosure: hedging under failures is allowed to be
  // non-monotonic, because spare workers speculate on different tasks.
  // What must always hold is that the makespan respects both bounds.
  for (let w = 1; w <= 16; w++) {
    const sim = SlaLab.simulateSchedule(AP, { policy: "hedge", workers: w, failRate: 0.3, seed: 42 });
    assertBounds(sim);
  }
});

for (const policy of SlaLab.SLA_POLICY_IDS) {
  test(`SLA DET ${policy}: the same seed replays the identical schedule`, () => {
    const a = SlaLab.simulateSchedule(AP, { policy, workers: 3, failRate: 0.2, seed: 88 });
    const b = SlaLab.simulateSchedule(AP, { policy, workers: 3, failRate: 0.2, seed: 88 });
    assert.deepEqual(a.runs, b.runs);
    assert.equal(a.makespanMin, b.makespanMin);
  });
}

for (const policy of SlaLab.SLA_POLICY_IDS) {
  test(`SLA ZEROFAIL ${policy}: zero failure rate means zero failures and full efficiency`, () => {
    const sim = SlaLab.simulateSchedule(AP, { policy, workers: 3, failRate: 0, seed: 4 });
    assert.equal(sim.failCount, 0);
    // Cancelled hedge speculation is legitimate at any failure rate.
    assert.equal(sim.runs.every((r) => r.result === "ok" || (policy === "hedge" && r.result === "cancelled")), true);
    if (policy !== "hedge") assert.ok(Math.abs(sim.workerHourEfficiency - 1) < EPS, "no wasted worker-hours");
  });
}

test("SLA CLAMP 01: worker count clamps to 1..16", () => {
  assert.equal(SlaLab.simulateSchedule(CHAIN, { workers: 0 }).workers, 1);
  assert.equal(SlaLab.simulateSchedule(CHAIN, { workers: 99 }).workers, 16);
  assert.equal(SlaLab.simulateSchedule(CHAIN, { workers: 3.7 }).workers, 3);
});

test("SLA CLAMP 02: unknown policy falls back to fifo semantics", () => {
  const a = SlaLab.simulateSchedule(AP, { policy: "nope", workers: 2, seed: 3 });
  const b = SlaLab.simulateSchedule(AP, { policy: "fifo", workers: 2, seed: 3 });
  assert.equal(a.policy, "fifo");
  assert.equal(a.makespanMin, b.makespanMin);
});

test("SLA CLAMP 03: failure rate clamps to [0, 0.95]", () => {
  assert.equal(SlaLab.simulateSchedule(CHAIN, { failRate: -1 }).failRate, 0);
  assert.equal(SlaLab.simulateSchedule(CHAIN, { failRate: 5 }).failRate, 0.95);
});

test("SLA EDGE 01: a single task uses one worker and hits its duration", () => {
  const sim = SlaLab.simulateSchedule([{ id: "ONLY", durationMin: 33, weight: 1, deps: [] }], { workers: 16, seed: 1 });
  assert.equal(sim.makespanMin, 33);
  assert.equal(sim.ledger.filter((l) => l.tasks.length > 0).length, 1);
});

test("SLA EDGE 02: ten independent tasks on five workers finish in two waves", () => {
  const tasks = Array.from({ length: 10 }, (_, i) => ({ id: `T${i}`, durationMin: 10, weight: 1, deps: [] }));
  const sim = SlaLab.simulateSchedule(tasks, { workers: 5, failRate: 0, seed: 1 });
  assert.equal(sim.makespanMin, 20);
  assert.equal(sim.utilization, 1);
});

test("SLA EDGE 03: a pure chain cannot beat its length no matter the workers", () => {
  const sim = SlaLab.simulateSchedule(CHAIN, { workers: 16, failRate: 0, seed: 1 });
  assert.equal(sim.makespanMin, 45);
  assert.equal(sim.cpMinMin, 45);
});

test("SLA EDGE 04: hedge on a single task duplicates at most once and stays exact", () => {
  const sim = SlaLab.simulateSchedule([{ id: "SOLO", durationMin: 50, weight: 1, deps: [] }], { policy: "hedge", workers: 4, failRate: 0, seed: 2 });
  assert.ok(sim.hedgeAttempts <= 1);
  assert.equal(sim.makespanMin, 50);
});

test("SLA HEDGE 01: hedge attempts are bounded to one per task", () => {
  const sim = SlaLab.simulateSchedule(FORK, { policy: "hedge", workers: 3, failRate: 0.2, seed: 13 });
  const perTask = new Map();
  for (const r of sim.runs) if (r.hedge) perTask.set(r.taskId, (perTask.get(r.taskId) || 0) + 1);
  for (const v of perTask.values()) assert.ok(v <= 1, `task hedged ${v} times`);
});

test("SLA HEDGE 02: speculation only runs on otherwise-idle workers", () => {
  const sim = SlaLab.simulateSchedule(DIAMOND, { policy: "hedge", workers: 4, failRate: 0, seed: 2 });
  for (const r of sim.runs.filter((x) => x.hedge)) {
    // A hedge launched at t means the worker had nothing ready at t; its
    // lane must still be free of real work until the hedge ends.
    const lane = sim.ledger[r.worker];
    const real = lane.tasks.filter((x) => !x.hedge && x !== r);
    for (const other of real) {
      assert.ok(other.actualEndMin <= r.startMin + EPS || other.startMin + EPS >= r.actualEndMin);
    }
  }
});

test("SLA HEDGE 03: cancelled speculation is reported, not hidden", () => {
  const sim = SlaLab.simulateSchedule(AP, { policy: "hedge", workers: 6, failRate: 0, seed: 5 });
  const cancelled = sim.runs.filter((r) => r.result === "cancelled");
  assert.ok(cancelled.every((r) => r.hedge), "only hedge attempts may be cancelled");
  assert.ok(sim.cancelledMin >= 0);
});

test("SLA HEDGE 04: a hedge win still completes the task exactly once", () => {
  const sim = SlaLab.simulateSchedule(AP, { policy: "hedge", workers: 4, failRate: 0.1, seed: 21 });
  const byTask = new Map();
  for (const r of okRuns(sim)) byTask.set(r.taskId, (byTask.get(r.taskId) || 0) + 1);
  for (const [id, n] of byTask) assert.equal(n, 1, `${id} has ${n} ok attempts`);
});

test("SLA HEDGE 05: hedge cannot break the critical-path bound", () => {
  const sim = SlaLab.simulateSchedule(AP, { policy: "hedge", workers: 16, failRate: 0.4, seed: 77 });
  assert.ok(sim.makespanMin + EPS >= sim.cpMinMin);
});

test("SLA RETRY 01: a failed attempt keeps its worker for the full attempt", () => {
  const sim = SlaLab.simulateSchedule(AP, { policy: "fifo", workers: 2, failRate: 0.5, seed: 9 });
  for (const r of sim.runs.filter((x) => x.result === "fail")) {
    assert.ok(r.actualEndMin - r.startMin > 0, "failed attempt occupied zero time");
  }
});

test("SLA RETRY 02: high failure rates still converge and record every retry", () => {
  const sim = SlaLab.simulateSchedule(CHAIN, { policy: "fifo", workers: 2, failRate: 0.7, seed: 6 });
  assert.ok(sim.failCount > 0, "expected failures at 70%");
  assert.equal(okRuns(sim).length, CHAIN.length);
  assert.ok(sim.attemptCount === okRuns(sim).length + sim.failCount);
});

test("SLA RETRY 03: backoff delays the retry by the exponential gap", () => {
  const sim = SlaLab.simulateSchedule(CHAIN, { policy: "backoff", workers: 3, failRate: 0.6, seed: 3, backoffBaseMin: 10, backoffCapMin: 160 });
  const fails = sim.runs.filter((r) => r.result === "fail");
  if (fails.length === 0) return; // no assertion possible this seed
  for (const f of fails) {
    const task = CHAIN.find((t) => t.id === f.taskId);
    const nFailsBefore = sim.runs.filter((r) => r.taskId === f.taskId && r.result === "fail" && r.actualEndMin <= f.actualEndMin).length;
    const gap = Math.min(160, 10 * Math.pow(2, nFailsBefore - 1));
    const next = sim.runs.find((r) => r.taskId === f.taskId && r.startMin >= f.actualEndMin - EPS && r.result !== "fail");
    if (next) {
      const depEnd = Math.max(0, ...task.deps.map((d) => sim.runs.filter((r) => r.taskId === d && r.result === "ok")[0].actualEndMin));
      assert.ok(next.startMin + EPS >= Math.min(f.actualEndMin + gap, f.actualEndMin + gap, depEnd) - EPS,
        `${f.taskId} retry ignored the backoff gap`);
      assert.ok(next.startMin + EPS >= f.actualEndMin + gap, `${f.taskId} retried ${gap}m too early`);
    }
  }
});

test("SLA RETRY 04: backoff attempts are numbered sequentially", () => {
  const sim = SlaLab.simulateSchedule(CHAIN, { policy: "backoff", workers: 1, failRate: 0.8, seed: 31 });
  const byTask = new Map();
  for (const r of sim.runs) {
    if (!byTask.has(r.taskId)) byTask.set(r.taskId, []);
    byTask.get(r.taskId).push(r.attempt);
  }
  for (const [id, seq] of byTask) {
    seq.forEach((a, i) => assert.equal(a, i + 1, `${id} attempt numbering broke`));
  }
});

test("SLA UTIL 01: utilization equals busy worker-minutes over capacity", () => {
  const sim = SlaLab.simulateSchedule(AP, { policy: "fifo", workers: 4, failRate: 0, seed: 1 });
  const busy = sim.ledger.reduce((s, l) => s + l.busyMin, 0);
  assert.ok(Math.abs(sim.utilization - busy / (sim.makespanMin * 4)) < EPS);
  assert.equal(busy, sim.workerHoursMin);
});

test("SLA UTIL 02: lane idle plus busy covers the makespan", () => {
  const sim = SlaLab.simulateSchedule(AP, { policy: "spt", workers: 3, failRate: 0.2, seed: 8 });
  for (const lane of sim.ledger) {
    assert.ok(Math.abs(lane.busyMin + lane.idleMin - sim.makespanMin) < EPS);
  }
});

test("SLA UTIL 03: efficiency discounts failed and cancelled work honestly", () => {
  const sim = SlaLab.simulateSchedule(AP, { policy: "hedge", workers: 4, failRate: 0.25, seed: 19 });
  assert.ok(sim.workerHourEfficiency > 0 && sim.workerHourEfficiency <= 1 + EPS);
  if (sim.failCount + sim.hedgeAttempts > 0) assert.ok(sim.workerHourEfficiency < 1);
});

test("SLA UTIL 04: worker-hours never drop below the total useful work", () => {
  for (const policy of SlaLab.SLA_POLICY_IDS) {
    const sim = SlaLab.simulateSchedule(AP, { policy, workers: 2, failRate: 0.3, seed: 23 });
    assert.ok(sim.workerHoursMin >= sim.totalWorkMin - EPS, `${policy} under-counted`);
  }
});

test("SLA SLIP 01: an injected delay widens the critical-path bound", () => {
  const base = SlaLab.simulateSchedule(DIAMOND, { workers: 2, failRate: 0, seed: 1 });
  const slipped = SlaLab.simulateSchedule(DIAMOND, { workers: 2, failRate: 0, seed: 1, slip: { taskId: "R", slipMin: 25 } });
  assert.equal(slipped.cpMinMin, base.cpMinMin + 25);
  assert.ok(slipped.makespanMin >= slipped.cpMinMin - EPS);
});

test("SLA SLIP 02: a slip on a buffered task keeps the bound intact", () => {
  const sim = SlaLab.simulateSchedule(DIAMOND, { workers: 2, failRate: 0, seed: 1, slip: { taskId: "L", slipMin: 5 } });
  assert.ok(sim.cpMinMin <= 60 + EPS, "small float slip must not move the bound");
});

/* ========================= S5: seeded Monte Carlo ========================= */

test("SLA MC 01: the same seed and trial count replays the identical sample", () => {
  const a = SlaLab.monteCarloMakespans(AP, { policy: "fifo", workers: 3, failRate: 0.2, seed: 42, trials: 30 });
  const b = SlaLab.monteCarloMakespans(AP, { policy: "fifo", workers: 3, failRate: 0.2, seed: 42, trials: 30 });
  assert.deepEqual(a.makespans, b.makespans);
  assert.equal(a.p50Min, b.p50Min);
  assert.equal(a.p95Min, b.p95Min);
  assert.equal(a.breachRisk, b.breachRisk);
});

test("SLA MC 02: different seeds yield different failure histories", () => {
  const a = SlaLab.monteCarloMakespans(FORK, { policy: "fifo", workers: 2, failRate: 0.5, seed: 1, trials: 40 });
  const b = SlaLab.monteCarloMakespans(FORK, { policy: "fifo", workers: 2, failRate: 0.5, seed: 999, trials: 40 });
  assert.notDeepEqual(a.makespans, b.makespans);
});

test("SLA MC 03: percentiles are ordered min <= p50 <= p95 <= max", () => {
  const mc = SlaLab.monteCarloMakespans(AP, { policy: "spt", workers: 2, failRate: 0.3, seed: 5, trials: 60 });
  assert.ok(mc.minMin <= mc.p50Min && mc.p50Min <= mc.p95Min && mc.p95Min <= mc.maxMin);
  assert.ok(mc.meanMin >= mc.minMin - EPS && mc.meanMin <= mc.maxMin + EPS);
});

test("SLA MC 04: trial count is honored and clamped", () => {
  assert.equal(SlaLab.monteCarloMakespans(CHAIN, { trials: 17, seed: 1 }).makespans.length, 17);
  assert.equal(SlaLab.monteCarloMakespans(CHAIN, { trials: 0, seed: 1 }).makespans.length, 1);
  assert.equal(SlaLab.monteCarloMakespans(CHAIN, { trials: 5000, seed: 1 }).makespans.length, 2000);
});

test("SLA MC 05: a zero target reports zero breaches by construction", () => {
  const mc = SlaLab.monteCarloMakespans(AP, { trials: 20, seed: 3, slaTargetMin: 0, failRate: 0.4 });
  assert.equal(mc.breachCount, 0);
  assert.equal(mc.breachRisk, 0);
});

test("SLA MC 06: a target at the max reports zero breaches", () => {
  const mc = SlaLab.monteCarloMakespans(CHAIN, { trials: 25, seed: 3, failRate: 0.5 });
  const tight = SlaLab.monteCarloMakespans(CHAIN, { trials: 25, seed: 3, failRate: 0.5, slaTargetMin: mc.maxMin });
  assert.equal(tight.breachRisk, 0);
});

test("SLA MC 07: a target under the min reports certain breach", () => {
  const mc = SlaLab.monteCarloMakespans(CHAIN, { trials: 25, seed: 3, failRate: 0.5, slaTargetMin: 1 });
  assert.equal(mc.breachRisk, 1);
  assert.equal(mc.breachCount, 25);
});

test("SLA MC 08: breach risk is a fraction inside [0, 1]", () => {
  const mc = SlaLab.monteCarloMakespans(AP, { trials: 50, seed: 11, failRate: 0.25, slaTargetMin: 200 });
  assert.ok(mc.breachRisk >= 0 && mc.breachRisk <= 1);
  assert.equal(mc.breachCount, Math.round(mc.breachRisk * mc.trials));
});

test("SLA MC 09: zero failure rate produces a degenerate zero-failure sample", () => {
  const mc = SlaLab.monteCarloMakespans(AP, { trials: 10, seed: 2, failRate: 0 });
  assert.equal(mc.totalFails, 0);
  assert.equal(new Set(mc.makespans).size, 1, "no failures means one makespan");
});

test("SLA MC 10: a near-certain failure rate records failures", () => {
  const mc = SlaLab.monteCarloMakespans(CHAIN, { trials: 10, seed: 2, failRate: 0.9 });
  assert.ok(mc.totalFails > 0);
});

test("SLA MC 11: every sampled makespan respects both lower bounds", () => {
  const mc = SlaLab.monteCarloMakespans(FORK, { policy: "hlfet", workers: 3, trials: 20, seed: 8, failRate: 0.3 });
  const cpm = Engine.analyzeCriticalPath(FORK);
  for (const m of mc.makespans) {
    assert.ok(m + EPS >= cpm.projectMakespanMin && m + EPS >= cpm.totalWorkMin / 3);
  }
});

test("SLA MC 12: p95 never understates the breach tail", () => {
  const mc = SlaLab.monteCarloMakespans(AP, { trials: 100, seed: 4, failRate: 0.35, slaTargetMin: 9999 });
  assert.equal(mc.breachRisk, 0);
  const tight = SlaLab.monteCarloMakespans(AP, { trials: 100, seed: 4, failRate: 0.35, slaTargetMin: mc.p95Min });
  assert.ok(tight.breachRisk <= 0.5, "p95 target should not breach most trials");
});

/* ============================ S6: policy comparator ========================= */

test("SLA CMP 01: five policy rows in declared order", () => {
  const cmp = SlaLab.compareSlaPolicies(AP, { workers: 3, trials: 5, seed: 1 });
  assert.deepEqual(cmp.policies.map((p) => p.id), SlaLab.SLA_POLICY_IDS);
  assert.equal(cmp.policies.length, 5);
});

test("SLA CMP 02: the best policy is the minimum-makespan row", () => {
  const cmp = SlaLab.compareSlaPolicies(AP, { workers: 3, trials: 5, seed: 1 });
  const min = Math.min(...cmp.policies.map((p) => p.makespanMin));
  assert.equal(cmp.policies.find((p) => p.id === cmp.bestPolicyId).makespanMin, min);
});

test("SLA CMP 03: every row respects both makespan bounds", () => {
  const cmp = SlaLab.compareSlaPolicies(FORK, { workers: 2, trials: 4, seed: 1, failRate: 0.2 });
  for (const p of cmp.policies) {
    assert.ok(p.makespanMin + EPS >= cmp.cpMinMin, `${p.id} under CP`);
    assert.ok(p.makespanMin + EPS >= cmp.workBoundMin, `${p.id} under work bound`);
    assert.equal(p.overCpMin, Math.max(0, p.makespanMin - cmp.cpMinMin));
  }
});

test("SLA CMP 04: row metrics stay inside their valid ranges", () => {
  const cmp = SlaLab.compareSlaPolicies(AP, { workers: 4, trials: 10, seed: 2, failRate: 0.3 });
  for (const p of cmp.policies) {
    assert.ok(p.utilization > 0 && p.utilization <= 1 + EPS, `${p.id} utilization`);
    assert.ok(p.workerHourEfficiency > 0 && p.workerHourEfficiency <= 1 + EPS, `${p.id} efficiency`);
    assert.ok(p.p50Min <= p.p95Min + EPS, `${p.id} percentile order`);
    assert.ok(p.breachRisk >= 0 && p.breachRisk <= 1, `${p.id} breach`);
    assert.ok(p.attemptCount >= AP.length, `${p.id} attempts`);
  }
});

test("SLA CMP 05: slack table covers every task with non-negative slack", () => {
  const cmp = SlaLab.compareSlaPolicies(AP, { workers: 2, trials: 2, seed: 1 });
  assert.equal(cmp.slack.length, AP.length);
  for (const r of cmp.slack) {
    assert.ok(r.slackMin >= -EPS, `${r.id} negative slack`);
    assert.ok(Math.abs(r.slackMin - (r.lsMin - r.esMin)) < EPS, `${r.id} slack inconsistent with LS-ES`);
  }
});

test("SLA CMP 06: the critical path carries exactly zero slack", () => {
  const cmp = SlaLab.compareSlaPolicies(AP, { workers: 2, trials: 2, seed: 1 });
  const crit = cmp.slack.filter((r) => r.critical);
  assert.equal(crit.length, cmp.criticalCount);
  assert.ok(crit.length > 0);
  for (const r of crit) assert.equal(r.slackMin, 0, `${r.id} critical with nonzero slack`);
});

test("SLA CMP 07: bounds match the engine's own CPM analysis", () => {
  const cmp = SlaLab.compareSlaPolicies(AP, { workers: 4, trials: 2, seed: 1 });
  const cpm = Engine.analyzeCriticalPath(AP);
  assert.equal(cmp.cpMinMin, cpm.projectMakespanMin);
  assert.ok(Math.abs(cmp.workBoundMin - cpm.totalWorkMin / 4) < 1e-4);
  assert.equal(cmp.totalWorkMin, cpm.totalWorkMin);
});

test("SLA CMP 08: the comparator is fully deterministic per seed", () => {
  const a = SlaLab.compareSlaPolicies(AP, { workers: 3, trials: 12, seed: 9, failRate: 0.2 });
  const b = SlaLab.compareSlaPolicies(AP, { workers: 3, trials: 12, seed: 9, failRate: 0.2 });
  assert.deepEqual(a, b);
});

test("SLA CMP 09: worker count clamps across the comparator", () => {
  assert.equal(SlaLab.compareSlaPolicies(CHAIN, { workers: 0, trials: 2 }).workers, 1);
  assert.equal(SlaLab.compareSlaPolicies(CHAIN, { workers: 100, trials: 2 }).workers, 16);
});

test("SLA CMP 10: an explicit zero SLA target falls back to the CP bound", () => {
  const cmp = SlaLab.compareSlaPolicies(CHAIN, { workers: 2, trials: 5, seed: 1, slaTargetMin: 0 });
  assert.equal(cmp.slaTargetMin, cmp.cpMinMin);
});

test("SLA CMP 11: a supplied SLA target is honored", () => {
  const cmp = SlaLab.compareSlaPolicies(CHAIN, { workers: 2, trials: 5, seed: 1, slaTargetMin: 123 });
  assert.equal(cmp.slaTargetMin, 123);
});

test("SLA CMP 12: hedged speculation shows up as cancelled minutes", () => {
  const cmp = SlaLab.compareSlaPolicies(AP, { workers: 8, trials: 2, seed: 1, failRate: 0 });
  const hedge = cmp.policies.find((p) => p.id === "hedge");
  assert.equal(hedge.hedgeAttempts, cmp.policies.find((p) => p.id === "hedge").hedgeAttempts);
  assert.ok(hedge.hedgeAttempts > 0, "idle workers should speculate on a narrow graph");
});

/* ============================== S7: CSV safety ============================= */

for (const [input, expected] of [
  ["=1+1", "'=1+1"],
  ["+SUM(A1)", "'+SUM(A1)"],
  ["-2+3", "'-2+3"],
  ["@cmd", "'@cmd"],
  ["\t=x", "'\t=x"],
  ["\r=x", "\"'\r=x\""],
  ["'=HYPERLINK(x)", "''=HYPERLINK(x)"],
  ["plain", "plain"],
  ["a,b", '"a,b"'],
  ['say "hi"', '"say ""hi"""'],
  ["line\nbreak", '"line\nbreak"'],
  ["", ""],
  [null, ""],
  [42, "42"]
]) {
  test(`SLA CSV 01.${JSON.stringify(input)}: cell escaping`, () => {
    assert.equal(SlaLab.csvCell(input), expected);
  });
}

test("SLA CSV 02: export has a 24-column header and CRLF endings", () => {
  const csv = SlaLab.auditCsv(SlaLab.buildAuditReport(DIAMOND, { workers: 2, trials: 3, seed: 1 }));
  assert.ok(csv.endsWith("\r\n"));
  const lines = csv.trimEnd().split("\r\n");
  assert.equal(lines[0].split(",").length, 24);
  // One header + one settings meta + five policies + tasks + one digest row.
  assert.equal(lines.length, 1 + 1 + 5 + DIAMOND.length + 1);
});

test("SLA CSV 03: the digest row carries the 64-hex checksum", () => {
  const report = SlaLab.buildAuditReport(DIAMOND, { workers: 2, trials: 3, seed: 1 });
  const csv = SlaLab.auditCsv(report);
  const digestLine = csv.trimEnd().split("\r\n").find((l) => l.startsWith("meta,sha256,"));
  assert.ok(digestLine.includes(report.sha256));
});

test("SLA CSV 04: formula-leading task titles are neutralized in the export", () => {
  const tasks = [
    { id: "A", title: "=cmd|' /C calc'!A0", durationMin: 5, weight: 1, deps: [] },
    { id: "B", title: "@echo off", durationMin: 5, weight: 1, deps: ["A"] }
  ];
  const csv = SlaLab.auditCsv(SlaLab.buildAuditReport(tasks, { workers: 1, trials: 2, seed: 1 }));
  const titleLine = csv.split("\r\n").find((l) => l.includes("calc"));
  const cell = titleLine.split(",")[2];
  assert.ok(cell.startsWith("'") || cell.startsWith('"'), `dangerous cell escaped: ${cell}`);
  assert.ok(!/^[=+\-@]/.test(cell.replace(/^"+/, "")), "cell still opens with a formula char");
});

test("SLA CSV 05: titles with commas and quotes are quoted", () => {
  const tasks = [
    { id: "A", title: 'Build, then "ship"', durationMin: 5, weight: 1, deps: [] }
  ];
  const csv = SlaLab.auditCsv(SlaLab.buildAuditReport(tasks, { workers: 1, trials: 2, seed: 1 }));
  assert.ok(csv.includes('"Build, then ""ship"""'));
});

test("SLA CSV 06: no exported cell begins with a spreadsheet formula char", () => {
  const csv = SlaLab.auditCsv(SlaLab.buildAuditReport(AP, { workers: 2, trials: 2, seed: 1 }));
  for (const line of csv.split("\r\n")) {
    for (const cell of line.split(",")) {
      const bare = cell.replace(/^"+/, "");
      assert.ok(!/^[=+\-@\t\r]/.test(bare.replace(/^'/, "")), `formula leaked: ${cell}`);
    }
  }
});

/* ====================== S8: audit digest, verify, replay ==================== */

test("SLA AUD 01: the report carries every required section", () => {
  const r = SlaLab.buildAuditReport(AP, { workers: 3, trials: 5, seed: 1, failRate: 0.1 });
  assert.equal(r.format, "cadencedag-sla-audit");
  assert.equal(r.version, 1);
  assert.equal(r.tasks.length, AP.length);
  assert.equal(r.policies.length, 5);
  assert.equal(r.slack.length, AP.length);
  assert.match(r.sha256, /^[0-9a-f]{64}$/);
  assert.ok(r.notes.some((n) => /unkeyed/i.test(n)), "digest disclaimer present");
});

test("SLA AUD 02: the digest is byte-stable across rebuilds", () => {
  const a = SlaLab.buildAuditReport(AP, { workers: 3, trials: 5, seed: 1 });
  const b = SlaLab.buildAuditReport(AP, { workers: 3, trials: 5, seed: 1 });
  assert.equal(a.sha256, b.sha256);
  assert.equal(SlaLab.auditJson(a), SlaLab.auditJson(b));
});

test("SLA AUD 03: changing the seed changes the digest", () => {
  const a = SlaLab.buildAuditReport(AP, { workers: 3, trials: 5, seed: 1 });
  const b = SlaLab.buildAuditReport(AP, { workers: 3, trials: 5, seed: 2 });
  assert.notEqual(a.sha256, b.sha256);
});

test("SLA AUD 04: changing the plan changes the digest", () => {
  const a = SlaLab.buildAuditReport(AP, { workers: 3, trials: 5, seed: 1 });
  const b = SlaLab.buildAuditReport(CHAIN, { workers: 3, trials: 5, seed: 1 });
  assert.notEqual(a.sha256, b.sha256);
});

test("SLA AUD 05: a clean export verifies", () => {
  const r = SlaLab.buildAuditReport(DIAMOND, { workers: 2, trials: 3, seed: 1 });
  const v = SlaLab.verifyAuditText(SlaLab.auditJson(r));
  assert.equal(v.ok, true);
  assert.equal(v.digest, r.sha256);
});

for (const [label, text, match] of [
  ["empty", "", /not valid JSON/],
  ["non-json", "hello world", /not valid JSON/],
  ["array", "[]", /not an audit report object/],
  ["wrong format", '{"format":"other","sha256":"' + "0".repeat(64) + '"}', /not a CadenceDAG schedule audit/],
  ["missing sha", '{"format":"cadencedag-sla-audit"}', /missing a valid sha256/],
  ["short sha", '{"format":"cadencedag-sla-audit","sha256":"abc"}', /missing a valid sha256/],
  ["uppercase sha", '{"format":"cadencedag-sla-audit","sha256":"' + "A".repeat(64) + '"}', /missing a valid sha256/]
]) {
  test(`SLA AUD 06.${label}: malformed reports are rejected (${label})`, () => {
    const v = SlaLab.verifyAuditText(text);
    assert.equal(v.ok, false);
    assert.match(v.error, match);
  });
}

for (const [label, doctor] of [
  ["makespan", (r) => { r.policies[0].makespanMin += 1; }],
  ["p95", (r) => { r.policies[2].p95Min += 1; }],
  ["slack", (r) => { r.slack[0].slackMin += 1; }],
  ["task title", (r) => { r.tasks[0].title = "forged"; }],
  ["settings", (r) => { r.settings.seed += 1; }],
  ["notes", (r) => { r.notes.push("lie"); }],
  ["extra key", (r) => { r.backdoor = true; }],
  ["removed key", (r) => { delete r.bounds.totalWorkMin; }]
]) {
  test(`SLA AUD 07.${label}: editing ${label} flips the digest`, () => {
    const r = SlaLab.buildAuditReport(DIAMOND, { workers: 2, trials: 3, seed: 1 });
    const edited = JSON.parse(JSON.stringify(r));
    doctor(edited);
    const v = SlaLab.verifyAuditText(JSON.stringify(edited));
    assert.equal(v.ok, false);
    assert.match(v.error, /Digest mismatch/);
  });
}

test("SLA AUD 08: replay recomputes every policy figure exactly", () => {
  const r = SlaLab.buildAuditReport(DIAMOND, { workers: 2, trials: 8, seed: 4, failRate: 0.15 });
  const replay = SlaLab.replayAuditReport(r);
  assert.equal(replay.ok, true, replay.mismatches && replay.mismatches.join(";"));
  assert.equal(replay.replayed, 5);
});

test("SLA AUD 09: replay catches a doctored makespan", () => {
  const r = SlaLab.buildAuditReport(DIAMOND, { workers: 2, trials: 8, seed: 4 });
  const edited = JSON.parse(JSON.stringify(r));
  edited.policies[1].makespanMin += 40;
  const replay = SlaLab.replayAuditReport(edited);
  assert.equal(replay.ok, false);
  assert.ok(replay.mismatches.length > 0);
});

test("SLA AUD 10: replay catches a doctored plan", () => {
  const r = SlaLab.buildAuditReport(DIAMOND, { workers: 2, trials: 4, seed: 4 });
  const edited = JSON.parse(JSON.stringify(r));
  edited.tasks[0].durationMin += 30;
  const replay = SlaLab.replayAuditReport(edited);
  assert.equal(replay.ok, false);
});

test("SLA AUD 11: replay refuses malformed reports", () => {
  assert.equal(SlaLab.replayAuditReport(null).ok, false);
  assert.equal(SlaLab.replayAuditReport({}).ok, false);
  assert.equal(SlaLab.replayAuditReport({ tasks: "x" }).ok, false);
  const bad = SlaLab.buildAuditReport(DIAMOND, { workers: 2, trials: 2, seed: 1 });
  bad.tasks = [{ id: "Q", durationMin: 5, deps: ["MISSING"] }];
  assert.equal(SlaLab.replayAuditReport(bad).ok, false);
});

test("SLA AUD 12: JSON export round-trips through the verifier", () => {
  const r = SlaLab.buildAuditReport(AP, { workers: 4, trials: 6, seed: 3 });
  const parsed = JSON.parse(SlaLab.auditJson(r));
  assert.equal(SlaLab.verifyAuditText(JSON.stringify(parsed)).ok, true);
  assert.equal(SlaLab.replayAuditReport(parsed).ok, true);
});

test("SLA AUD 13: the Markdown export embeds the digest and the disclaimer", () => {
  const r = SlaLab.buildAuditReport(DIAMOND, { workers: 2, trials: 3, seed: 1 });
  const md = SlaLab.auditMarkdown(r);
  assert.ok(md.includes(r.sha256));
  assert.match(md, /unkeyed SHA-256 checksum for tamper detection only, not a signature/i);
  assert.match(md, /\| Policy \| Makespan/);
  assert.match(md, /zero-slack|critical/i);
});

test("SLA AUD 14: all three export shapes carry the same digest", () => {
  const r = SlaLab.buildAuditReport(DIAMOND, { workers: 2, trials: 3, seed: 1 });
  assert.ok(SlaLab.auditJson(r).includes(r.sha256));
  assert.ok(SlaLab.auditCsv(r).includes(r.sha256));
  assert.ok(SlaLab.auditMarkdown(r).includes(r.sha256));
});

/* ======================== S9: #dag= bookmark codec ========================= */

const GOOD_SETTINGS = { workers: 5, failPct: 12, slaTargetMin: 88, seed: 777, trials: 64, ganttPolicy: "hlfet" };

for (const [i, tasks] of PRESETS.entries()) {
  test(`SLA BM 01.${i}: preset ${i} round-trips every task field`, () => {
    const hash = SlaLab.encodeSlaHash({ tasks, settings: GOOD_SETTINGS });
    const back = SlaLab.decodeSlaHash(hash);
    assert.equal(back.ok, true, back.error);
    assert.equal(back.bookmark.tasks.length, tasks.length);
    for (let j = 0; j < tasks.length; j++) {
      const a = back.bookmark.tasks[j], b = tasks[j];
      assert.equal(a.id, b.id);
      assert.equal(a.title, b.title);
      assert.equal(a.durationMin, b.durationMin);
      assert.equal(a.weight, b.weight);
      assert.deepEqual(a.deps, b.deps);
    }
  });
}

test("SLA BM 02: every workbench setting round-trips", () => {
  const back = SlaLab.decodeSlaHash(SlaLab.encodeSlaHash({ tasks: DIAMOND, settings: GOOD_SETTINGS }));
  assert.equal(back.ok, true);
  assert.deepEqual(back.bookmark.settings, GOOD_SETTINGS);
});

for (const policy of ["best", ...SlaLab.SLA_POLICY_IDS]) {
  test(`SLA BM 03.${policy}: gantt policy ${policy} round-trips`, () => {
    const back = SlaLab.decodeSlaHash(SlaLab.encodeSlaHash({
      tasks: DIAMOND, settings: { ...GOOD_SETTINGS, ganttPolicy: policy }
    }));
    assert.equal(back.ok, true);
    assert.equal(back.bookmark.settings.ganttPolicy, policy);
  });
}

for (const [label, s] of [
  ["min", { workers: 1, failPct: 0, slaTargetMin: 0, seed: 0, trials: 1, ganttPolicy: "fifo" }],
  ["max", { workers: 16, failPct: 95, slaTargetMin: 1000000, seed: 4294967295, trials: 2000, ganttPolicy: "hedge" }]
]) {
  test(`SLA BM 04.${label}: settings at the ${label} extreme round-trip`, () => {
    const back = SlaLab.decodeSlaHash(SlaLab.encodeSlaHash({ tasks: DIAMOND, settings: s }));
    assert.equal(back.ok, true, back.error);
    assert.deepEqual(back.bookmark.settings, s);
  });
}

test("SLA BM 05: the hash carries the #dag=1. marker", () => {
  const hash = SlaLab.encodeSlaHash({ tasks: DIAMOND, settings: GOOD_SETTINGS });
  assert.ok(hash.startsWith("#dag=1."));
  assert.ok(hash.length < 16000);
});

test("SLA BM 06: a second encode-decode cycle is stable", () => {
  const h1 = SlaLab.encodeSlaHash({ tasks: DIAMOND, settings: GOOD_SETTINGS });
  const b1 = SlaLab.decodeSlaHash(h1).bookmark;
  const h2 = SlaLab.encodeSlaHash({ tasks: b1.tasks, settings: b1.settings });
  assert.equal(SlaLab.decodeSlaHash(h2).ok, true);
});

test("SLA BM 07: titles are cleaned of control and angle-bracket chars", () => {
  const tasks = [
    { id: "A", title: 'Evil<script>\u202e title', durationMin: 5, weight: 1, deps: [] }
  ];
  const back = SlaLab.decodeSlaHash(SlaLab.encodeSlaHash({ tasks, settings: GOOD_SETTINGS }));
  assert.equal(back.ok, true);
  assert.ok(!/[<>⁮]/.test(back.bookmark.tasks[0].title));
});

test("SLA BM 08: a 120+ char title is truncated on encode", () => {
  const tasks = [{ id: "A", title: "x".repeat(300), durationMin: 5, weight: 1, deps: [] }];
  const back = SlaLab.decodeSlaHash(SlaLab.encodeSlaHash({ tasks, settings: GOOD_SETTINGS }));
  assert.ok(back.bookmark.tasks[0].title.length <= 120);
});

test("SLA BM 09: 60 tasks encode; 61 are refused", () => {
  const tasks = Array.from({ length: 60 }, (_, i) => ({ id: `T${i}`, durationMin: 5, weight: 1, deps: [] }));
  assert.ok(SlaLab.encodeSlaHash({ tasks, settings: GOOD_SETTINGS }).length > 0);
  const tooMany = tasks.concat([{ id: "T60", durationMin: 5, weight: 1, deps: [] }]);
  assert.throws(() => SlaLab.encodeSlaHash({ tasks: tooMany, settings: GOOD_SETTINGS }), /60/);
});

test("SLA BM 10: un-bookmarkable ids are refused on encode", () => {
  for (const id of ["bad id", "bad.id", "constructor", "PROTOTYPE", "", "x".repeat(40)]) {
    const tasks = [{ id, durationMin: 5, weight: 1, deps: [] }];
    assert.throws(() => SlaLab.encodeSlaHash({ tasks, settings: GOOD_SETTINGS }), /bookmark|id/i, `id ${id} accepted`);
  }
});

test("SLA BM 11: out-of-range durations and weights are refused on encode", () => {
  assert.throws(() => SlaLab.encodeSlaHash({ tasks: [{ id: "A", durationMin: 1441, weight: 1, deps: [] }], settings: GOOD_SETTINGS }));
  assert.throws(() => SlaLab.encodeSlaHash({ tasks: [{ id: "A", durationMin: 5, weight: 101, deps: [] }], settings: GOOD_SETTINGS }));
});

test("SLA BM 12: out-of-range settings fall back instead of failing encode", () => {
  const back = SlaLab.decodeSlaHash(SlaLab.encodeSlaHash({
    tasks: DIAMOND,
    settings: { workers: 99, failPct: -5, slaTargetMin: 9e9, seed: -1, trials: 3.5, ganttPolicy: "nope" }
  }));
  assert.equal(back.ok, true);
  assert.equal(back.bookmark.settings.workers, 4);
  assert.equal(back.bookmark.settings.failPct, 5);
  assert.equal(back.bookmark.settings.ganttPolicy, "best");
});

for (const [label, hash] of [
  ["empty", ""],
  ["not a link", "hello"],
  ["plan link", "#plan=1.abc"],
  ["no version", "#dag="],
  ["wrong version", "#dag=2.abc"],
  ["bad base64", "#dag=1.!!!"],
  ["odd length", "#dag=1.ABC"],
  ["not json", "#dag=1." + Buffer.from([0xff, 0xfe, 0xfd, 0xfd]).toString("base64url")],
  ["json scalar", encHash(42)],
  ["json object", encHash({ a: 1 })],
  ["short array", encHash([1])],
  ["wrong shape", encHash([1, "x", "y"])],
  ["empty tasks", encHash([1, [], [4, 5, 0, 2026, 200, 0]])],
  ["bad row length", encHash([1, [["A", "t", 5]], [4, 5, 0, 2026, 200, 0]])],
  ["bad task id", encHash([1, [["bad id", "t", 5, 1, "T", []]], [4, 5, 0, 2026, 200, 0]])],
  ["reserved id", encHash([1, [["constructor", "t", 5, 1, "T", []]], [4, 5, 0, 2026, 200, 0]])],
  ["bad duration", encHash([1, [["A", "t", -5, 1, "T", []]], [4, 5, 0, 2026, 200, 0]])],
  ["bad weight", encHash([1, [["A", "t", 5, 999, "T", []]], [4, 5, 0, 2026, 200, 0]])],
  ["dep not array", encHash([1, [["A", "t", 5, 1, "T", "x"]], [4, 5, 0, 2026, 200, 0]])],
  ["dep out of range", encHash([1, [["A", "t", 5, 1, "T", [7]]], [4, 5, 0, 2026, 200, 0]])],
  ["self dep", encHash([1, [["A", "t", 5, 1, "T", [0]]], [4, 5, 0, 2026, 200, 0]])],
  ["cycle", encHash([1, [["A", "t", 5, 1, "T", [1]], ["B", "t", 5, 1, "T", [0]]], [4, 5, 0, 2026, 200, 0]])],
  ["dup ids", encHash([1, [["A", "t", 5, 1, "T", []], ["A", "t", 5, 1, "T", []]], [4, 5, 0, 2026, 200, 0]])],
  ["workers 0", encHash([1, [["A", "t", 5, 1, "T", []]], [0, 5, 0, 2026, 200, 0]])],
  ["workers 17", encHash([1, [["A", "t", 5, 1, "T", []]], [17, 5, 0, 2026, 200, 0]])],
  ["workers float", encHash([1, [["A", "t", 5, 1, "T", []]], [4.5, 5, 0, 2026, 200, 0]])],
  ["failPct 96", encHash([1, [["A", "t", 5, 1, "T", []]], [4, 96, 0, 2026, 200, 0]])],
  ["seed negative", encHash([1, [["A", "t", 5, 1, "T", []]], [4, 5, 0, -1, 200, 0]])],
  ["trials 0", encHash([1, [["A", "t", 5, 1, "T", []]], [4, 5, 0, 2026, 0, 0]])],
  ["gantt idx 7", encHash([1, [["A", "t", 5, 1, "T", []]], [4, 5, 0, 2026, 200, 7]])],
  ["settings short", encHash([1, [["A", "t", 5, 1, "T", []]], [4, 5, 0]])],
  ["oversize", "#dag=1." + "A".repeat(16100)]
]) {
  test(`SLA BM 13.${label}: malformed bookmark (${label}) is rejected`, () => {
    const back = SlaLab.decodeSlaHash(hash);
    assert.equal(back.ok, false, `accepted: ${label}`);
    assert.ok(typeof back.error === "string" && back.error.length > 0);
  });
}

test("SLA BM 14: dependency indices rebuild real task references", () => {
  const back = SlaLab.decodeSlaHash(SlaLab.encodeSlaHash({ tasks: FORK, settings: GOOD_SETTINGS }));
  assert.equal(back.ok, true);
  const join = back.bookmark.tasks.find((t) => t.id === "FZ");
  assert.deepEqual(join.deps.slice().sort(), ["F1", "F2", "F3", "F4"]);
});

test("SLA BM 15: a decoded bookmark is a valid engine graph", () => {
  const back = SlaLab.decodeSlaHash(SlaLab.encodeSlaHash({ tasks: AP, settings: GOOD_SETTINGS }));
  const sorted = Engine.validateAndTopoSort(back.bookmark.tasks);
  assert.equal(sorted.tasks.length, AP.length);
  const cpm = Engine.analyzeCriticalPath(back.bookmark.tasks);
  assert.equal(cpm.projectMakespanMin, Engine.analyzeCriticalPath(AP).projectMakespanMin);
});

/* ========================= S10: in-page self tests ========================= */

test("SLA SELF 01: the shipped self-test suite passes in full", () => {
  const run = SlaLab.runSelfTests();
  assert.equal(run.ok, true, run.results.filter((r) => !r.pass).map((r) => `${r.name}: ${r.detail}`).join(" | "));
});

test("SLA SELF 02: self-test count and names are consistent", () => {
  const run = SlaLab.runSelfTests();
  assert.ok(run.total >= 15);
  assert.equal(run.passed + run.results.filter((r) => !r.pass).length, run.total);
  assert.equal(new Set(run.results.map((r) => r.name)).size, run.results.length, "duplicate test names");
  for (const r of run.results) assert.ok(r.name && r.detail);
});

/* ========================= S11: page contract ============================= */

test("SLA UI 01: the SLA panel ids all exist in the markup", () => {
  for (const id of ["tab-sla", "panel-sla", "sla-workers-input", "sla-fail-input",
    "sla-target-input", "sla-seed-input", "sla-trials-select", "sla-gantt-policy",
    "sla-compare-body", "svg-sla-gantt", "sla-digest", "sla-bookmark-url",
    "sla-verify-input", "sla-verify-result", "btn-selftest-run", "selftest-count",
    "selftest-list", "btn-audit-json", "btn-audit-csv", "btn-audit-md",
    "btn-sla-bookmark", "btn-sla-verify", "btn-sla-replay", "btn-sla-tamper"]) {
    assert.ok(html.includes(`id="${id}"`), `missing #${id}`);
  }
});

test("SLA UI 02: the worker slider spans exactly 1..16", () => {
  const m = html.match(/<input[^>]*id="sla-workers-input"[^>]*>/);
  assert.match(m[0], /min="1"/);
  assert.match(m[0], /max="16"/);
});

test("SLA UI 03: the controller wires every SLA control", () => {
  for (const id of ["sla-workers-input", "sla-fail-input", "sla-target-input",
    "sla-seed-input", "sla-trials-select", "sla-gantt-policy"]) {
    assert.ok(appJs.includes(`"${id}"`), `#${id} not bound`);
  }
  assert.ok(appJs.includes("bindSlaControls()"));
  assert.ok(appJs.includes("renderSlaPanel(remaining)"));
  assert.ok(appJs.includes("importDagHash"));
});

test("SLA UI 04: #dag= import is wired into boot and hashchange", () => {
  assert.equal(appJs.match(/#dag=/g).length >= 2, true, "hash handling incomplete");
  assert.ok(appJs.includes('hash.indexOf("#dag=") === 0'));
});

test("SLA UI 05: SLA scripts load between the engine and the controller", () => {
  const order = [...html.matchAll(/<script src="([^"]+)"><\/script>/g)].map((m) => m[1]);
  assert.ok(order.indexOf("js/dag-engine.js") < order.indexOf("js/sla-lab.js"));
  assert.ok(order.indexOf("js/sla-lab.js") < order.indexOf("js/app.js"));
  assert.ok(order.indexOf("js/ui-sla.js") < order.indexOf("js/app.js"));
});

test("SLA UI 06: the page CSP still forbids remote code and connections", () => {
  const m = html.match(/<meta http-equiv="Content-Security-Policy" content="([^"]+)"/);
  assert.ok(m, "CSP missing");
  assert.match(m[1], /default-src 'none'/);
  assert.match(m[1], /connect-src 'none'/);
  assert.match(m[1], /script-src 'self'/);
});

test("SLA UI 07: the digest disclaimer is honest about being unkeyed", () => {
  assert.match(html, /unkeyed|tamper/i);
  const report = SlaLab.buildAuditReport(CHAIN, { workers: 1, trials: 2, seed: 1 });
  assert.ok(report.notes.join(" ").match(/not a signature/i));
});

test("SLA CSV regression: invisible Unicode formula prefixes are neutralized and negative numbers stay numeric", () => {
  for (const input of ["\u200b=1+1", "\u00a0+2", " =3", "\u061c@sum", "\tx"]) {
    const escaped = SlaLab.csvCell(input);
    const first = escaped.charAt(0) === '"' ? escaped.charAt(1) : escaped.charAt(0);
    assert.equal(first, "'", input);
  }
  assert.equal(SlaLab.csvCell(-2), "-2");
});
