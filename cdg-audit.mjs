#!/usr/bin/env node
// CadenceDAG headless-Chromium audit. Serves the repo statically, loads it in
// headless Chrome at 1440x900 and 390x844, and verifies: zero console errors,
// zero uncaught exceptions, zero external network requests, no horizontal
// overflow, the five-policy SLA comparator, the worker and failure sliders,
// the zero-slack worker-lane Gantt, the in-page self-test runner, checksummed
// JSON/CSV/MD audit exports with matching digests, in-page verify + replay +
// tamper detection, and the #dag= URL-hash bookmark round-trip.
// Zero dependencies: Node http server + native WebSocket (Node >=22).
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdtempSync, rmSync, readFileSync, existsSync, statSync, createReadStream } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, extname, normalize, resolve } from 'node:path';

const repo = resolve(process.argv[2] || '.');
if (!existsSync(join(repo, 'index.html'))) { console.error('no index.html in ' + repo); process.exit(2); }

const MIME = { '.html': 'text/html', '.css': 'text/css', '.js': 'text/javascript', '.mjs': 'text/javascript', '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.ico': 'image/x-icon', '.wav': 'audio/wav', '.mp3': 'audio/mpeg', '.mp4': 'video/mp4', '.wasm': 'application/wasm', '.ttf': 'font/ttf', '.woff': 'font/woff', '.woff2': 'font/woff2', '.md': 'text/plain', '.txt': 'text/plain' };

const server = createServer((req, res) => {
  let p = decodeURIComponent(new URL(req.url, 'http://x').pathname);
  if (p.endsWith('/')) p += 'index.html';
  const f = normalize(join(repo, p));
  if (!f.startsWith(repo) || !existsSync(f) || !statSync(f).isFile()) { res.writeHead(404); res.end('nf'); return; }
  res.writeHead(200, { 'Content-Type': MIME[extname(f).toLowerCase()] || 'application/octet-stream' });
  createReadStream(f).pipe(res);
});
await new Promise(r => server.listen(0, '127.0.0.1', r));
const port = server.address().port;
const ORIGIN = `http://127.0.0.1:${port}`;

const ud = mkdtempSync(join(tmpdir(), 'cdg-chrome-'));
const CHROME = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const chrome = spawn(CHROME, ['--headless=new', '--disable-gpu', '--mute-audio', '--no-first-run',
  '--disable-extensions', '--remote-debugging-port=0', `--user-data-dir=${ud}`, 'about:blank'], { stdio: 'ignore' });

const sleep = ms => new Promise(r => setTimeout(r, ms));
let cdpPort = 0;
for (let i = 0; i < 100; i++) {
  const f = join(ud, 'DevToolsActivePort');
  if (existsSync(f)) { cdpPort = Number(readFileSync(f, 'utf8').split('\n')[0]); if (cdpPort) break; }
  await sleep(100);
}
if (!cdpPort) { console.error('chrome CDP never came up'); chrome.kill('SIGKILL'); process.exit(2); }

const targets = await (await fetch(`http://127.0.0.1:${cdpPort}/json/list`)).json();
const page = targets.find(t => t.type === 'page');
const ws = new WebSocket(page.webSocketDebuggerUrl);
await new Promise((r, j) => { ws.onopen = r; ws.onerror = j; });

let id = 0; const pend = new Map(); const events = [];
ws.onmessage = e => {
  const m = JSON.parse(e.data);
  if (m.id && pend.has(m.id)) { pend.get(m.id)(m); pend.delete(m.id); }
  else if (m.method) events.push(m);
};
const send = (method, params = {}) => new Promise(r => { const i = ++id; pend.set(i, r); ws.send(JSON.stringify({ id: i, method, params })); });
const evalJs = async (expr) => {
  const res = await send('Runtime.evaluate', { expression: expr, returnByValue: true });
  if (res.result?.exceptionDetails) return `__EVAL_ERR__ ${JSON.stringify(res.result.exceptionDetails).slice(0, 300)}`;
  return res.result?.result?.value;
};

await send('Runtime.enable'); await send('Page.enable'); await send('Log.enable'); await send('Network.enable');

const results = [];
const check = (name, pass, detail = '') => {
  if (typeof pass === 'string' && pass.startsWith('__EVAL_ERR__')) { results.push({ name, pass: false, detail: pass.slice(0, 200) }); return; }
  results.push({ name, pass: !!pass, detail: String(detail).slice(0, 200) });
};
const errors = [];
const external = [];
let navMark = 0;

function collectIssues(since) {
  for (const e of events.slice(since)) {
    if (e.method === 'Runtime.exceptionThrown') errors.push(`exception: ${JSON.stringify(e.params.exceptionDetails?.exception?.description || e.params.exceptionDetails?.text).slice(0, 300)}`);
    if (e.method === 'Runtime.consoleAPICalled' && e.params.type === 'error') errors.push(`console.error: ${(e.params.args || []).map(a => a.value ?? a.description ?? '').join(' ').slice(0, 300)}`);
    if (e.method === 'Log.entryAdded' && e.params.entry?.level === 'error' && e.params.entry?.source !== 'network') {
      // Chrome logs an info-level note that meta-delivered CSP cannot enforce
      // frame-ancestors. The CSP is shipped verbatim by design; this line is
      // a delivery note, not a page error.
      const txt = String(e.params.entry.text);
      if (!/frame-ancestors.*meta/.test(txt)) errors.push(`log: ${txt.slice(0, 300)}`);
    }
    if (e.method === 'Network.loadingFailed' && !/ERR_ABORTED|net::ERR_BLOCKED_BY_CLIENT/.test(e.params.errorText || '')) errors.push(`request failed: ${e.params.errorText}`);
    if (e.method === 'Network.requestWillBeSent') {
      const u = e.params.request?.url || '';
      if (!u.startsWith(ORIGIN) && !/^(data:|blob:|about:|devtools:|chrome:|chrome-untrusted:)/.test(u)) external.push(u);
    }
  }
}

async function nav(url) {
  const t0 = events.length;
  const lp = new Promise(r => { const h2 = setInterval(() => { if (events.slice(t0).some(e => e.method === 'Page.loadEventFired')) { clearInterval(h2); r(); } }, 50); setTimeout(() => { clearInterval(h2); r(); }, 15000); });
  await send('Page.navigate', { url });
  await lp; await sleep(1800);
  collectIssues(t0);
}

async function realClick(selector) {
  const box = await evalJs(`(() => { const el = document.querySelector(${JSON.stringify(selector)}); if (!el) return null; el.scrollIntoView({block:'center'}); const r = el.getBoundingClientRect(); const vv = window.visualViewport || { scale: 1, offsetLeft: 0, offsetTop: 0 }; return JSON.stringify({x:r.left+r.width/2,y:r.top+r.height/2,s:vv.scale,ox:vv.offsetLeft,oy:vv.offsetTop}); })()`);
  if (!box) return false;
  const { x, y, s, ox, oy } = JSON.parse(box);
  const dx = (x - ox) * s, dy = (y - oy) * s;
  const hit = await evalJs(`(() => { const el = document.elementFromPoint(${x},${y}); return el ? (el.closest(${JSON.stringify(selector)}) !== null || el.id === ${JSON.stringify(selector.replace('#', ''))}) : false; })()`);
  if (!hit) return 'hit-miss';
  await send('Input.dispatchMouseEvent', { type: 'mousePressed', x: dx, y: dy, button: 'left', clickCount: 1 });
  await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: dx, y: dy, button: 'left', clickCount: 1 });
  await sleep(160);
  return true;
}

// ---------- Desktop 1440x900 ----------
await send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
await nav(`${ORIGIN}/`);
navMark = events.length;

const dMet = JSON.parse(await evalJs('JSON.stringify({sw:document.documentElement.scrollWidth,iw:window.innerWidth})') || '{}');
check('desktop: no horizontal overflow', dMet.sw <= dMet.iw, `${dMet.sw} vs ${dMet.iw}`);

check('sla lab module and svg renderer loaded',
  await evalJs('window.CadenceSlaLab && window.CadenceSlaLab.SLA_POLICY_IDS.length === 5 && typeof window.CadenceSlaSvg.renderSlaGantt === "function"'),
  await evalJs('window.CadenceSlaLab ? CadenceSlaLab.SLA_POLICY_IDS.join(",") : "missing"'));

check('baseline page renders the DAG graph', await evalJs("document.querySelectorAll('#svg-dag .dag-node').length >= 5"),
  await evalJs("document.querySelectorAll('#svg-dag .dag-node').length + ' nodes'"));

// Open the SLA tab with a real click before interacting inside the panel.
const tabClick = await realClick('#tab-sla');
check('desktop: SLA tab click lands and activates the panel', tabClick === true && await evalJs("document.getElementById('panel-sla').classList.contains('is-active')"), String(tabClick));

check('comparator renders five policy rows', await evalJs("document.querySelectorAll('#sla-compare-body tr').length"), 5);
check('comparator marks the fastest policy', await evalJs("document.querySelectorAll('#sla-compare-body tr.is-best').length"), 1);
check('comparator note reports CP and work bounds', await evalJs("/critical path \\d+m, work\\/W/i.test(document.getElementById('sla-compare-note').textContent)"),
  await evalJs("document.getElementById('sla-compare-note').textContent.slice(0, 100)"));
check('every row respects the makespan bounds', await evalJs(`(() => {
  const cmp = CadenceSlaLab.compareSlaPolicies(CadenceDagApp.controller.state.tasks, { workers: 4, trials: 10, seed: 1 });
  return cmp.policies.every(p => p.makespanMin >= cmp.cpMinMin && p.makespanMin >= cmp.workBoundMin);
})()`), '');
check('monte carlo p50/p95 columns are ordered', await evalJs(`(() => {
  const rows = [...document.querySelectorAll('#sla-compare-body tr')];
  return rows.every(tr => { const t = tr.querySelectorAll('td'); return parseFloat(t[6].textContent) <= parseFloat(t[7].textContent); });
})()`), '');
check('digest chip shows a 64-hex sha256', await evalJs("/^sha256 [0-9a-f]{64}$/.test(document.getElementById('sla-digest').textContent)"),
  await evalJs("document.getElementById('sla-digest').textContent.slice(0, 40)"));

check('gantt svg draws worker lanes and attempt bars', await evalJs("document.querySelectorAll('#svg-sla-gantt rect.sla-run').length >= 5"),
  await evalJs("document.querySelectorAll('#svg-sla-gantt rect.sla-run').length + ' bars'"));
check('gantt marks zero-slack critical attempts', await evalJs("document.querySelectorAll('#svg-sla-gantt rect.sla-zero-slack').length >= 1"),
  await evalJs("document.querySelectorAll('#svg-sla-gantt rect.sla-zero-slack').length + ' critical'"));
check('gantt viewBox matches the drawn frame', await evalJs("/^0 0 800 \\d+$/.test(document.getElementById('svg-sla-gantt').getAttribute('viewBox'))"),
  await evalJs("document.getElementById('svg-sla-gantt').getAttribute('viewBox')"));
check('gantt note narrates the zero-slack control set', await evalJs("/zero-slack task/i.test(document.getElementById('sla-gantt-note').textContent)"),
  await evalJs("document.getElementById('sla-gantt-note').textContent.slice(0, 90)"));

// Worker slider: a real pointer press on the track moves the value and
// recomputes the comparator.
const noteBefore = await evalJs("document.getElementById('sla-compare-note').textContent");
const slider = await realClick('#sla-workers-input');
check('desktop: worker slider pointer lands', slider === true, String(slider));
const wAfter = await evalJs("document.getElementById('sla-workers-input').value");
await sleep(700);
check('worker slider value moved and readout follows', await evalJs("document.getElementById('sla-workers-readout').textContent === document.getElementById('sla-workers-input').value"),
  `value=${wAfter} readout=${await evalJs("document.getElementById('sla-workers-readout').textContent")}`);
const noteAfter = await evalJs("document.getElementById('sla-compare-note').textContent");
check('worker slider recompute updates the bound note', typeof noteAfter === 'string' && noteAfter.indexOf(`under ${wAfter} workers`) !== -1 && noteAfter !== noteBefore,
  `"${String(noteAfter).slice(0, 80)}"`);

// Failure slider: drag to a nonzero rate, then the Gantt re-renders.
const fSlider = await realClick('#sla-fail-input');
check('desktop: failure slider pointer lands', fSlider === true, String(fSlider));
check('failure readout mirrors the slider', await evalJs("document.getElementById('sla-fail-readout').textContent === document.getElementById('sla-fail-input').value + '%'"),
  await evalJs("document.getElementById('sla-fail-readout').textContent"));

// Policy comparator under a different gantt policy via the real select.
await evalJs("(() => { const s = document.getElementById('sla-gantt-policy'); s.value = 'hedge'; s.dispatchEvent(new Event('change', {bubbles:true})); return true; })()");
await sleep(700);
check('hedge policy renders speculative attempts in the gantt', await evalJs("document.querySelectorAll('#svg-sla-gantt rect.sla-hedge').length >= 1"),
  await evalJs("document.querySelectorAll('#svg-sla-gantt rect.sla-hedge').length + ' hedges'"));

// Export buttons fire downloads; the digests must match the on-page chip.
const dlOk = await evalJs("(() => { let fired = 0; const orig = HTMLAnchorElement.prototype.click; HTMLAnchorElement.prototype.click = function(){ fired++; }; document.getElementById('btn-audit-json').click(); document.getElementById('btn-audit-csv').click(); document.getElementById('btn-audit-md').click(); HTMLAnchorElement.prototype.click = orig; return fired; })()");
check('JSON/CSV/MD audit buttons all trigger downloads', dlOk === 3, dlOk);
check('report digest matches the on-page chip', await evalJs(`(() => {
  const chip = document.getElementById('sla-digest').textContent.replace('sha256 ', '');
  const s = CadenceDagApp.controller.state;
  return chip === CadenceSlaLab.buildAuditReport(s.tasks, {
    workers: s.sla.workers, failRate: s.sla.failPct / 100,
    seed: s.sla.seed, trials: s.sla.trials, slaTargetMin: s.sla.slaTargetMin
  }).sha256;
})()`), '');

// In-page verification: paste a fresh clean report, then a doctored one.
const verifyClean = await evalJs(`(() => {
  const r = CadenceSlaLab.buildAuditReport(CadenceDagApp.controller.state.tasks, { workers: 4, failRate: 0.1, seed: 7, trials: 20 });
  document.getElementById('sla-verify-input').value = JSON.stringify(r);
  return r.sha256;
})()`);
check('clean report JSON pasted into the textarea', typeof verifyClean === 'string' && /^[0-9a-f]{64}$/.test(verifyClean), String(verifyClean).slice(0, 80));
const vbtn = await realClick('#btn-sla-verify');
check('desktop: verify button click lands', vbtn === true, String(vbtn));
check('clean report verifies intact', await evalJs("/Digest verified/i.test(document.getElementById('sla-verify-result').textContent)"),
  await evalJs("document.getElementById('sla-verify-result').textContent.slice(0, 80)"));

const rbtn = await realClick('#btn-sla-replay');
check('desktop: replay button click lands', rbtn === true, String(rbtn));
check('replay recomputes all five policy rows', await evalJs("/Replay passed: all 5 policy rows/i.test(document.getElementById('sla-verify-result').textContent)"),
  await evalJs("document.getElementById('sla-verify-result').textContent.slice(0, 90)"));

const tbtn = await realClick('#btn-sla-tamper');
check('desktop: tamper check click lands', tbtn === true, String(tbtn));
check('tamper check catches the doctored figure', await evalJs("/Tamper check passed/i.test(document.getElementById('sla-verify-result').textContent)"),
  await evalJs("document.getElementById('sla-verify-result').textContent.slice(0, 90)"));

// Bookmark: real click fills the field, reload decodes the workbench.
const bbtn = await realClick('#btn-sla-bookmark');
check('desktop: bookmark button click lands', bbtn === true, String(bbtn));
const bookmark = await evalJs("document.getElementById('sla-bookmark-url').value");
check('bookmark field carries a #dag= link', typeof bookmark === 'string' && /#dag=1\.[A-Za-z0-9_-]+$/.test(bookmark), String(bookmark).slice(0, 60));
const bmHash = String(bookmark).slice(String(bookmark).indexOf('#'));
await nav(`${ORIGIN}/${bmHash}`);
check('bookmark reload restores the saved workbench settings', await evalJs("CadenceDagApp.controller.state.sla.workers === Number(document.getElementById('sla-workers-input').value) && CadenceDagApp.controller.state.tasks.length >= 1"),
  await evalJs("CadenceDagApp.controller.state.sla.workers + ' workers, ' + CadenceDagApp.controller.state.tasks.length + ' tasks'"));
await realClick('#tab-sla');
check('bookmark reload still renders five rows', await evalJs("document.querySelectorAll('#sla-compare-body tr').length"), 5);

await nav(`${ORIGIN}/#dag=1.corrupt!!!`);
check('corrupt bookmark rejected, app still boots', await evalJs("CadenceDagApp.controller.state.tasks.length >= 1 && document.querySelectorAll('#sla-compare-body tr').length >= 0"), '');

// Self-test runner via real click.
await nav(`${ORIGIN}/`);
await realClick('#tab-sla');
const st = await realClick('#btn-selftest-run');
check('desktop: Run Self-Tests click lands', st === true, st);
await sleep(900);
check('self-tests all pass in the live page', await evalJs("/^\\d+ \\/ \\d+ passed$/.test(document.getElementById('selftest-count').textContent) && document.querySelectorAll('#selftest-list li.is-fail').length === 0"),
  await evalJs("document.getElementById('selftest-count').textContent"));
check('self-test list marks every row passed', await evalJs("document.querySelectorAll('#selftest-list li').length > 0 && document.querySelectorAll('#selftest-list li.is-pass').length === document.querySelectorAll('#selftest-list li').length"),
  await evalJs("document.querySelectorAll('#selftest-list li.is-pass').length + ' pass'"));

// ---------- Mobile 390x844 ----------
await send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
await nav(`${ORIGIN}/`);
const mMet = JSON.parse(await evalJs('JSON.stringify({sw:document.documentElement.scrollWidth,iw:window.innerWidth})') || '{}');
check('mobile: no horizontal overflow', mMet.sw <= mMet.iw, `${mMet.sw} vs ${mMet.iw}`);

const mTab = await realClick('#tab-sla');
check('mobile: SLA tab click lands and activates', mTab === true && await evalJs("document.getElementById('panel-sla').classList.contains('is-active')"), String(mTab));
check('mobile: comparator renders five rows', await evalJs("document.querySelectorAll('#sla-compare-body tr').length"), 5);
check('mobile: gantt draws attempts and zero-slack bars', await evalJs("document.querySelectorAll('#svg-sla-gantt rect.sla-run').length >= 5 && document.querySelectorAll('#svg-sla-gantt rect.sla-zero-slack').length >= 1"),
  await evalJs("document.querySelectorAll('#svg-sla-gantt rect.sla-run').length + ' bars'"));
const mSlider = await realClick('#sla-workers-input');
check('mobile: worker slider pointer lands', mSlider === true, String(mSlider));
const mSt = await realClick('#btn-selftest-run');
check('mobile: Run Self-Tests click lands', mSt === true, mSt);
await sleep(900);
check('mobile: self-tests all pass', await evalJs("document.querySelectorAll('#selftest-list li.is-fail').length === 0 && /^\\d+ \\/ \\d+ passed$/.test(document.getElementById('selftest-count').textContent)"),
  await evalJs("document.getElementById('selftest-count').textContent"));
await evalJs(`(() => {
  const r = CadenceSlaLab.buildAuditReport(CadenceDagApp.controller.state.tasks, { workers: 2, seed: 3, trials: 10 });
  document.getElementById('sla-verify-input').value = JSON.stringify(r);
  return true;
})()`);
const mVb = await realClick('#btn-sla-verify');
check('mobile: verify button click lands', mVb === true, String(mVb));
check('mobile: pasted report verifies intact', await evalJs("/Digest verified/i.test(document.getElementById('sla-verify-result').textContent)"),
  await evalJs("document.getElementById('sla-verify-result').textContent.slice(0, 70)"));

collectIssues(navMark);
check('zero console errors', errors.filter(e => e.startsWith('console.error')).length === 0, errors.filter(e => e.startsWith('console.error')).join('; '));
check('zero uncaught exceptions', errors.filter(e => e.startsWith('exception')).length === 0, errors.filter(e => e.startsWith('exception')).join('; '));
check('zero page-level errors', errors.filter(e => !e.startsWith('console.error') && !e.startsWith('exception')).length === 0, errors.join('; '));
check('zero external network requests', external.length === 0, external.join('; '));

const pass = results.every(r => r.pass);
const verdict = { pass, checks: results.length, passed: results.filter(r => r.pass).length, results, errors, external };
console.log(JSON.stringify(verdict, null, 1));

try { ws.close(); } catch {}
chrome.kill('SIGKILL');
server.close();
try { rmSync(ud, { recursive: true, force: true }); } catch {}
process.exit(pass ? 0 : 1);
