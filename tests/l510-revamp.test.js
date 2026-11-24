"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const Engine = require("../js/dag-engine.js");
const SlaLab = require("../js/sla-lab.js");

const css = fs.readFileSync(path.join(__dirname, "..", "styles.css"), "utf8");
const ONE = [{ id: "A", title: "One task", durationMin: 20, weight: 5, deps: [] }];

test("L510: scheduleWorkflow rejects impossible calendar dates", () => {
  for (const startDateIso of ["2026-02-30", "2026-13-01", "not-a-date"]) {
    assert.throws(
      () => Engine.scheduleWorkflow(ONE, { startDateIso }),
      /valid calendar date/,
      startDateIso
    );
  }
  assert.doesNotThrow(() => Engine.scheduleWorkflow(ONE, { startDateIso: "2028-02-29" }));
  assert.throws(() => Engine.scheduleWorkflow(ONE, { startDateIso: "2027-02-29" }), /valid calendar date/);
});

test("L510: scheduleWorkflow rejects nonphysical day start hours", () => {
  for (const dayStartHour of [-0.1, 24, 25.5, NaN, Infinity]) {
    assert.throws(
      () => Engine.scheduleWorkflow(ONE, { dayStartHour }),
      /dayStartHour/,
      String(dayStartHour)
    );
  }
  for (const dayStartHour of [0, 9.5, 23.999]) {
    assert.doesNotThrow(() => Engine.scheduleWorkflow(ONE, { dayStartHour }), String(dayStartHour));
  }
});

test("L510: scheduleWorkflow rejects impossible timezone offsets", () => {
  for (const utcOffsetMin of [841, -841, NaN, Infinity]) {
    assert.throws(
      () => Engine.scheduleWorkflow(ONE, { utcOffsetMin }),
      /utcOffsetMin/,
      String(utcOffsetMin)
    );
  }
  assert.throws(() => Engine.scheduleWorkflow(ONE, { utcOffsetMin: () => 900 }), /utcOffsetMin/);
  assert.throws(() => Engine.scheduleWorkflow(ONE, { utcOffsetMin: () => undefined }), /utcOffsetMin/);
  assert.doesNotThrow(() => Engine.scheduleWorkflow(ONE, { utcOffsetMin: 360 }));
  assert.doesNotThrow(() => Engine.scheduleWorkflow(ONE, { utcOffsetMin: () => -840 }));
});

test("L510: share codecs preserve astral characters at the title boundary", () => {
  const title = `${"x".repeat(119)}🚀`;
  const tasks = [{ id: "U", title, durationMin: 10, weight: 5, deps: [] }];

  const plan = Engine.decodePlanHash(Engine.encodePlanHash({ tasks, doneTaskIds: [], settings: {} }));
  assert.equal(plan.ok, true, plan.error);
  assert.equal(plan.plan.tasks[0].title, title);

  const dag = SlaLab.decodeSlaHash(SlaLab.encodeSlaHash({ tasks, settings: {} }));
  assert.equal(dag.ok, true, dag.error);
  assert.equal(dag.bookmark.tasks[0].title, title);
});

test("L510: dag bookmark decode rejects malformed UTF-8", () => {
  const payload = [1, [["A", "café", 10, 5, "General", []]], [1, 0, 0, 1, 1, 0]];
  const bytes = Buffer.from(JSON.stringify(payload), "utf8");
  const at = bytes.indexOf(0xc3);
  assert.notEqual(at, -1);
  bytes[at] = 0xff;
  const link = `#dag=1.${Buffer.from(bytes).toString("base64url")}`;
  assert.equal(SlaLab.decodeSlaHash(link).ok, false);
});

test("L510: disabled primary buttons fall back to a neutral readable surface", () => {
  const rule = css.match(/\.btn:disabled\s*\{([^}]*)\}/);
  assert.ok(rule, "disabled button rule exists");
  assert.match(rule[1], /background:\s*var\(--surface-2\)/);
  assert.match(rule[1], /border-color:\s*var\(--line\)/);
});

test("L510: what-if range endpoint labels meet the 11px functional text floor", () => {
  const rule = css.match(/\.whatif-slider-row\s*>\s*span\s*\{([^}]*)\}/);
  assert.ok(rule, "range endpoint rule exists");
  assert.match(rule[1], /font-size:\s*(1[1-9]|[2-9]\d)(?:\.\d+)?px/);
});
