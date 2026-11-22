(function (root, factory) {
  if (typeof module === "object" && module.exports) {
    module.exports = factory();
  } else {
    root.CadenceSlaSvg = factory();
  }
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  "use strict";

  const SVG_NS = "http://www.w3.org/2000/svg";
  const ELLIPSIS = "…";

  // Palette shared with styles.css and ui-dag.js. Tests pin the critical,
  // float, retry, hedge, ghost, grid, axis and ink colors, so change them
  // together across files.
  const C = {
    critical: "#fb7185",
    criticalText: "#fda4af",
    float: "#2dd4bf",
    work: "#38bdf8",
    retry: "#ff9a3d",
    hedge: "#a78bfa",
    failed: "#7f1d2b",
    edge: "#475569",
    grid: "#24282e",
    axis: "#a3abb6",
    text: "#eceef1",
    textSoft: "#c9ced6",
    textMuted: "#a3abb6",
    ink: "#0e0f11",
    ghost: "rgba(148, 163, 184, 0.18)",
    idle: "rgba(148, 163, 184, 0.14)",
    lane: "rgba(148, 163, 184, 0.035)"
  };

  function el(tag, attrs, text) {
    if (typeof document === "undefined") return null;
    const node = document.createElementNS(SVG_NS, tag);
    if (attrs) {
      for (const [k, v] of Object.entries(attrs)) {
        node.setAttribute(k, String(v));
      }
    }
    if (text !== undefined) node.textContent = text;
    return node;
  }

  function clear(svg) {
    while (svg.firstChild) svg.removeChild(svg.firstChild);
  }

  function clip(str, max) {
    const s = String(str);
    return s.length > max ? s.slice(0, Math.max(1, max - 1)).trimEnd() + ELLIPSIS : s;
  }

  const NICE_STEPS = [5, 10, 15, 20, 30, 45, 60, 90, 120, 180, 240, 360, 480, 720, 960, 1440];

  function fitAxis(maxVal, maxIntervals) {
    const v = Math.max(1, maxVal);
    const step = NICE_STEPS.find((s) => Math.ceil(v / s) <= maxIntervals) || Math.ceil(v / maxIntervals / 1440) * 1440;
    const intervals = Math.max(1, Math.ceil(v / step));
    return { step, max: step * intervals, intervals };
  }

  function formatTick(min, step) {
    if (min === 0) return "0";
    if (step % 60 === 0) return `${min / 60}h`;
    return `${min}m`;
  }

  /**
   * Worker-lane Gantt for one simulated schedule. Each worker gets a lane;
   * every attempt is drawn. Zero-slack (critical-path) attempts use the
   * rose critical fill, buffered attempts the teal float fill, retries are
   * tagged with their attempt number, hedge duplicates carry a dashed
   * violet outline, and failed attempts draw in the dark failed red with
   * the successful retry beside them. Cancelled speculation renders as an
   * outline only, so the chart admits the wasted capacity instead of
   * hiding it.
   */
  function renderSlaGantt(svg, sim, options) {
    if (!svg || typeof document === "undefined" || !sim) return;
    clear(svg);
    const opts = options || {};

    const lanes = sim.ledger || [];
    const makespan = Math.max(1, sim.makespanMin);
    const axis = fitAxis(Math.max(10, makespan, sim.cpMinMin || 0), 6);
    const W = 800;
    const rowH = 46;
    const padL = 58;
    const padR = 30;
    const padT = 34;
    const padB = 30;
    const H = Math.max(140, padT + padB + lanes.length * rowH);
    const plotW = W - padL - padR;
    svg.setAttribute("viewBox", `0 0 ${W} ${H}`);
    const xOf = (m) => padL + (m / axis.max) * plotW;

    const defs = el("defs");
    const hatch = el("pattern", { id: "sla-hatch-fail", width: 6, height: 6, patternUnits: "userSpaceOnUse", patternTransform: "rotate(45)" });
    hatch.appendChild(el("rect", { width: 6, height: 6, fill: C.failed }));
    hatch.appendChild(el("line", { x1: 0, y1: 0, x2: 0, y2: 6, stroke: C.critical, "stroke-width": 1.6 }));
    defs.appendChild(hatch);
    svg.appendChild(defs);

    // Lane backgrounds and worker labels.
    lanes.forEach((_lane, row) => {
      svg.appendChild(el("rect", { x: padL - 4, y: padT + row * rowH + 5, width: plotW + 8, height: rowH - 10, rx: 7, fill: C.lane }));
      svg.appendChild(el("text", { x: padL - 12, y: padT + row * rowH + rowH / 2 + 4, "text-anchor": "end", fill: C.textSoft, "font-size": 10.5, "font-weight": 700, class: "svg-mono" }, `W${_lane.worker}`));
    });

    for (let i = 0; i <= axis.intervals; i++) {
      const tVal = axis.step * i;
      const xPx = xOf(tVal);
      svg.appendChild(el("line", { x1: xPx, y1: padT - 4, x2: xPx, y2: H - padB, stroke: C.grid, "stroke-width": 1 }));
      svg.appendChild(el("text", { x: xPx, y: H - padB + 17, "text-anchor": "middle", fill: C.axis, "font-size": 10.5, class: "svg-mono" }, formatTick(tVal, axis.step)));
    }

    // Critical-path lower-bound and makespan markers.
    if (Number.isFinite(sim.cpMinMin) && sim.cpMinMin > 0 && sim.cpMinMin < makespan) {
      const cx = xOf(sim.cpMinMin);
      svg.appendChild(el("path", { d: `M${cx},${padT - 6} L${cx},${H - padB}`, stroke: C.float, "stroke-width": 1.2, "stroke-dasharray": "2 4", fill: "none", opacity: 0.85 }));
      svg.appendChild(el("text", { x: cx, y: padT - 11, "text-anchor": "middle", fill: C.float, "font-size": 10, "font-weight": 600, class: "svg-mono" }, `CP ${sim.cpMinMin}m`));
    }
    const fx = xOf(makespan);
    svg.appendChild(el("path", { d: `M${fx},${padT - 6} L${fx},${H - padB}`, stroke: C.critical, "stroke-width": 1.2, "stroke-dasharray": "3 4", fill: "none", opacity: 0.8 }));
    svg.appendChild(el("text", { x: fx, y: padT - 11, "text-anchor": fx > W - 70 ? "end" : "middle", fill: C.criticalText, "font-size": 10.5, "font-weight": 600, class: "svg-mono" }, `finish ${sim.makespanMin}m`));

    const runTooltip = (r) =>
      `${r.taskId}: ${r.title} | W${r.worker} | [${r.startMin}m, ${r.actualEndMin}m] occupied` +
      ` | attempt ${r.attempt}${r.hedge ? " (hedge)" : ""} ${r.result}` +
      ` | slack ${r.slackMin}m${r.critical ? " zero-slack critical" : ""}`;

    lanes.forEach((lane, row) => {
      const y = padT + row * rowH + 12;
      const barH = 22;
      const ordered = lane.tasks.slice().sort((a, b) => a.startMin - b.startMin || a.actualEndMin - b.actualEndMin);
      // Idle gaps: capacity the worker paid for but never occupied.
      let cursor = 0;
      for (const r of ordered) {
        if (r.startMin - cursor > 0.5) {
          const idle = el("rect", { x: xOf(cursor), y: y + barH / 2 - 7, width: Math.max(1, xOf(r.startMin) - xOf(cursor)), height: 14, rx: 3, fill: C.idle });
          idle.appendChild(el("title", null, `W${lane.worker} idle ${cursor}m to ${r.startMin}m`));
          svg.appendChild(idle);
        }
        cursor = Math.max(cursor, r.actualEndMin);
      }
      if (makespan - cursor > 0.5) {
        const idle = el("rect", { x: xOf(cursor), y: y + barH / 2 - 7, width: Math.max(1, xOf(makespan) - xOf(cursor)), height: 14, rx: 3, fill: C.idle });
        idle.appendChild(el("title", null, `W${lane.worker} idle ${cursor}m to ${makespan}m`));
        svg.appendChild(idle);
      }

      for (const r of ordered) {
        const x1 = xOf(r.startMin);
        const x2 = xOf(r.actualEndMin);
        const bw = Math.max(3, x2 - x1);
        const fill = r.result === "fail"
          ? "url(#sla-hatch-fail)"
          : r.result === "cancelled"
            ? "none"
            : r.hedge ? C.hedge : r.critical ? C.critical : C.float;
        const stroke = r.result === "cancelled" ? C.hedge : "none";
        const bar = el("rect", {
          class: `sla-run sla-${r.result}${r.hedge ? " sla-hedge" : ""}${r.critical ? " sla-zero-slack" : ""}`,
          x: x1, y, width: bw, height: barH, rx: 4,
          fill, stroke, "stroke-width": r.result === "cancelled" ? 1.4 : 0,
          "stroke-dasharray": r.result === "cancelled" ? "4 3" : "none",
          "data-task": r.taskId, "data-worker": lane.worker, "data-result": r.result
        });
        bar.appendChild(el("title", null, runTooltip(r)));
        svg.appendChild(bar);
        if (bw >= 26) {
          const tag = r.result === "fail" ? `${r.taskId} x` : r.result === "cancelled" ? `${r.taskId} c` : r.hedge ? `${r.taskId} h` : r.attempt > 1 ? `${r.taskId} r${r.attempt}` : r.taskId;
          svg.appendChild(el("text", {
            x: x1 + 5, y: y + barH / 2 + 3.5,
            fill: r.result === "cancelled" ? C.hedge : r.result === "fail" ? C.criticalText : C.ink,
            "font-size": 9.5, "font-weight": 700, class: "svg-mono", "pointer-events": "none"
          }, clip(tag, 9)));
        }
      }
      // Lane utilization tag at the right edge.
      svg.appendChild(el("text", {
        x: W - 4, y: padT + row * rowH + rowH / 2 + 4, "text-anchor": "end",
        fill: C.textMuted, "font-size": 9.5, class: "svg-mono"
      }, `${lane.busyMin}m busy`));
    });
  }

  return { renderSlaGantt, C };
});
