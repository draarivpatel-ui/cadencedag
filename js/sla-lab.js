(function (root, factory) {
  if (typeof module === "object" && module.exports) {
    module.exports = factory(require("./dag-engine.js"));
  } else {
    root.CadenceSlaLab = factory(root.CadenceDagEngine);
  }
})(typeof globalThis !== "undefined" ? globalThis : this, function (Engine) {
  "use strict";

  /* ================================================================== */
  /* SLA lab: deterministic multi-worker DAG scheduling policies,        */
  /* seeded transient failures, retry backoff and speculative hedging,   */
  /* a seeded Monte Carlo SLA estimator, a pure-JS FIPS 180-4 SHA-256    */
  /* digest, checksummed audit exports and a hardened #dag= bookmark.    */
  /* ================================================================== */

  function numOr(value, fallback) {
    const n = Number(value);
    return Number.isFinite(n) ? n : fallback;
  }

  const SLA_POLICIES = [
    { id: "fifo", label: "FIFO ready queue" },
    { id: "hlfet", label: "Critical-path first (HLFET)" },
    { id: "spt", label: "Shortest processing time" },
    { id: "backoff", label: "Priority + backoff retry" },
    { id: "hedge", label: "Speculative hedge" }
  ];
  const SLA_POLICY_IDS = SLA_POLICIES.map((p) => p.id);
  const SLA_LIMITS = Object.freeze({
    workersMin: 1, workersMax: 16,
    failPctMax: 95,
    trialsMin: 1, trialsMax: 2000,
    seedMax: 4294967295,
    slaTargetMax: 1000000,
    backoffBase: 10, backoffCap: 160
  });

  /* ---------------------------- seeded RNG --------------------------- */

  // mulberry32: a tiny deterministic 32-bit PRNG. The whole simulator
  // consumes one stream of these uniforms in a fixed event order, so the
  // same seed always replays the identical failure history.
  function mulberry32(seed) {
    let a = seed >>> 0;
    return function () {
      a = (a + 0x6d2b79f5) >>> 0;
      let t = a;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  // Each attempt's outcome is a pure function of (seed, task, attempt
  // ordinal): the nth real attempt ("R1", "R2", ...) and the nth hedge
  // ("H1", ...) fail identically no matter how many workers ran or when
  // the attempt started. Failure history is schedule-independent, which
  // is what makes worker-count comparisons and Monte Carlo replays honest:
  // the same bad luck, only the capacity differs.
  function attemptRoll(seed, taskId, seq) {
    let h = (seed >>> 0) ^ 0x9e3779b9;
    const s = String(taskId) + "|" + String(seq);
    for (let i = 0; i < s.length; i++) {
      h = Math.imul(h ^ s.charCodeAt(i), 2654435761) >>> 0;
      h ^= h >>> 13;
    }
    return mulberry32(h)();
  }

  /* ------------------------- schedule simulator ---------------------- */

  // Exponential backoff between the end of a failed attempt and the moment
  // the task may re-enter the ready queue. attempt is 1-based for the
  // first retry after one failure.
  function backoffGapMin(failedAttempts, baseMin, capMin) {
    const n = Math.max(1, Math.floor(failedAttempts));
    const gap = baseMin * Math.pow(2, n - 1);
    return Math.min(capMin, gap);
  }

  /**
   * Event-driven finite-worker list scheduler with seeded transient
   * failures. Five deterministic policies share one simulator:
   *  - fifo:    ready tasks dispatch in the order they joined the queue
   *  - hlfet:   highest b-level first (longest path to the graph exit)
   *  - spt:     shortest remaining duration first
   *  - backoff: highest weight first; a failed attempt waits an
   *             exponential backoff before it may be retried
   *  - hedge:   hlfet order plus speculation: an idle worker launches a
   *             duplicate attempt of the bottleneck (latest-finishing)
   *             running task; the first attempt to finish wins and the
   *             loser is cancelled. Each task is hedged at most once.
   *
   * A transient failure model: every attempt carries a seeded roll
   * (attemptRoll, keyed by task and attempt ordinal) drawn at launch; on
   * resolution it succeeds iff roll >= failRate. Failed attempts still
   * occupied their worker for the full attempt and must be retried. Real
   * attempts and hedge attempts use separate ordinals, so speculation
   * never changes the failure history of real work.
   */
  function simulateSchedule(rawTasks, options) {
    const opts = options || {};
    const workers = Math.max(SLA_LIMITS.workersMin, Math.min(SLA_LIMITS.workersMax, Math.floor(numOr(opts.workers, 2))));
    const policy = SLA_POLICY_IDS.indexOf(opts.policy) === -1 ? "fifo" : opts.policy;
    const failRate = Math.max(0, Math.min(SLA_LIMITS.failPctMax / 100, numOr(opts.failRate, 0)));
    const seed = (numOr(opts.seed, 1) >>> 0);
    const backoffBaseMin = Math.max(0, numOr(opts.backoffBaseMin, SLA_LIMITS.backoffBase));
    const backoffCapMin = Math.max(backoffBaseMin, numOr(opts.backoffCapMin, SLA_LIMITS.backoffCap));
    const hedgeCap = Math.max(0, Math.floor(numOr(opts.hedgePerTask, 1)));

    const graph = Engine.validateAndTopoSort(rawTasks);
    const cpm = Engine.analyzeCriticalPath(rawTasks, opts.slip);

    // b-level: longest dependency chain from the task to a graph exit,
    // including the task's own duration. The classic HLFET priority.
    const bLevel = new Map();
    for (let i = cpm.topoOrder.length - 1; i >= 0; i--) {
      const id = cpm.topoOrder[i];
      const node = cpm.nodeMap.get(id);
      let best = 0;
      for (const sid of node.succs) best = Math.max(best, bLevel.get(sid));
      bLevel.set(id, node.effectiveDurationMin + best);
    }

    const remaining = new Map();
    const readyAt = new Map();
    const backoffUntil = new Map();
    const joinSeq = new Map();
    const realSeqOf = new Map();
    const realFailsOf = new Map();
    const hedgeSeqOf = new Map();
    const hedgesUsed = new Map();
    const endSuccess = new Map();
    for (const n of cpm.nodes) {
      remaining.set(n.id, n.deps.length);
      readyAt.set(n.id, n.deps.length === 0 ? 0 : Infinity);
      backoffUntil.set(n.id, 0);
      realSeqOf.set(n.id, 0);
      realFailsOf.set(n.id, 0);
      hedgeSeqOf.set(n.id, 0);
      hedgesUsed.set(n.id, 0);
    }
    let seqCounter = 0;
    for (const id of cpm.topoOrder) {
      if (remaining.get(id) === 0) joinSeq.set(id, seqCounter++);
    }

    const freeAt = new Array(workers).fill(0);
    const running = [];
    const runs = [];
    const done = new Set();
    const EPS = 1e-6;

    const attemptsOf = (taskId) => realSeqOf.get(taskId);

    function eligibleAt(id) {
      return Math.max(readyAt.get(id), backoffUntil.get(id));
    }
    function isDispatchable(id, t) {
      return remaining.get(id) === 0 && !done.has(id)
        && !running.some((a) => a.taskId === id && a.result === undefined)
        && eligibleAt(id) <= t + EPS;
    }
    function scoreOf(id, t) {
      const node = cpm.nodeMap.get(id);
      if (policy === "fifo") return [eligibleAt(id), joinSeq.get(id), id];
      if (policy === "spt") return [node.effectiveDurationMin, id];
      if (policy === "backoff") return [-node.weight, -bLevel.get(id), id];
      // hlfet and hedge share the bottleneck-first ordering.
      return [-bLevel.get(id), id];
    }
    function compareIds(a, b, t) {
      const sa = scoreOf(a, t), sb = scoreOf(b, t);
      for (let i = 0; i < sa.length; i++) {
        const x = sa[i], y = sb[i];
        if (typeof x === "number" && typeof y === "number") {
          if (Math.abs(x - y) > 1e-9) return x - y;
        } else {
          const c = String(x).localeCompare(String(y));
          if (c !== 0) return c;
        }
      }
      return 0;
    }

    function pushRun(a, result, actualEnd) {
      const node = cpm.nodeMap.get(a.taskId);
      runs.push({
        taskId: a.taskId,
        title: node.title,
        worker: a.worker,
        startMin: a.start,
        endMin: a.end,
        actualEndMin: actualEnd,
        attempt: a.attempt,
        hedge: a.hedge,
        result,
        slackMin: node.totalFloatMin,
        critical: Math.abs(node.totalFloatMin) < 1e-6
      });
    }

    // Resolve every attempt ending at or before t, in (end, worker) order.
    // A success cancels any sibling attempt immediately at this event time.
    function resolveEnds(t) {
      const due = running
        .filter((a) => a.end <= t + EPS && a.result === undefined)
        .sort((a, b) => (a.end - b.end) || (a.worker - b.worker));
      for (const a of due) {
        // An attempt resolved eagerly by a sibling's success at the same
        // event time must not be counted twice.
        if (a.result !== undefined) continue;
        // A sibling may already have finished this task at the same event
        // time; then this attempt is cancelled instead of rolling.
        if (done.has(a.taskId)) {
          a.result = "cancelled";
          a.actualEnd = a.end;
          freeAt[a.worker] = a.end;
          pushRun(a, "cancelled", a.end);
          removeFromRunning(a);
          continue;
        }
        const ok = a.roll >= failRate;
        if (ok) {
          a.result = "ok";
          a.actualEnd = a.end;
          freeAt[a.worker] = a.end;
          pushRun(a, "ok", a.end);
          removeFromRunning(a);
          done.add(a.taskId);
          endSuccess.set(a.taskId, a.end);
          // The first finisher wins: cancel sibling attempts at once.
          for (const sib of running.filter((x) => x.taskId === a.taskId && x.result === undefined)) {
            sib.result = "cancelled";
            sib.actualEnd = a.end;
            freeAt[sib.worker] = a.end;
            pushRun(sib, "cancelled", a.end);
            removeFromRunning(sib);
          }
          for (const sid of cpm.nodeMap.get(a.taskId).succs) {
            const rem = remaining.get(sid) - 1;
            remaining.set(sid, rem);
            if (rem === 0) {
              let earliest = 0;
              for (const dep of cpm.nodeMap.get(sid).deps) earliest = Math.max(earliest, endSuccess.get(dep));
              readyAt.set(sid, earliest);
              joinSeq.set(sid, seqCounter++);
            }
          }
        } else {
          a.result = "fail";
          a.actualEnd = a.end;
          freeAt[a.worker] = a.end;
          // Only real attempts drive retry numbering and backoff state;
          // a failed hedge never inflates the retry count of the twin it
          // speculated on.
          if (!a.hedge) realFailsOf.set(a.taskId, realFailsOf.get(a.taskId) + 1);
          pushRun(a, "fail", a.end);
          removeFromRunning(a);
          const stillRunning = running.some((x) => x.taskId === a.taskId && x.result === undefined);
          if (!stillRunning) {
            if (policy === "backoff") {
              backoffUntil.set(a.taskId, a.end + backoffGapMin(realFailsOf.get(a.taskId), backoffBaseMin, backoffCapMin));
            }
            joinSeq.set(a.taskId, seqCounter++);
          }
        }
      }
    }
    function removeFromRunning(a) {
      const idx = running.indexOf(a);
      if (idx !== -1) running.splice(idx, 1);
    }

    function dispatch(t) {
      for (;;) {
        const candidates = cpm.topoOrder.filter((id) => isDispatchable(id, t));
        if (!candidates.length) break;
        let w = -1;
        for (let i = 0; i < workers; i++) {
          if (freeAt[i] <= t + EPS) { w = i; break; }
        }
        if (w === -1) {
          // No free worker, but speculation is always preemptible: a hedge
          // attempt yields its worker the moment real work becomes ready.
          const victim = running.find((a) => a.hedge && a.result === undefined);
          if (!victim) return;
          victim.result = "cancelled";
          victim.actualEnd = t;
          freeAt[victim.worker] = t;
          pushRun(victim, "cancelled", t);
          removeFromRunning(victim);
          continue;
        }
        candidates.sort((a, b) => compareIds(a, b, t));
        const id = candidates[0];
        const node = cpm.nodeMap.get(id);
        const start = Math.max(t, eligibleAt(id), freeAt[w]);
        const seq = realSeqOf.get(id) + 1;
        realSeqOf.set(id, seq);
        const attempt = {
          taskId: id, worker: w, start,
          end: start + node.effectiveDurationMin,
          attempt: seq, hedge: false,
          roll: attemptRoll(seed, id, `R${seq}`)
        };
        running.push(attempt);
        freeAt[w] = attempt.end;
      }
      // Speculative hedge: workers still idle take a duplicate attempt on
      // the running bottleneck. The bottleneck is the live task with the
      // highest b-level (longest path to the graph exit), not the one
      // ending latest: speculating on a long non-critical task starves
      // the hedge budget exactly where failures hurt the deadline most.
      if (policy === "hedge" && hedgeCap > 0) {
        for (let w = 0; w < workers; w++) {
          if (freeAt[w] > t + EPS) continue;
          const live = running.filter((a) => a.result === undefined && !a.hedge && hedgesUsed.get(a.taskId) < hedgeCap);
          if (!live.length) return;
          live.sort((a, b) => (bLevel.get(b.taskId) - bLevel.get(a.taskId)) || (b.end - a.end) || compareIds(a.taskId, b.taskId, t));
          const target = live[0];
          const node = cpm.nodeMap.get(target.taskId);
          hedgesUsed.set(target.taskId, hedgesUsed.get(target.taskId) + 1);
          const hseq = hedgeSeqOf.get(target.taskId) + 1;
          hedgeSeqOf.set(target.taskId, hseq);
          const attempt = {
            taskId: target.taskId, worker: w, start: t,
            end: t + node.effectiveDurationMin,
            attempt: target.attempt, hedge: true,
            roll: attemptRoll(seed, target.taskId, `H${hseq}`)
          };
          running.push(attempt);
          freeAt[w] = attempt.end;
        }
      }
    }

    let t = 0;
    let guard = 0;
    const n = cpm.nodes.length;
    dispatch(0);
    while (done.size < n) {
      if (++guard > 200000) throw new Error("Simulation did not converge");
      resolveEnds(t);
      dispatch(t);
      if (done.size >= n) break;
      const runningEnds = running.filter((a) => a.result === undefined).map((a) => a.end);
      const waiting = cpm.topoOrder
        .filter((id) => remaining.get(id) === 0 && !done.has(id) && !running.some((a) => a.taskId === id && a.result === undefined))
        .map((id) => eligibleAt(id))
        .filter((x) => x > t + EPS);
      const nextT = Math.min(Infinity, ...runningEnds, ...waiting);
      if (!Number.isFinite(nextT)) {
        // Nothing running and nothing eligible means the only undone tasks
        // still wait on dependencies that can never finish: impossible for a
        // valid DAG, but fail loudly instead of looping.
        throw new Error("Simulation stalled: work remains but nothing can run");
      }
      t = nextT;
    }
    resolveEnds(t);

    const makespanMin = Math.max(0, ...Array.from(endSuccess.values()));
    const workerBusy = new Array(workers).fill(0);
    const ledger = freeAt.map((_, w) => ({ worker: w + 1, tasks: [], busyMin: 0, idleMin: 0 }));
    for (const r of runs) {
      const occupied = r.actualEndMin - r.startMin;
      workerBusy[r.worker] += occupied;
      ledger[r.worker].tasks.push(r);
      ledger[r.worker].busyMin += occupied;
    }
    ledger.forEach((lane) => { lane.idleMin = Math.max(0, makespanMin - lane.busyMin); });
    const workerHoursMin = workerBusy.reduce((a, b) => a + b, 0);
    const failCount = runs.filter((r) => r.result === "fail").length;
    const hedgeAttempts = runs.filter((r) => r.hedge).length;
    const cancelledMin = runs.filter((r) => r.result === "cancelled")
      .reduce((sum, r) => sum + (r.actualEndMin - r.startMin), 0);

    return {
      policy,
      workers,
      seed,
      failRate,
      cpm,
      runs,
      ledger,
      makespanMin,
      cpMinMin: cpm.projectMakespanMin,
      workBoundMin: Math.ceil(cpm.totalWorkMin / workers * 1e6) / 1e6,
      totalWorkMin: cpm.totalWorkMin,
      workerHoursMin,
      utilization: makespanMin > 0 ? workerHoursMin / (makespanMin * workers) : 0,
      // Useful work divided by every worker-hour occupied, including failed
      // and cancelled speculative attempts. Honest cost of retries.
      workerHourEfficiency: workerHoursMin > 0 ? cpm.totalWorkMin / workerHoursMin : 0,
      attemptCount: runs.length,
      failCount,
      hedgeAttempts,
      cancelledMin,
      backoffBaseMin,
      backoffCapMin
    };
  }

  /* --------------------- seeded Monte Carlo estimator ---------------- */

  /**
   * SLA breach risk by seeded Monte Carlo: `trials` independent
   * simulations, one per consecutive seed. The sample is deterministic for
   * a given seed, so reported p50/p95 numbers replay exactly. Percentiles
   * use the nearest-rank method.
   */
  function monteCarloMakespans(rawTasks, options) {
    const opts = options || {};
    const trials = Math.max(SLA_LIMITS.trialsMin, Math.min(SLA_LIMITS.trialsMax, Math.floor(numOr(opts.trials, 200))));
    const seed = Math.floor(numOr(opts.seed, 1)) >>> 0;
    const slaTargetMin = Math.max(0, numOr(opts.slaTargetMin, 0));
    const makespans = [];
    let failTotal = 0;
    for (let i = 0; i < trials; i++) {
      const sim = simulateSchedule(rawTasks, Object.assign({}, opts, { seed: seed + i }));
      makespans.push(sim.makespanMin);
      failTotal += sim.failCount;
    }
    const sorted = makespans.slice().sort((a, b) => a - b);
    const rank = (p) => sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(p * sorted.length) - 1))];
    const mean = sorted.reduce((a, b) => a + b, 0) / sorted.length;
    const breachCount = slaTargetMin > 0 ? sorted.filter((m) => m > slaTargetMin).length : 0;
    return {
      trials,
      seed,
      slaTargetMin,
      minMin: sorted[0],
      p50Min: rank(0.5),
      meanMin: Math.round(mean * 1e6) / 1e6,
      p95Min: rank(0.95),
      maxMin: sorted[sorted.length - 1],
      breachCount,
      breachRisk: sorted.length ? breachCount / sorted.length : 0,
      totalFails: failTotal,
      makespans
    };
  }

  /**
   * The comparator: every policy under the same worker pool, failure rate
   * and seeds. Reported makespans come from the deterministic base-seed
   * run; p50/p95/breach risk come from the seeded Monte Carlo sample.
   */
  function compareSlaPolicies(rawTasks, options) {
    const opts = options || {};
    const workers = Math.max(SLA_LIMITS.workersMin, Math.min(SLA_LIMITS.workersMax, Math.floor(numOr(opts.workers, 2))));
    const failRate = Math.max(0, Math.min(SLA_LIMITS.failPctMax / 100, numOr(opts.failRate, 0)));
    const seed = Math.floor(numOr(opts.seed, 1)) >>> 0;
    const trials = Math.max(SLA_LIMITS.trialsMin, Math.min(SLA_LIMITS.trialsMax, Math.floor(numOr(opts.trials, 200))));
    const cpm = Engine.analyzeCriticalPath(rawTasks, opts.slip);
    const cpMinMin = cpm.projectMakespanMin;
    const workBoundMin = Math.ceil(cpm.totalWorkMin / workers * 1e6) / 1e6;
    // A target of 0 means "the SLA is the critical-path lower bound":
    // breach risk then measures how often finite workers miss perfect
    // parallelism, not a user deadline.
    const slaTargetMin = Math.max(0, numOr(opts.slaTargetMin, 0)) || cpMinMin;

    const slack = cpm.nodes.map((n) => ({
      id: n.id,
      title: n.title,
      durationMin: n.effectiveDurationMin,
      esMin: n.esMin,
      efMin: n.efMin,
      lsMin: n.lsMin,
      lfMin: n.lfMin,
      slackMin: Math.abs(n.totalFloatMin) < 1e-6 ? 0 : n.totalFloatMin,
      critical: n.isCritical
    }));

    const policies = SLA_POLICIES.map((p) => {
      const sim = simulateSchedule(rawTasks, {
        policy: p.id, workers, failRate, seed,
        backoffBaseMin: opts.backoffBaseMin, backoffCapMin: opts.backoffCapMin,
        hedgePerTask: opts.hedgePerTask, slip: opts.slip
      });
      const mc = monteCarloMakespans(rawTasks, {
        policy: p.id, workers, failRate, seed, trials, slaTargetMin,
        backoffBaseMin: opts.backoffBaseMin, backoffCapMin: opts.backoffCapMin,
        hedgePerTask: opts.hedgePerTask, slip: opts.slip
      });
      return {
        id: p.id,
        label: p.label,
        makespanMin: sim.makespanMin,
        cpMinMin,
        workBoundMin,
        overCpMin: Math.max(0, sim.makespanMin - cpMinMin),
        utilization: sim.utilization,
        workerHoursMin: sim.workerHoursMin,
        workerHourEfficiency: sim.workerHourEfficiency,
        attemptCount: sim.attemptCount,
        failCount: sim.failCount,
        hedgeAttempts: sim.hedgeAttempts,
        cancelledMin: sim.cancelledMin,
        p50Min: mc.p50Min,
        p95Min: mc.p95Min,
        meanMin: mc.meanMin,
        maxMin: mc.maxMin,
        breachCount: mc.breachCount,
        breachRisk: mc.breachRisk
      };
    });
    let best = policies[0];
    for (const p of policies) if (p.makespanMin < best.makespanMin) best = p;
    return {
      workers,
      failRate,
      seed,
      trials,
      slaTargetMin,
      cpMinMin,
      workBoundMin,
      totalWorkMin: cpm.totalWorkMin,
      taskCount: cpm.nodes.length,
      criticalCount: cpm.criticalTaskIds.length,
      bestPolicyId: best.id,
      policies,
      slack
    };
  }

  /* ------------------- pure-JS FIPS 180-4 SHA-256 -------------------- */

  const SHA_K = new Uint32Array([
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
    0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
    0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
    0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
    0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
    0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
    0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
    0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2
  ]);

  function sha256Bytes(input) {
    const bytes = input instanceof Uint8Array ? input : new TextEncoder().encode(String(input));
    const bitLenHi = Math.floor(bytes.length / 0x20000000);
    const bitLenLo = (bytes.length << 3) >>> 0;
    const padded = Math.ceil((bytes.length + 9) / 64) * 64;
    const msg = new Uint8Array(padded);
    msg.set(bytes);
    msg[bytes.length] = 0x80;
    const dv = new DataView(msg.buffer);
    dv.setUint32(padded - 8, bitLenHi >>> 0, false);
    dv.setUint32(padded - 4, bitLenLo, false);

    const h = new Uint32Array([0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19]);
    const w = new Uint32Array(64);
    const rotr = (x, n) => (x >>> n) | (x << (32 - n));

    for (let block = 0; block < padded; block += 64) {
      for (let i = 0; i < 16; i++) w[i] = dv.getUint32(block + i * 4, false);
      for (let i = 16; i < 64; i++) {
        const s0 = rotr(w[i - 15], 7) ^ rotr(w[i - 15], 18) ^ (w[i - 15] >>> 3);
        const s1 = rotr(w[i - 2], 17) ^ rotr(w[i - 2], 19) ^ (w[i - 2] >>> 10);
        w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
      }
      let a = h[0], b = h[1], c = h[2], dd = h[3], e = h[4], f = h[5], g = h[6], hh = h[7];
      for (let i = 0; i < 64; i++) {
        const S1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
        const ch = (e & f) ^ (~e & g);
        const t1 = (hh + S1 + ch + SHA_K[i] + w[i]) >>> 0;
        const S0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
        const maj = (a & b) ^ (a & c) ^ (b & c);
        const t2 = (S0 + maj) >>> 0;
        hh = g; g = f; f = e; e = (dd + t1) >>> 0;
        dd = c; c = b; b = a; a = (t1 + t2) >>> 0;
      }
      h[0] = (h[0] + a) >>> 0; h[1] = (h[1] + b) >>> 0; h[2] = (h[2] + c) >>> 0; h[3] = (h[3] + dd) >>> 0;
      h[4] = (h[4] + e) >>> 0; h[5] = (h[5] + f) >>> 0; h[6] = (h[6] + g) >>> 0; h[7] = (h[7] + hh) >>> 0;
    }
    const out = new Uint8Array(32);
    const odv = new DataView(out.buffer);
    for (let i = 0; i < 8; i++) odv.setUint32(i * 4, h[i], false);
    return out;
  }

  function sha256Hex(input) {
    const bytes = sha256Bytes(input);
    let hex = "";
    for (let i = 0; i < bytes.length; i++) hex += bytes[i].toString(16).padStart(2, "0");
    return hex;
  }

  // Canonical serialization: object keys sorted, arrays in order, numbers
  // and strings through JSON.stringify. Two reports with identical content
  // always hash identically regardless of key insertion order.
  function canon(value) {
    if (value === null || typeof value !== "object") return JSON.stringify(value);
    if (Array.isArray(value)) return "[" + value.map(canon).join(",") + "]";
    const keys = Object.keys(value).sort();
    return "{" + keys.map((k) => JSON.stringify(k) + ":" + canon(value[k])).join(",") + "}";
  }

  function reportDigest(report) {
    const copy = Object.assign({}, report);
    delete copy.sha256;
    return sha256Hex(canon(copy));
  }

  /* ------------------------- audit export ---------------------------- */

  function taskRowsForReport(rawTasks) {
    return Engine.validateAndTopoSort(rawTasks).tasks.map((t) => ({
      id: t.id, title: t.title, durationMin: t.durationMin,
      weight: t.weight, category: t.category, deps: t.deps.slice()
    }));
  }

  /**
   * Build the deterministic audit report. No wall-clock fields: the same
   * plan and settings always produce the same digest, so the sha256 stamp
   * is reproducible on the page, in the JSON download and in the Markdown
   * footer. The digest is an unkeyed SHA-256 tamper-detection checksum; it
   * proves the file was not edited after export, and nothing more.
   */
  function buildAuditReport(rawTasks, options) {
    const opts = options || {};
    const comparison = opts.comparison || compareSlaPolicies(rawTasks, opts);
    const settings = {
      workers: comparison.workers,
      failRatePct: Math.round(comparison.failRate * 1000) / 10,
      seed: comparison.seed,
      trials: comparison.trials,
      slaTargetMin: comparison.slaTargetMin
    };
    const report = {
      format: "cadencedag-sla-audit",
      version: 1,
      generator: "CadenceDAG offline SLA lab",
      settings,
      tasks: taskRowsForReport(rawTasks),
      bounds: {
        cpMinMin: comparison.cpMinMin,
        workBoundMin: comparison.workBoundMin,
        totalWorkMin: comparison.totalWorkMin,
        taskCount: comparison.taskCount,
        criticalCount: comparison.criticalCount
      },
      policies: comparison.policies.map((p) => ({
        id: p.id, label: p.label,
        makespanMin: p.makespanMin, overCpMin: p.overCpMin,
        utilization: Math.round(p.utilization * 1e6) / 1e6,
        workerHoursMin: p.workerHoursMin,
        workerHourEfficiency: Math.round(p.workerHourEfficiency * 1e6) / 1e6,
        attemptCount: p.attemptCount, failCount: p.failCount,
        hedgeAttempts: p.hedgeAttempts, cancelledMin: p.cancelledMin,
        p50Min: p.p50Min, p95Min: p.p95Min, meanMin: p.meanMin, maxMin: p.maxMin,
        breachCount: p.breachCount, breachRisk: p.breachRisk
      })),
      slack: comparison.slack,
      notes: [
        "Deterministic finite-worker DAG list-schedule simulation, all times in minutes.",
        "Seeded Monte Carlo: each trial replays the same failure stream per seed; percentiles are nearest-rank.",
        "sha256 is an unkeyed FIPS 180-4 digest for tamper detection only. It is not a signature and proves no authorship.",
        "Transient-failure model: a failed attempt occupies its worker for the full attempt, then retries.",
        "Speculative hedge: each task may be duplicated once; the first attempt to finish wins, the loser is cancelled.",
        "Hedge makespans can be non-monotonic in worker count under failures: more idle capacity speculates on different tasks, which changes which retries prove necessary."
      ]
    };
    report.sha256 = reportDigest(report);
    return report;
  }

  function auditJson(report) {
    return JSON.stringify(report, null, 2) + "\n";
  }

  // CSV cell escaping that is both RFC 4180 correct and spreadsheet
  // injection safe: fields that would parse as a formula get a leading
  // apostrophe, and quotes/commas/newlines trigger full quoting with
  // doubled internal quotes.
  function csvCell(value) {
    let s = String(value === null || value === undefined ? "" : value);
    const formula = /^[\t\r\n]/.test(s) || /^[\p{White_Space}\p{Cc}\p{Cf}\p{M}]*[=+\-@]/u.test(s)
      || /^'+[\p{White_Space}\p{Cc}\p{Cf}\p{M}]*[=+\-@]/u.test(s);
    if (typeof value !== 'number' && formula) s = "'" + s;
    if (/[",\n\r]/.test(s)) s = '"' + s.replace(/"/g, '""') + '"';
    return s;
  }

  function auditCsv(report) {
    const lines = [];
    const head = ["section", "id", "label", "makespanMin", "cpMinMin", "workBoundMin",
      "utilizationPct", "workerHoursMin", "efficiencyPct", "p50Min", "p95Min", "meanMin",
      "maxMin", "breachRiskPct", "breachCount", "attempts", "fails", "hedges",
      "esMin", "lsMin", "efMin", "lfMin", "slackMin", "critical"];
    lines.push(head.map(csvCell).join(","));
    const s = report.settings;
    lines.push(["meta", "settings",
      `workers=${s.workers}; failRatePct=${s.failRatePct}; seed=${s.seed}; trials=${s.trials}; slaTargetMin=${s.slaTargetMin}`,
      "", "", "", "", "", "", "", "", "", "", "", "", "", "", "", "", "", "", "", "", ""].map(csvCell).join(","));
    for (const p of report.policies) {
      lines.push(["policy", p.id, p.label, p.makespanMin, report.bounds.cpMinMin, report.bounds.workBoundMin,
        Math.round(p.utilization * 1000) / 10, p.workerHoursMin, Math.round(p.workerHourEfficiency * 1000) / 10,
        p.p50Min, p.p95Min, p.meanMin, p.maxMin, Math.round(p.breachRisk * 1000) / 10, p.breachCount,
        p.attemptCount, p.failCount, p.hedgeAttempts, "", "", "", "", "", ""].map(csvCell).join(","));
    }
    for (const row of report.slack) {
      lines.push(["task", row.id, row.title, "", "", "", "", "", "", "", "", "", "", "", "", "", "", "",
        row.esMin, row.lsMin, row.efMin, row.lfMin, row.slackMin, row.critical ? "critical" : "float"].map(csvCell).join(","));
    }
    lines.push(["meta", "sha256", report.sha256, "", "", "", "", "", "", "", "", "", "", "", "", "", "", "", "", "", "", "", "", ""].map(csvCell).join(","));
    return lines.join("\r\n") + "\r\n";
  }

  function auditMarkdown(report) {
    const L = [];
    L.push("# CadenceDAG schedule audit");
    L.push("");
    L.push(`Workers: ${report.settings.workers} | Failure rate: ${report.settings.failRatePct}% | Seed: ${report.settings.seed} | Trials: ${report.settings.trials} | SLA target: ${report.settings.slaTargetMin}m`);
    L.push(`Lower bounds: critical path ${report.bounds.cpMinMin}m, work/${report.settings.workers} = ${report.bounds.workBoundMin}m, total work ${report.bounds.totalWorkMin}m`);
    L.push("");
    L.push("| Policy | Makespan | Over CP | Util % | Worker-h | Eff % | p50 | p95 | Breach % |");
    L.push("| --- | --- | --- | --- | --- | --- | --- | --- | --- |");
    for (const p of report.policies) {
      L.push(`| ${p.label} | ${p.makespanMin}m | +${p.overCpMin}m | ${(p.utilization * 100).toFixed(1)} | ${p.workerHoursMin}m | ${(p.workerHourEfficiency * 100).toFixed(1)} | ${p.p50Min}m | ${p.p95Min}m | ${(p.breachRisk * 100).toFixed(1)} |`);
    }
    L.push("");
    L.push("| Task | [ES, EF] | [LS, LF] | Slack | Path |");
    L.push("| --- | --- | --- | --- | --- |");
    for (const r of report.slack) {
      L.push(`| ${r.id} ${r.title} | [${r.esMin}, ${r.efMin}] | [${r.lsMin}, ${r.lfMin}] | ${r.slackMin}m | ${r.critical ? "critical" : "float"} |`);
    }
    L.push("");
    L.push(`sha256: \`${report.sha256}\``);
    L.push("");
    L.push("The digest is an unkeyed SHA-256 checksum for tamper detection only, not a signature.");
    return L.join("\n") + "\n";
  }

  /**
   * Verify a pasted JSON audit report: recompute the canonical digest and
   * compare it to the stored sha256 field. Any edit to the file (a changed
   * number, a renamed id, a reordered key) flips the digest.
   */
  function verifyAuditText(text) {
    let report;
    try {
      report = JSON.parse(String(text || ""));
    } catch (_err) {
      return { ok: false, error: "The paste is not valid JSON." };
    }
    if (!report || typeof report !== "object" || Array.isArray(report)) {
      return { ok: false, error: "The paste is not an audit report object." };
    }
    if (report.format !== "cadencedag-sla-audit") {
      return { ok: false, error: "This JSON is not a CadenceDAG schedule audit." };
    }
    const stored = String(report.sha256 || "");
    if (!/^[0-9a-f]{64}$/.test(stored)) {
      return { ok: false, error: "The report is missing a valid sha256 field." };
    }
    const recomputed = reportDigest(report);
    if (recomputed !== stored) {
      return { ok: false, error: "Digest mismatch: the report was edited after export.", recomputed, stored };
    }
    return { ok: true, digest: stored, recomputed };
  }

  /**
   * Replay: rebuild the whole comparison from the tasks and settings
   * embedded in the report and check every reported figure against a fresh
   * computation. This is the strong form of verification: not just "the
   * file is unedited" but "the numbers in it are the real ones".
   */
  function replayAuditReport(report) {
    if (!report || !Array.isArray(report.tasks) || !report.settings) {
      return { ok: false, error: "The report is missing tasks or settings." };
    }
    let comparison;
    try {
      comparison = compareSlaPolicies(report.tasks, {
        workers: report.settings.workers,
        failRate: report.settings.failRatePct / 100,
        seed: report.settings.seed,
        trials: report.settings.trials,
        slaTargetMin: report.settings.slaTargetMin
      });
    } catch (err) {
      return { ok: false, error: `Replay failed: ${err.message}` };
    }
    const mismatches = [];
    const near = (a, b) => Math.abs(a - b) < 1e-6;
    const fields = ["makespanMin", "workerHoursMin", "attemptCount", "failCount",
      "hedgeAttempts", "p50Min", "p95Min", "breachCount"];
    report.policies.forEach((p, i) => {
      const fresh = comparison.policies[i];
      if (!fresh || fresh.id !== p.id) { mismatches.push(`policy ${i} missing`); return; }
      for (const f of fields) {
        if (!near(Number(p[f]), Number(fresh[f]))) mismatches.push(`${p.id}.${f}: ${p[f]} vs ${fresh[f]}`);
      }
      if (!near(Number(p.utilization), Number(fresh.utilization))) mismatches.push(`${p.id}.utilization`);
      if (!near(Number(p.workerHourEfficiency), Number(fresh.workerHourEfficiency))) mismatches.push(`${p.id}.efficiency`);
      if (!near(Number(p.breachRisk), Number(fresh.breachRisk))) mismatches.push(`${p.id}.breachRisk`);
    });
    if (!near(report.bounds.cpMinMin, comparison.cpMinMin)) mismatches.push("cpMinMin");
    if (!near(report.bounds.workBoundMin, comparison.workBoundMin)) mismatches.push("workBoundMin");
    if (!near(report.bounds.totalWorkMin, comparison.totalWorkMin)) mismatches.push("totalWorkMin");
    return { ok: mismatches.length === 0, mismatches, replayed: comparison.policies.length };
  }

  /* -------------------- #dag= workbench bookmark --------------------- */

  const B64URL = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
  const DAG_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,23}$/;
  const DAG_CATEGORY = /^[A-Za-z0-9][A-Za-z0-9 &/_-]{0,23}$/;
  const DAG_RESERVED = new Set(["constructor", "prototype", "hasownproperty", "isprototypeof", "tostring", "valueof", "tolocalestring"]);
  const DAG_TITLE_BLOCKED = /[\u0000-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069<>]/g;
  const DAG_LIMITS = Object.freeze({ hashChars: 16000, tasks: 60, titleChars: 120, durationMin: 1440, weight: 100 });

  function bytesToBase64Url(bytes) {
    let out = "";
    for (let i = 0; i < bytes.length; i += 3) {
      const a = bytes[i], b = bytes[i + 1], c = bytes[i + 2];
      out += B64URL[a >> 2] + B64URL[((a & 3) << 4) | ((b || 0) >> 4)];
      if (i + 1 < bytes.length) out += B64URL[((b & 15) << 2) | ((c || 0) >> 6)];
      if (i + 2 < bytes.length) out += B64URL[c & 63];
    }
    return out;
  }

  function base64UrlToBytes(text) {
    if (text.length % 4 === 1) throw new Error("bad length");
    const bytes = new Uint8Array(Math.floor((text.length * 3) / 4));
    let bits = 0, acc = 0, at = 0;
    for (const ch of text) {
      const v = B64URL.indexOf(ch);
      if (v === -1) throw new Error("bad character");
      acc = (acc << 6) | v;
      bits += 6;
      if (bits >= 8) {
        bits -= 8;
        bytes[at++] = (acc >> bits) & 255;
        acc &= (1 << bits) - 1;
      }
    }
    if (acc !== 0) throw new Error("bad padding");
    return bytes;
  }

  function isDagId(id) {
    return typeof id === "string" && DAG_ID.test(id) && !DAG_RESERVED.has(id.toLowerCase());
  }

  function cleanDagTitle(title, fallback) {
    const stripped = String(title == null ? "" : title).replace(DAG_TITLE_BLOCKED, "").trim();
    const clean = Array.from(stripped).slice(0, DAG_LIMITS.titleChars).join("").trim();
    return clean || fallback;
  }

  function inRange(value, min, max) {
    return typeof value === "number" && Number.isFinite(value) && value >= min && value <= max;
  }

  /**
   * Bookmark the whole SLA workbench into "#dag=1.<base64url>": the task
   * rows plus the comparator settings (workers, failure %, SLA target,
   * seed, trials, gantt policy). Decoding validates every field against
   * the same rules as the task form before anything reaches the plan.
   */
  function encodeSlaHash(payload) {
    const source = payload || {};
    const tasks = Engine.validateAndTopoSort(source.tasks).tasks;
    if (tasks.length > DAG_LIMITS.tasks) throw new Error(`Bookmarks hold up to ${DAG_LIMITS.tasks} tasks`);
    const indexOf = new Map(tasks.map((t, i) => [t.id, i]));
    const rows = tasks.map((t) => {
      if (!isDagId(t.id)) throw new Error(`Task id ${t.id} cannot be bookmarked. Use letters, digits, dashes or underscores.`);
      if (!inRange(t.durationMin, 0.01, DAG_LIMITS.durationMin)) throw new Error(`Task ${t.id} is too long to bookmark`);
      if (!inRange(t.weight, 0.01, DAG_LIMITS.weight)) throw new Error(`Task ${t.id} has a weight too large to bookmark`);
      const category = DAG_CATEGORY.test(t.category) ? t.category : "General";
      return [t.id, cleanDagTitle(t.title, t.id), t.durationMin, t.weight, category, t.deps.map((dep) => indexOf.get(dep))];
    });
    const s = source.settings || {};
    const ganttIdx = ["best", ...SLA_POLICY_IDS].indexOf(s.ganttPolicy);
    const settings = [
      pickInt(s.workers, SLA_LIMITS.workersMin, SLA_LIMITS.workersMax, 4),
      pickInt(s.failPct, 0, SLA_LIMITS.failPctMax, 5),
      pickInt(s.slaTargetMin, 0, SLA_LIMITS.slaTargetMax, 0),
      pickInt(s.seed, 0, SLA_LIMITS.seedMax, 2026),
      pickInt(s.trials, SLA_LIMITS.trialsMin, SLA_LIMITS.trialsMax, 200),
      ganttIdx === -1 ? 0 : ganttIdx
    ];
    const json = JSON.stringify([1, rows, settings]);
    const text = `#dag=1.${bytesToBase64Url(new TextEncoder().encode(json))}`;
    if (text.length > DAG_LIMITS.hashChars) throw new Error("This workbench is too large for a bookmark link");
    return text;
  }

  function pickInt(value, min, max, fallback) {
    const n = Number(value);
    return Number.isInteger(n) && n >= min && n <= max ? n : fallback;
  }

  function decodeSlaHash(hash) {
    const reject = (error) => ({ ok: false, error });
    const text = String(hash || "");
    if (!text.startsWith("#dag=")) return reject("Not a CadenceDAG workbench link.");
    if (text.length > DAG_LIMITS.hashChars + 5) return reject("This link is too long to be a workbench bookmark.");
    const body = text.slice(5);
    const dot = body.indexOf(".");
    if (dot === -1 || body.slice(0, dot) !== "1") return reject("This bookmark version is not supported.");
    let bytes;
    try {
      bytes = base64UrlToBytes(body.slice(dot + 1));
    } catch (_err) {
      return reject("This bookmark payload is corrupt.");
    }
    let payload;
    try {
      payload = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
    } catch (_err) {
      return reject("This bookmark payload is corrupt.");
    }
    if (!Array.isArray(payload) || payload.length !== 3 || payload[0] !== 1
      || !Array.isArray(payload[1]) || !Array.isArray(payload[2])) {
      return reject("This bookmark payload has the wrong shape.");
    }
    const rows = payload[1];
    const settingsRaw = payload[2];
    if (rows.length === 0 || rows.length > DAG_LIMITS.tasks) return reject("This bookmark has an invalid task list.");
    const tasks = [];
    for (const r of rows) {
      if (!Array.isArray(r) || r.length !== 6) return reject("This bookmark has a malformed task row.");
      const [id, title, durationMin, weight, category, depIdx] = r;
      if (!isDagId(id)) return reject("This bookmark has an invalid task id.");
      if (!inRange(durationMin, 0.01, DAG_LIMITS.durationMin) || !inRange(weight, 0.01, DAG_LIMITS.weight)) {
        return reject("This bookmark has an invalid task duration or priority.");
      }
      if (!Array.isArray(depIdx) || depIdx.some((i) => !Number.isInteger(i) || i < 0 || i >= rows.length)) {
        return reject("This bookmark has an invalid dependency list.");
      }
      tasks.push({
        id,
        title: cleanDagTitle(title, id),
        durationMin,
        weight,
        category: typeof category === "string" && DAG_CATEGORY.test(category) ? category : "General",
        deps: depIdx.map((i) => rows[i][0])
      });
    }
    if (settingsRaw.length !== 6) return reject("This bookmark has invalid settings.");
    const [workers, failPct, slaTargetMin, seed, trials, ganttIdx] = settingsRaw;
    if (!Number.isInteger(workers) || workers < SLA_LIMITS.workersMin || workers > SLA_LIMITS.workersMax) return reject("This bookmark has an invalid worker count.");
    if (!Number.isInteger(failPct) || failPct < 0 || failPct > SLA_LIMITS.failPctMax) return reject("This bookmark has an invalid failure rate.");
    if (!Number.isInteger(slaTargetMin) || slaTargetMin < 0 || slaTargetMin > SLA_LIMITS.slaTargetMax) return reject("This bookmark has an invalid SLA target.");
    if (!Number.isInteger(seed) || seed < 0 || seed > SLA_LIMITS.seedMax) return reject("This bookmark has an invalid seed.");
    if (!Number.isInteger(trials) || trials < SLA_LIMITS.trialsMin || trials > SLA_LIMITS.trialsMax) return reject("This bookmark has an invalid trial count.");
    if (!Number.isInteger(ganttIdx) || ganttIdx < 0 || ganttIdx > SLA_POLICY_IDS.length) return reject("This bookmark has an invalid policy selection.");
    try {
      Engine.validateAndTopoSort(tasks);
    } catch (err) {
      return reject(`This bookmark has an invalid graph: ${err.message}`);
    }
    return {
      ok: true,
      bookmark: {
        tasks,
        settings: {
          workers,
          failPct,
          slaTargetMin,
          seed,
          trials,
          ganttPolicy: ["best", ...SLA_POLICY_IDS][ganttIdx]
        }
      }
    };
  }

  /* ------------------------- in-page self tests ---------------------- */

  /**
   * The self-test suite that runs in the page: every check executes the
   * real shipped code paths and reports name, pass and a short detail.
   */
  function runSelfTests() {
    const results = [];
    const check = (name, fn) => {
      try {
        const detail = fn();
        results.push({ name, pass: true, detail: String(detail || "ok") });
      } catch (err) {
        results.push({ name, pass: false, detail: err && err.message ? err.message : String(err) });
      }
    };
    const need = (cond, msg) => { if (!cond) throw new Error(msg); };
    const dag = [
      { id: "A", title: "Source", durationMin: 10, weight: 5, category: "T", deps: [] },
      { id: "B", title: "Middle", durationMin: 20, weight: 5, category: "T", deps: ["A"] },
      { id: "C", title: "Parallel", durationMin: 15, weight: 5, category: "T", deps: ["A"] },
      { id: "D", title: "Sink", durationMin: 10, weight: 5, category: "T", deps: ["B", "C"] }
    ];
    const preset = Engine.PRESET_WORKFLOWS[0].tasks;

    check("Topological order accepts a valid DAG", () => {
      const sorted = Engine.validateAndTopoSort(dag).topoOrder;
      need(sorted.indexOf("A") < sorted.indexOf("B") && sorted.indexOf("C") < sorted.indexOf("D"), "order violated");
      return `${sorted.length} tasks sorted`;
    });
    check("Cycle rejection", () => {
      let threw = false;
      try { Engine.validateAndTopoSort([{ id: "X", durationMin: 5, weight: 1, deps: ["Y"] }, { id: "Y", durationMin: 5, weight: 1, deps: ["X"] }]); }
      catch (e) { threw = /cycle/i.test(e.message); }
      need(threw, "cycle not rejected");
      return "cycle detected and named";
    });
    check("Missing prerequisite and self-loop rejection", () => {
      let a = false, b = false;
      try { Engine.validateAndTopoSort([{ id: "X", durationMin: 5, weight: 1, deps: ["GHOST"] }]); } catch (_e) { a = true; }
      try { Engine.validateAndTopoSort([{ id: "X", durationMin: 5, weight: 1, deps: ["X"] }]); } catch (_e) { b = true; }
      need(a && b, "invalid deps accepted");
      return "both rejected";
    });
    check("Makespan lower bounds hold for every policy", () => {
      for (const p of SLA_POLICY_IDS) {
        const sim = simulateSchedule(preset, { policy: p, workers: 3, failRate: 0.1, seed: 7 });
        need(sim.makespanMin + 1e-6 >= sim.cpMinMin, `${p} under critical-path bound`);
        need(sim.makespanMin + 1e-6 >= sim.workBoundMin, `${p} under work bound`);
      }
      return "makespan >= max(CP, work/W) for 5 policies";
    });
    check("Total slack is non-negative and the critical path has zero slack", () => {
      const cmp = compareSlaPolicies(preset, { workers: 2, trials: 5, seed: 3 });
      const bad = cmp.slack.filter((r) => r.slackMin < -1e-6);
      const crit = cmp.slack.filter((r) => r.critical);
      need(bad.length === 0, "negative slack found");
      need(crit.length > 0 && crit.every((r) => r.slackMin === 0), "critical path slack not zero");
      return `${crit.length} zero-slack tasks, ${cmp.slack.length} checked`;
    });
    check("Worker scaling never worsens makespan for a fixed policy", () => {
      let prev = Infinity;
      for (let w = 1; w <= 8; w++) {
        const sim = simulateSchedule(preset, { policy: "hlfet", workers: w, failRate: 0, seed: 1 });
        need(sim.makespanMin <= prev + 1e-6, `W=${w} worse than W=${w - 1}`);
        prev = sim.makespanMin;
      }
      return "monotone over W=1..8";
    });
    check("Worker schedules respect precedence and capacity", () => {
      const sim = simulateSchedule(preset, { policy: "fifo", workers: 4, failRate: 0.05, seed: 11 });
      const okRuns = sim.runs.filter((r) => r.result === "ok");
      for (const r of okRuns) {
        for (const dep of sim.cpm.nodeMap.get(r.taskId).deps) {
          const depEnd = okRuns.find((x) => x.taskId === dep).actualEndMin;
          need(depEnd <= r.startMin + 1e-6, `${r.taskId} started before ${dep}`);
        }
      }
      for (const lane of sim.ledger) {
        const sorted = lane.tasks.slice().sort((a, b) => a.startMin - b.startMin);
        for (let i = 1; i < sorted.length; i++) {
          need(sorted[i].startMin >= sorted[i - 1].actualEndMin - 1e-6, `W${lane.worker} overlap`);
        }
      }
      return `${okRuns.length} completions, ${sim.ledger.length} lanes clean`;
    });
    check("Seeded Monte Carlo is reproducible and percentiles are ordered", () => {
      const a = monteCarloMakespans(preset, { policy: "spt", workers: 2, failRate: 0.2, seed: 42, trials: 25 });
      const b = monteCarloMakespans(preset, { policy: "spt", workers: 2, failRate: 0.2, seed: 42, trials: 25 });
      need(JSON.stringify(a.makespans) === JSON.stringify(b.makespans), "same seed diverged");
      need(a.p95Min >= a.p50Min && a.p50Min >= a.minMin, "percentiles out of order");
      need(a.breachRisk >= 0 && a.breachRisk <= 1, "breach risk out of range");
      return `p50 ${a.p50Min}m, p95 ${a.p95Min}m, n=${a.trials}`;
    });
    check("Zero failure rate means zero failures and CPM-exact floors", () => {
      const sim = simulateSchedule(preset, { policy: "fifo", workers: 9, failRate: 0, seed: 5 });
      need(sim.failCount === 0, "phantom failures");
      need(Math.abs(sim.makespanMin - sim.cpMinMin) < 1e-6, "9 workers should hit the CP floor");
      return `${sim.makespanMin}m == CP ${sim.cpMinMin}m`;
    });
    check("Exponential backoff gaps follow base*2^(n-1) with a cap", () => {
      const gaps = [1, 2, 3, 4, 5, 6].map((n) => backoffGapMin(n, 10, 40));
      need(JSON.stringify(gaps) === JSON.stringify([10, 20, 40, 40, 40, 40]), `gaps ${gaps}`);
      return `10,20,40 then capped`;
    });
    check("Speculative hedge stays inside capacity and precedence", () => {
      const sim = simulateSchedule(preset, { policy: "hedge", workers: 4, failRate: 0.15, seed: 9 });
      const byTask = new Map();
      for (const r of sim.runs) {
        byTask.set(r.taskId, (byTask.get(r.taskId) || 0) + (r.hedge ? 1 : 0));
      }
      need([...byTask.values()].every((v) => v <= 1), "more than one hedge per task");
      const okRuns = sim.runs.filter((r) => r.result === "ok");
      for (const r of okRuns) {
        for (const dep of sim.cpm.nodeMap.get(r.taskId).deps) {
          need(okRuns.find((x) => x.taskId === dep).actualEndMin <= r.startMin + 1e-6, "hedge broke precedence");
        }
      }
      return `${sim.hedgeAttempts} hedge attempts, ${sim.cancelledMin}m cancelled`;
    });
    check("CSV escaping neutralizes formula injection", () => {
      need(csvCell("=1+1").startsWith("'"), "= cell not prefixed");
      need(csvCell("@cmd").startsWith("'"), "@ cell not prefixed");
      need(csvCell('-2+3').startsWith("'"), "- cell not prefixed");
      need(csvCell('a,b') === '"a,b"', "comma not quoted");
      need(csvCell('he said "x"') === '"he said ""x"""', "quote not doubled");
      return "5 cell rules verified";
    });
    check("SHA-256 matches FIPS 180-4 known answers", () => {
      need(sha256Hex("") === "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855", "empty string");
      need(sha256Hex("abc") === "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad", "abc");
      need(sha256Hex("The quick brown fox jumps over the lazy dog") === "d7a8fbb307d7809469ca9abcb0082e4f8d5651e46d3cdb762d02d0bf37c9e592", "fox");
      return "3 known answers match";
    });
    check("Audit digest is stable and tamper-evident", () => {
      const report = buildAuditReport(dag, { workers: 2, failRate: 0.1, seed: 1, trials: 5 });
      const again = buildAuditReport(dag, { workers: 2, failRate: 0.1, seed: 1, trials: 5 });
      need(report.sha256 === again.sha256, "digest drifted");
      const v = verifyAuditText(JSON.stringify(report));
      need(v.ok, "clean report rejected");
      const edited = JSON.parse(JSON.stringify(report));
      edited.policies[0].makespanMin += 1;
      const bad = verifyAuditText(JSON.stringify(edited));
      need(!bad.ok, "tampered report accepted");
      return `digest ${report.sha256.slice(0, 12)}... verified, tamper caught`;
    });
    check("Audit replay recomputes the recorded figures", () => {
      const report = buildAuditReport(dag, { workers: 2, failRate: 0.05, seed: 4, trials: 8 });
      const replay = replayAuditReport(report);
      need(replay.ok, `mismatches: ${replay.mismatches.join("; ")}`);
      return `${replay.replayed} policy rows replayed exactly`;
    });
    check("#dag= bookmark round-trips tasks and settings", () => {
      const hash = encodeSlaHash({ tasks: dag, settings: { workers: 5, failPct: 12, slaTargetMin: 88, seed: 777, trials: 64, ganttPolicy: "hlfet" } });
      const back = decodeSlaHash(hash);
      need(back.ok, back.error || "decode failed");
      const s = back.bookmark.settings;
      need(s.workers === 5 && s.failPct === 12 && s.slaTargetMin === 88 && s.seed === 777 && s.trials === 64 && s.ganttPolicy === "hlfet", "settings lost");
      need(back.bookmark.tasks.length === dag.length && back.bookmark.tasks[3].deps.join(",") === "B,C", "tasks lost");
      return `${hash.length} chars round-tripped`;
    });

    const passed = results.filter((r) => r.pass).length;
    return { results, passed, total: results.length, ok: passed === results.length };
  }

  return {
    SLA_POLICIES,
    SLA_POLICY_IDS,
    SLA_LIMITS,
    mulberry32,
    backoffGapMin,
    simulateSchedule,
    monteCarloMakespans,
    compareSlaPolicies,
    sha256Bytes,
    sha256Hex,
    canon,
    reportDigest,
    buildAuditReport,
    auditJson,
    auditCsv,
    auditMarkdown,
    csvCell,
    verifyAuditText,
    replayAuditReport,
    encodeSlaHash,
    decodeSlaHash,
    runSelfTests
  };
});
