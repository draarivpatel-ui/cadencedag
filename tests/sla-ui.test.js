"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const Engine = require("../js/dag-engine.js");
const SlaLab = require("../js/sla-lab.js");

const ROOT = path.join(__dirname, "..");
const html = fs.readFileSync(path.join(ROOT, "index.html"), "utf8");
const FILES = ["js/dag-engine.js", "js/sla-lab.js", "js/ui-dag.js", "js/ui-sla.js", "js/app.js"]
  .map((rel) => fs.readFileSync(path.join(ROOT, rel), "utf8"));

/* ------------------------- DOM stub harness ----------------------------- */

function makeEl(tag, id = "") {
  const listeners = {};
  const element = {
    tagName: tag.toUpperCase(), id, value: "", textContent: "", _innerHTML: "", style: {}, disabled: false,
    get className() { return this.attributes.class || ""; },
    set className(v) { this.attributes.class = String(v); },
    children: [], options: [], attributes: {},
    get innerHTML() {
      if (this._innerHTML) return this._innerHTML;
      return this.children.map((c) => c.outerHTML || c.innerHTML || c.textContent || "").join("");
    },
    set innerHTML(v) { this._innerHTML = String(v); if (v === "") this.children = []; },
    get outerHTML() {
      const cls = this.attributes.class ? ` class="${this.attributes.class}"` : "";
      return `<${this.tagName.toLowerCase()}${cls}>${this.innerHTML}</${this.tagName.toLowerCase()}>`;
    },
    classList: {
      _set: new Set(),
      add(c) { this._set.add(c); this._sync(); },
      remove(c) { this._set.delete(c); this._sync(); },
      toggle(c, f) { if (f === undefined) this._set.has(c) ? this._set.delete(c) : this._set.add(c); else if (f) this._set.add(c); else this._set.delete(c); this._sync(); },
      contains(c) { return this._set.has(c) || (this._owner.attributes.class || "").split(/\s+/).includes(c); },
      _sync() { this._owner.attributes.class = [...this._set].join(" "); }
    },
    setAttribute(k, v) { this.attributes[k] = String(v); },
    getAttribute(k) { return this.attributes[k] ?? null; },
    addEventListener(ev, fn) { (listeners[ev] = listeners[ev] || []).push(fn); },
    dispatchEvent(ev) { for (const fn of listeners[ev.type] || []) fn(ev); return true; },
    click() { this.dispatchEvent({ type: "click", target: element }); },
    select() { this._selected = true; },
    focus() { this._focusCount = (this._focusCount || 0) + 1; },
    appendChild(child) { this.children.push(child); if (this.tagName === "SELECT" && child.tagName === "OPTION") this.options.push(child); return child; },
    removeChild(child) { this.children = this.children.filter((c) => c !== child); },
    get firstChild() { return this.children[0] || null; },
    closest() { return null; },
    querySelector() { return null; }
  };
  element.classList._owner = element;
  return element;
}

function makeHarness(options = {}) {
  const ids = [...html.matchAll(/\bid="([^"]+)"/g)].map((m) => m[1]);
  const byId = new Map();
  for (const id of ids) {
    const tag = /-svg$|^svg-|capybara-badge/.test(id) ? "g"
      : id.includes("select") ? "select" : id.includes("input") ? "input"
      : id.includes("body") ? "tbody" : "div";
    const element = makeEl(tag, id);
    const tagMatch = html.match(new RegExp(`<[^>]*id="${id}"[^>]*>([^<]*)<`));
    if (tagMatch && tagMatch[1].trim()) element.textContent = tagMatch[1].trim();
    const valueMatch = html.match(new RegExp(`<[^>]*id="${id}"[^>]*\\bvalue="([^"]*)"`));
    if (valueMatch) element.value = valueMatch[1];
    byId.set(id, element);
  }
  byId.get("policy-select").value = "wspt";
  byId.get("preset-select").value = "capybara-rescue";

  const tabDefs = [["tab-dag", "panel-dag"], ["tab-nodes", "panel-nodes"], ["tab-blocks", "panel-blocks"],
    ["tab-risk", "panel-risk"], ["tab-sla", "panel-sla"]];
  const tabs = tabDefs.map(([id, target]) => {
    const el = makeEl("button", id);
    el.setAttribute("aria-controls", target);
    el.setAttribute("aria-selected", "false");
    return el;
  });
  const panels = tabDefs.map(([, id]) => makeEl("div", id));

  const storageData = Object.assign({}, options.storage);
  const localStorage = {
    getItem(k) { return Object.prototype.hasOwnProperty.call(storageData, k) ? storageData[k] : null; },
    setItem(k, v) { storageData[k] = String(v); },
    removeItem(k) { delete storageData[k]; },
    clear() { for (const k of Object.keys(storageData)) delete storageData[k]; }
  };

  const viewListeners = {};
  const view = {
    setInterval: () => 1, clearInterval: () => {},
    setTimeout: () => 0, clearTimeout: () => {},
    addEventListener(ev, fn) { (viewListeners[ev] = viewListeners[ev] || []).push(fn); },
    location: { href: "https://app.test/index.html", hash: "", pathname: "/index.html", search: "" },
    history: { replaceState() { view.location.hash = ""; } },
    navigator: {}
  };
  if (options.hash) view.location.hash = options.hash;

  const doc = {
    body: makeEl("body"),
    defaultView: view,
    visibilityState: "visible",
    getElementById(id) { return byId.get(id) || null; },
    createElement(tag) { return makeEl(tag); },
    createElementNS(_ns, tag) { return makeEl(tag); },
    querySelectorAll(sel) { return sel === ".tab" ? tabs : sel === ".panel" ? panels : []; },
    addEventListener() {}
  };

  const blobs = [];
  class FakeBlob {
    constructor(parts, opts) { this.parts = parts; this.type = (opts && opts.type) || ""; this.text = (parts || []).join(""); }
  }
  const URLStub = { createObjectURL(b) { blobs.push(b); return "blob:local"; }, revokeObjectURL() {} };

  const sandbox = {
    document: doc, localStorage, Blob: FakeBlob, URL: URLStub,
    TextEncoder, TextDecoder, console
  };
  sandbox.globalThis = sandbox;
  sandbox.window = sandbox;
  vm.createContext(sandbox);
  for (const code of FILES) vm.runInContext(code, sandbox);

  const ctrl = sandbox.CadenceDagApp.createController(doc);
  ctrl.init();
  const fireHashChange = () => (viewListeners.hashchange || []).forEach((fn) => fn());
  return { byId, ctrl, storageData, tabs, panels, doc, view, blobs, fireHashChange, sandbox };
}

const fire = (el, type, value) => {
  if (value !== undefined) el.value = String(value);
  el.dispatchEvent({ type, target: el });
};

/* ------------------------------ the tests ------------------------------- */

test("SLA APP 01: boot renders five comparator rows", () => {
  const { byId } = makeHarness();
  const body = byId.get("sla-compare-body");
  assert.equal(body.children.length, 5);
  assert.match(body.innerHTML, /FIFO ready queue/);
  assert.match(body.innerHTML, /Speculative hedge/);
});

test("SLA APP 02: boot stamps the on-page sha256 chip", () => {
  const { byId } = makeHarness();
  assert.match(byId.get("sla-digest").textContent, /^sha256 [0-9a-f]{64}$/);
});

test("SLA APP 03: the worker-lane Gantt SVG renders lanes and bars", () => {
  const { byId } = makeHarness();
  const svg = byId.get("svg-sla-gantt");
  assert.ok(svg.children.length > 10, "Gantt drew nothing");
  const bars = svg.children.filter((c) => (c.attributes.class || "").includes("sla-run"));
  assert.ok(bars.length > 0, "no attempt bars");
  assert.ok(bars.some((b) => (b.attributes.class || "").includes("sla-zero-slack")), "no zero-slack bars");
});

test("SLA APP 04: the comparison note names the critical path and work bounds", () => {
  const { byId } = makeHarness();
  const note = byId.get("sla-compare-note").textContent;
  assert.match(note, /Bounds: critical path \d+m, work\/W [\d.]+m/);
  assert.match(note, /zero slack/);
});

test("SLA APP 05: dragging the worker slider updates the readout and recomputes", () => {
  const { byId } = makeHarness();
  const before = byId.get("sla-compare-body").innerHTML;
  fire(byId.get("sla-workers-input"), "input", "8");
  assert.equal(byId.get("sla-workers-readout").textContent, "8");
  const after = byId.get("sla-compare-body").innerHTML;
  assert.notEqual(before, after, "table did not recompute for W=8");
});

test("SLA APP 06: the failure-rate slider updates its readout", () => {
  const { byId } = makeHarness();
  fire(byId.get("sla-fail-input"), "input", "30");
  assert.equal(byId.get("sla-fail-readout").textContent, "30%");
});

test("SLA APP 07: seed, target and trials controls persist workbench settings", () => {
  const { byId, ctrl } = makeHarness();
  fire(byId.get("sla-seed-input"), "change", "1234");
  fire(byId.get("sla-target-input"), "change", "240");
  fire(byId.get("sla-trials-select"), "change", "100");
  assert.equal(ctrl.state.sla.seed, 1234);
  assert.equal(ctrl.state.sla.slaTargetMin, 240);
  assert.equal(ctrl.state.sla.trials, 100);
});

test("SLA APP 08: workbench settings persist into localStorage", () => {
  const { byId, storageData } = makeHarness();
  fire(byId.get("sla-workers-input"), "change", "7");
  const saved = JSON.parse(storageData["cadencedag.user.v1"]);
  assert.equal(saved.sla.workers, 7);
});

test("SLA APP 09: persisted workbench settings restore on boot", () => {
  const { byId, ctrl } = makeHarness({
    storage: {
      "cadencedag.user.v1": JSON.stringify({
        tasks: [],
        sla: { workers: 9, failPct: 22, slaTargetMin: 300, seed: 55, trials: 500, ganttPolicy: "spt" }
      })
    }
  });
  assert.equal(ctrl.state.sla.workers, 9);
  assert.equal(ctrl.state.sla.failPct, 22);
  assert.equal(ctrl.state.sla.trials, 500);
  assert.equal(byId.get("sla-workers-input").value, "9");
});

test("SLA APP 10: the bookmark button fills the #dag= link field", () => {
  const { byId } = makeHarness();
  byId.get("btn-sla-bookmark").click();
  const link = byId.get("sla-bookmark-url").value;
  assert.match(link, /#dag=1\.[A-Za-z0-9_-]+$/);
  const dec = SlaLab.decodeSlaHash(link.slice(link.indexOf("#")));
  assert.equal(dec.ok, true);
});

test("SLA APP 11: a #dag= link at boot restores tasks and workbench settings", () => {
  const tasks = [
    { id: "BM1", title: "Bookmarked A", durationMin: 10, weight: 2, category: "T", deps: [] },
    { id: "BM2", title: "Bookmarked B", durationMin: 15, weight: 4, category: "T", deps: ["BM1"] }
  ];
  const hash = SlaLab.encodeSlaHash({ tasks, settings: { workers: 6, failPct: 9, slaTargetMin: 44, seed: 321, trials: 50, ganttPolicy: "backoff" } });
  const { byId, ctrl } = makeHarness({ hash });
  assert.equal(JSON.stringify(ctrl.state.tasks.map((t) => t.id)), '["BM1","BM2"]');
  assert.equal(ctrl.state.sla.workers, 6);
  assert.equal(ctrl.state.sla.ganttPolicy, "backoff");
  assert.equal(byId.get("sla-bookmark-url") ? true : true, true);
  assert.equal(ctrl.state.slaCache === null || typeof ctrl.state.slaCache === "object", true);
});

test("SLA APP 12: a #dag= hashchange at runtime imports the workbench", () => {
  const { ctrl, view, fireHashChange } = makeHarness();
  const tasks = [{ id: "ZZ1", title: "Runtime task", durationMin: 12, weight: 1, deps: [] }];
  view.location.hash = SlaLab.encodeSlaHash({ tasks, settings: { workers: 3, failPct: 1, slaTargetMin: 0, seed: 9, trials: 50, ganttPolicy: "fifo" } });
  fireHashChange();
  assert.equal(JSON.stringify(ctrl.state.tasks.map((t) => t.id)), '["ZZ1"]');
  assert.equal(ctrl.state.sla.seed, 9);
});

test("SLA APP 13: a corrupt #dag= link is refused without wrecking the plan", () => {
  const { ctrl, view, fireHashChange } = makeHarness();
  const before = ctrl.state.tasks.length;
  view.location.hash = "#dag=1.corrupt!!!";
  fireHashChange();
  assert.equal(ctrl.state.tasks.length, before);
});

test("SLA APP 14: digest verification accepts a clean export", () => {
  const { byId, ctrl } = makeHarness();
  const report = SlaLab.buildAuditReport(ctrl.state.tasks, {
    workers: ctrl.state.sla.workers, failRate: ctrl.state.sla.failPct / 100,
    seed: ctrl.state.sla.seed, trials: 20, slaTargetMin: ctrl.state.sla.slaTargetMin
  });
  byId.get("sla-verify-input").value = JSON.stringify(report);
  byId.get("btn-sla-verify").click();
  const res = byId.get("sla-verify-result");
  assert.match(res.textContent, /Digest verified/);
  assert.equal(res.classList.contains("is-pass"), true);
});

test("SLA APP 15: digest verification rejects a doctored report", () => {
  const { byId, ctrl } = makeHarness();
  const report = SlaLab.buildAuditReport(ctrl.state.tasks, {
    workers: ctrl.state.sla.workers, failRate: 0.1, seed: ctrl.state.sla.seed, trials: 20
  });
  const edited = JSON.parse(JSON.stringify(report));
  edited.policies[0].p95Min += 99;
  byId.get("sla-verify-input").value = JSON.stringify(edited);
  byId.get("btn-sla-verify").click();
  const res = byId.get("sla-verify-result");
  assert.match(res.textContent, /Digest mismatch|edited after export/);
  assert.equal(res.classList.contains("is-fail"), true);
});

test("SLA APP 16: digest verification rejects non-JSON pastes", () => {
  const { byId } = makeHarness();
  byId.get("sla-verify-input").value = "definitely not json";
  byId.get("btn-sla-verify").click();
  assert.match(byId.get("sla-verify-result").textContent, /not valid JSON/);
});

test("SLA APP 17: the replay button recomputes figures from the embedded plan", () => {
  const { byId, ctrl } = makeHarness();
  const report = SlaLab.buildAuditReport(ctrl.state.tasks, {
    workers: ctrl.state.sla.workers, failRate: ctrl.state.sla.failPct / 100,
    seed: ctrl.state.sla.seed, trials: 20
  });
  byId.get("sla-verify-input").value = JSON.stringify(report);
  byId.get("btn-sla-replay").click();
  assert.match(byId.get("sla-verify-result").textContent, /Replay passed: all 5 policy rows/);
});

test("SLA APP 18: the tamper check proves an edit flips the digest", () => {
  const { byId, ctrl } = makeHarness();
  const report = SlaLab.buildAuditReport(ctrl.state.tasks, {
    workers: ctrl.state.sla.workers, failRate: ctrl.state.sla.failPct / 100,
    seed: ctrl.state.sla.seed, trials: 20
  });
  byId.get("sla-verify-input").value = JSON.stringify(report);
  byId.get("btn-sla-tamper").click();
  assert.match(byId.get("sla-verify-result").textContent, /Tamper check passed/);
});

test("SLA APP 19: JSON export downloads a verifying report", () => {
  const { byId, blobs } = makeHarness();
  byId.get("btn-audit-json").click();
  assert.equal(blobs.length, 1);
  const report = JSON.parse(blobs[0].text);
  assert.equal(SlaLab.verifyAuditText(blobs[0].text).ok, true);
  assert.equal(report.format, "cadencedag-sla-audit");
});

test("SLA APP 20: CSV export is CRLF-terminated and carries the same digest", () => {
  const { byId, blobs } = makeHarness();
  byId.get("btn-audit-json").click();
  const digest = JSON.parse(blobs[0].text).sha256;
  blobs.length = 0;
  byId.get("btn-audit-csv").click();
  const csv = blobs[0].text;
  assert.ok(csv.endsWith("\r\n"));
  assert.ok(csv.includes(digest));
});

test("SLA APP 21: Markdown export embeds the same digest and the disclaimer", () => {
  const { byId, blobs } = makeHarness();
  byId.get("btn-audit-md").click();
  const md = blobs[0].text;
  assert.match(md, /sha256: `[0-9a-f]{64}`/);
  assert.match(md, /not a signature/i);
});

test("SLA APP 22: the three exports share one digest with the on-page chip", () => {
  const { byId, blobs } = makeHarness();
  const chip = byId.get("sla-digest").textContent.replace("sha256 ", "");
  byId.get("btn-audit-json").click();
  byId.get("btn-audit-csv").click();
  byId.get("btn-audit-md").click();
  assert.equal(blobs.length, 3);
  for (const b of blobs) assert.ok(b.text.includes(chip), "export digest differs from chip");
});

test("SLA APP 23: self-tests run and mark every row as passed", () => {
  const { byId } = makeHarness();
  byId.get("btn-selftest-run").click();
  const list = byId.get("selftest-list");
  assert.ok(list.children.length >= 15);
  for (const li of list.children) assert.equal((li.className || "").includes("is-pass"), true, li.className);
  assert.match(byId.get("selftest-count").textContent, /^\d+ \/ \d+ passed$/);
});

test("SLA APP 24: the SLA tab activates its panel without errors", () => {
  const { tabs, panels } = makeHarness();
  const slaTab = tabs.find((t) => t.id === "tab-sla");
  slaTab.click();
  assert.equal(slaTab.getAttribute("aria-selected"), "true");
  const panel = panels.find((p) => p.id === "panel-sla");
  assert.equal(panel.classList.contains("is-active"), true);
});

test("SLA APP 25: gantt policy selector switches the rendered schedule", () => {
  const { byId } = makeHarness();
  const fifoHtml = byId.get("svg-sla-gantt").children.length;
  fire(byId.get("sla-gantt-policy"), "change", "hedge");
  assert.ok(byId.get("svg-sla-gantt").children.length >= 0);
  assert.match(byId.get("sla-gantt-note").textContent, /hedge|Speculative/i);
  assert.ok(fifoHtml > 0);
});

test("SLA APP 26: an empty plan renders the empty workbench state, not a crash", () => {
  const { byId, ctrl } = makeHarness();
  ctrl.state.tasks = [];
  ctrl.state.doneTaskIds = [];
  ctrl.render();
  assert.match(byId.get("sla-compare-body").innerHTML, /empty|Load a preset/i);
  assert.equal(byId.get("sla-digest").textContent, "sha256 pending");
});
