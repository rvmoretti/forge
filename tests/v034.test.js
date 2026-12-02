'use strict';
/**
 * v0.34 — the dashboard says state in colour (green done, blue being built, amber waits on a person, red failed,
 * grey idle), a milestone header reads across in fixed columns, and with options.environments set it shows
 * which milestones are on each branch a project is promoted through.
 *   npm test
 */
const { test, beforeEach } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const CLI = path.resolve(__dirname, '..', 'plugins', 'forge', 'bin', 'forge.js');
let dir;
const ENV = () => ({ CLAUDE_PROJECT_DIR: dir, FORGE_CLAUDE_PROJECTS: path.join(os.tmpdir(), 'forge-no-such-logs'), FORGE_DEFAULTS: path.join(os.tmpdir(), 'forge-no-such-defaults.json') });
function forge(args) {
  const r = spawnSync(process.execPath, [CLI, ...args], { cwd: dir, encoding: 'utf8', input: '', env: Object.assign({}, process.env, ENV()) });
  return { code: r.status, out: (r.stdout || '') + (r.stderr || '') };
}
const git = (...a) => spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...a], { cwd: dir, encoding: 'utf8' });
const html = () => fs.readFileSync(path.join(dir, 'forge', 'dashboard.html'), 'utf8');
const page = (name) => { const m = html().match(new RegExp(`<section class="page" data-page="${name}"[\\s\\S]*?</section>`)); return m ? m[0] : ''; };
const head = (m) => { const x = page('plan').match(new RegExp(`<details class="sec sub"[^>]*data-m="${m}"><summary>[^\\n]*</summary>`)); return x ? x[0] : ''; };
const work = () => path.join(dir, 'forge', 'state', 'work.json');

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-v034-'));
  git('init', '-q');
  forge(['init', '--project', 'demo']);
  forge(['config', 'set', 'phase', 'build']);
  forge(['config', 'set', 'options.graphify', 'skip']);
  forge(['config', 'set', 'options.integration', 'manual', '--reason', 'test fixture']);
  forge(['release', 'add', 'mvp', '--name', 'MVP']);
  forge(['milestone', 'add', 'm1', '--name', 'Customers can book a board', '--release', 'mvp']);
  forge(['milestone', 'add', 'm2', '--name', 'Clubs manage their inventory', '--release', 'mvp']);
  forge(['task', 'add', '--id', 'A', '--title', 'Cart', '--milestone', 'm1', '--criterion', 'ok::true', '--allowed', 'src/']);
  forge(['task', 'add', '--id', 'B', '--title', 'Add-ons', '--milestone', 'm1', '--criterion', 'ok::true', '--allowed', 'lib/']);
  forge(['task', 'add', '--id', 'C', '--title', 'Boards', '--milestone', 'm2', '--criterion', 'ok::true', '--allowed', 'inv/']);
});

test('five state colours in both themes; the names the blocks use resolve to them', () => {
  const h = html();
  for (const v of ['--ok:', '--okbg:', '--oks:', '--run:', '--runs:', '--you:', '--yous:', '--bad:', '--bads:'])
    assert.strictEqual(h.split(v).length - 1, 3, `${v} is set for dark, light and system-light`);
  assert.match(h, /--done:var\(--ok\);--readyc:var\(--ink2\);--progc:var\(--run\);--blockc:var\(--bad\);--awaitc:var\(--you\)/);
  // a pill carries its state as a class and gets a dot; the colour is never the only signal — the word is there
  assert.match(h, /\.pill\.ok,\.bdg\.ok\{color:var\(--ok\);background:var\(--okbg\)\}\.pill\.run\{color:var\(--run\)/);
  assert.match(h, /\.pill\.ok::before,\.pill\.run::before,\.pill\.you::before,\.pill\.bad::before\{content:""/);
});

test('a milestone header reads across in columns: name, status pill, added, progress', () => {
  forge(['task', 'add', '--id', 'D', '--title', 'Split piece', '--milestone', 'm1', '--origin', 'split', '--parent', 'A', '--criterion', 'ok::true', '--allowed', 'docs/']);
  const p = page('plan');
  assert.match(p, /<div class="mhead" aria-hidden="true"><span>Milestone<\/span><span>Status<\/span><span><\/span><span>Added<\/span><span>PR<\/span><span>Progress<\/span><\/div>/);
  // the milestone being built, then one nothing has started in
  assert.match(head('m1'), /<span class="mname"><code>m1<\/code> <b>Customers can book a board<\/b><\/span><span class="mstat"><span class="pill run">building<\/span><\/span> <span class="mprog">/);
  assert.match(head('m1'), /<span class="mut grow"[^>]*>\+1 added<\/span>/);
  assert.match(head('m2'), /<span class="mstat"><span class="pill off">not started<\/span><\/span>/);
  assert.doesNotMatch(p, /class="menv"/); // no branches named: no "live on" column
  assert.match(html(), /details\.sec\.sub>summary,\.mhead\{display:grid;grid-template-columns:16px 46px minmax\(0,1fr\) 184px auto 62px 88px 176px/);
});

test('the rail counts the milestone as its gate does, shows it by state, and names the milestone the gate is for', () => {
  forge(['task', 'cancel', 'B', '--reason', 'not needed']);
  forge(['task', 'start', 'A']);
  const h = html(), rail = h.slice(h.indexOf('<aside class="side"'), h.indexOf('</aside>'));
  const gate = (rail.match(/<b>Tasks<\/b><span>(\d+)\/(\d+) closed<\/span>/) || []).slice(1);
  const num = (rail.match(/<div class="railnum"><b class="num">(\d+)<\/b> of (\d+)<\/div>/) || []).slice(1);
  assert.ok(gate.length === 2 && num.length === 2, 'both counts are shown');
  assert.deepStrictEqual(num, gate, 'the headline and the gate say the same numbers');
  assert.match(rail, /<span class="sbar" role="img" aria-label="\d+ closed, 1 running, 0 waiting on you, 0 failed, 0 to do">(<i class="ok" style="flex:\d+"><\/i>)?<i class="run" style="flex:1"><\/i><\/span><div class="railbrk"><span class="c-run">1 running<\/span><\/div>/);
  assert.match(rail, /<h2>Before <code>m1<\/code> ships<\/h2>/);
});

test('options.environments: a milestone is on a branch by its shipped commit, its pull request number or its gate-record commit', () => {
  fs.writeFileSync(path.join(dir, 'a.txt'), 'a'); git('add', 'a.txt'); git('commit', '-q', '-m', 'first');
  const main = git('branch', '--show-current').stdout.trim();
  // m1 was approved on a branch that was later rebased onto everything: only its gate-record message arrives
  git('commit', '-q', '--allow-empty', '-m', 'milestone m1: gate record');
  git('branch', 'staging'); git('branch', 'demo-663d25ba');
  // m2 shipped in pull request 12 and was squashed into staging: the commit it shipped at is on no branch
  git('checkout', '-q', 'staging'); git('commit', '-q', '--allow-empty', '-m', 'Clubs manage their inventory (#12)'); git('checkout', '-q', main);
  const w = JSON.parse(fs.readFileSync(work(), 'utf8'));
  w.gates = Object.assign({}, w.gates, { m2: Object.assign({}, (w.gates || {}).m2, { ship: { pr: 'https://github.com/acme/surf/pull/12', head: '0'.repeat(40), ts: new Date().toISOString() } }) });
  fs.writeFileSync(work(), JSON.stringify(w, null, 2));
  forge(['milestone', 'add', 'm3', '--name', 'Later', '--release', 'mvp']);
  forge(['task', 'add', '--id', 'E', '--title', 'Later one', '--milestone', 'm3', '--criterion', 'ok::true', '--allowed', 'later/']);
  // m4 shipped at a commit that was merged the plain way: that commit is in the history of every branch cut after it
  forge(['milestone', 'add', 'm4', '--name', 'Merged', '--release', 'mvp']);
  forge(['task', 'add', '--id', 'F', '--title', 'Merged one', '--milestone', 'm4', '--criterion', 'ok::true', '--allowed', 'merged/']);
  const w2 = JSON.parse(fs.readFileSync(work(), 'utf8'));
  w2.gates.m4 = Object.assign({}, w2.gates.m4, { ship: { pr: null, head: git('rev-parse', main).stdout.trim(), ts: new Date().toISOString() } });
  fs.writeFileSync(work(), JSON.stringify(w2, null, 2));
  const set = forge(['config', 'set', 'options.environments', `staging=staging, demo=demo-663d25ba, production=${main}, gone=no-such-branch`]);
  assert.strictEqual(set.code, 0, set.out);
  assert.match(head('m1'), /<span class="menv" role="img" aria-label="staging: yes, demo: yes, production: yes, gone: unknown"><i class="on" title="staging \(staging\): this milestone is on it">S<\/i><i class="on" title="demo \(demo-663d25ba\): this milestone is on it">D<\/i><i class="on"[^>]*>P<\/i><i class="unk" title="gone \(no-such-branch\): this branch is not in your checkout">G<\/i><\/span>/);
  assert.match(head('m2'), /aria-label="staging: yes, demo: no, production: no, gone: unknown"/);
  // m2's pull request was seen on staging: it is merged, said in colour, in its title and in words for a screen reader
  assert.match(head('m2'), /<a class="mpr ok" href="https:\/\/github\.com\/acme\/surf\/pull\/12" title="merged: this milestone is on staging">PR #12<span class="sr"> merged<\/span><\/a>/);
  // each milestone says which branches it is on, by position, for the "live on" filter
  assert.match(head('m1'), /<details class="sec sub"[^>]*data-on="0 1 2" data-gate=/);
  assert.match(head('m2'), /data-on="0" data-gate=/);
  assert.match(head('m3'), /data-on="" data-gate=/);
  assert.match(page('plan'), /<span class="mut" id="wgenvl">Live on<\/span><div class="seg" id="wgenv" role="group" aria-labelledby="wgenvl"><button type="button" data-e="0" aria-pressed="false" title="Only the milestones on staging \(staging\)">staging<span class="n"><\/span><\/button><button type="button" data-e="1"[^>]*>demo<span class="n"><\/span><\/button>/);
  assert.match(head('m4'), /aria-label="staging: yes, demo: yes, production: yes, gone: unknown"/);
  assert.match(head('m3'), /aria-label="staging: unknown, demo: unknown, production: unknown, gone: unknown"/); // nothing recorded: Forge does not guess
  // the rail names the latest milestone on each branch; the Plan header gets its column
  const h = html(), rail = h.slice(h.indexOf('<aside class="side"'), h.indexOf('</aside>'));
  assert.match(rail, /<div class="railsec" id="live"><h2>Where it is live<\/h2><div class="envrow" title="staging · 3 milestones on it"><i class="dotc ok"><\/i><b>staging<\/b><a href="#\/plan\/m4">/);
  assert.match(rail, /<div class="envrow" title="demo-663d25ba · 2 milestones on it"><i class="dotc ok"><\/i><b>demo<\/b><a href="#\/plan\/m4">/);
  assert.match(rail, /<div class="envrow" title="no-such-branch · not in your checkout"><i class="dotc"><\/i><b>gone<\/b><span class="mut">branch not found<\/span>/);
  assert.match(page('plan'), /<span style="width:108px">Live on<\/span>/);
  // the key in the rail names the branches behind the letters and the one command that fetches them
  assert.match(rail, /<h2>Live on<\/h2><ul class="keyl"><li><span class="menv"><i class="on">S<\/i><\/span><span><b>staging<\/b> <code>staging<\/code><\/span><\/li>/);
  assert.match(rail, /To fetch these branches first: <code class="copyable">forge env refresh<\/code>/);
  // the setting is documented where settings are
  assert.match(page('configuration'), /<code>options\.environments<\/code>/);
});

test('a failed task that is not being retried is marked on its row and on its tile; the two rates on Insights take a colour', () => {
  const w = JSON.parse(fs.readFileSync(work(), 'utf8'));
  w.items.B.attempts = [{ outcome: 'started', ts: new Date().toISOString() }, { outcome: 'failed', ts: new Date().toISOString() }];
  fs.writeFileSync(work(), JSON.stringify(w, null, 2));
  forge(['dashboard']);
  assert.match(page('plan'), /id="it-B" data-id="B"[^>]*data-q="0" data-f="1"/);
  assert.match(page('plan'), /id="it-A" data-id="A"[^>]*data-q="0" data-f="0"/);
  assert.match(page('overview'), /<li class="tile t-bad" data-key="B">[^\n]*<span class="ts"><b>B<\/b>1 failed attempt<\/span><span class="tp pill bad">failed<\/span><\/a><\/li>/);
  assert.match(html(), /\.pacestrip \.pv\.good\{color:var\(--ok\)!important\}\.pacestrip \.pv\.watch\{color:var\(--you\)!important\}\.pacestrip \.pv\.low\{color:var\(--bad\)!important\}/);
});

test('the ledger: one look at the whole history, then only what is new; what was on a branch stays on it; a rewritten branch is read again', () => {
  const live = path.join(dir, 'forge', 'state', 'live.json');
  const led = () => JSON.parse(fs.readFileSync(live, 'utf8'));
  const ship = (m, o) => { const w = JSON.parse(fs.readFileSync(work(), 'utf8')); w.gates = Object.assign({}, w.gates); w.gates[m] = Object.assign({}, w.gates[m], { ship: Object.assign({ ts: new Date().toISOString() }, o) }); fs.writeFileSync(work(), JSON.stringify(w, null, 2)); };
  fs.writeFileSync(path.join(dir, 'a.txt'), 'a'); git('add', 'a.txt'); git('commit', '-q', '-m', 'first');
  const main = git('branch', '--show-current').stdout.trim(), firstSha = git('rev-parse', 'HEAD').stdout.trim();
  git('commit', '-q', '--allow-empty', '-m', 'milestone m1: gate record');
  git('branch', 'staging');
  assert.ok(!fs.existsSync(live), 'no branches named: no ledger');
  forge(['config', 'set', 'options.environments', `staging=staging, production=${main}`]);
  // the first look reads each branch once and writes down what it found, and how
  let L = led();
  assert.deepStrictEqual(Object.keys(L.envs), ['staging', main]);
  assert.strictEqual(L.envs.staging.on.m1.by, 'gate record');
  assert.strictEqual(L.envs.staging.tip, git('rev-parse', 'staging').stdout.trim());
  assert.match(head('m1'), /aria-label="staging: yes, production: yes"/);
  // nothing moved: the next redraw reads no history and does not touch the ledger
  const seen = L.envs.staging.on.m1.at, before = fs.statSync(live).mtimeMs;
  forge(['dashboard']);
  assert.strictEqual(fs.statSync(live).mtimeMs, before);
  // staging moves: m2 arrives squashed as pull request 12 — only the new commit is read, m1 keeps its first sighting
  git('checkout', '-q', 'staging'); git('commit', '-q', '--allow-empty', '-m', 'Clubs manage their inventory (#12)'); git('checkout', '-q', main);
  ship('m2', { pr: 'https://github.com/acme/surf/pull/12', head: '0'.repeat(40) });
  forge(['dashboard']);
  L = led();
  assert.strictEqual(L.envs.staging.on.m2.by, 'pull request');
  assert.strictEqual(L.envs.staging.on.m1.at, seen);
  assert.match(head('m2'), /aria-label="staging: yes, production: no"/);
  // evidence that turns up later, for a commit the branch already had: Forge looks for exactly that, once
  forge(['milestone', 'add', 'm3', '--name', 'Later', '--release', 'mvp']);
  forge(['task', 'add', '--id', 'E', '--title', 'Later one', '--milestone', 'm3', '--criterion', 'ok::true', '--allowed', 'later/']);
  ship('m3', { pr: null, head: firstSha });
  forge(['dashboard']);
  assert.strictEqual(led().envs.staging.on.m3.by, 'commit');
  assert.match(head('m3'), /aria-label="staging: yes, production: yes"/);
  // a branch that is rewritten (its old tip is gone from it) is read again from the start
  git('branch', '-f', 'staging', firstSha);
  forge(['dashboard']);
  L = led();
  assert.strictEqual(L.envs.staging.tip, firstSha);
  assert.deepStrictEqual(Object.keys(L.envs.staging.on), ['m3']);
  assert.match(head('m2'), /aria-label="staging: no, production: no"/);
  // and the ledger is generated, local state: Forge lists it with the files that must not be tracked
  assert.match(fs.readFileSync(CLI, 'utf8'), /'forge\/state\/attention\.json', 'forge\/state\/live\.json'\];/);
});

// ---- second pass: what the drawing showed and the first pass left out ---------------------------------------
const rail = () => { const h = html(); return h.slice(h.indexOf('<aside class="side"'), h.indexOf('</aside>')); };
const edit = (fn) => { const w = JSON.parse(fs.readFileSync(work(), 'utf8')); fn(w); fs.writeFileSync(work(), JSON.stringify(w, null, 2)); };
const now = () => new Date().toISOString();

test('a milestone bar is cut by state while something runs, waits or failed; the whole project is shown the same way', () => {
  edit(w => { w.items.B.attempts = [{ outcome: 'started', ts: now() }, { outcome: 'failed', ts: now() }]; });
  assert.strictEqual(forge(['task', 'start', 'A', '--reason', 'B waits for a decision']).code, 0);
  assert.match(head('m1'), /<span class="mprog"><span class="sbar" role="img" aria-label="0 closed, 1 running, 0 waiting on you, 1 failed, 0 to do"><i class="run" style="flex:1"><\/i><i class="bad" style="flex:1"><\/i><\/span><span class="mut num">0\/2 done<\/span><\/span>/);
  // nothing running, waiting or failed in m2: one plain bar
  assert.match(head('m2'), /<span class="mprog"><span class="pbar"><i style="width:0%"><\/i><\/span><span class="mut num">0\/1 done<\/span><\/span>/);
  assert.match(rail(), /<h2>Whole project<\/h2><span class="sbar" role="img" aria-label="3 tasks: 0 closed, 1 running, 0 waiting on you, 1 failed, 1 to do"><i class="run" style="flex:1"><\/i><i class="bad" style="flex:1"><\/i><i class="off" style="flex:1"><\/i><\/span>/);
  assert.match(page('insights'), /milestones approved<span class="sbar" role="img" aria-label="3 tasks: /);
  // no branches named: no "live on" filter, no positions on the milestones
  assert.doesNotMatch(page('plan'), /id="wgenv"|data-on=/);
  assert.match(head('m1'), /<details class="sec sub" open data-gate=/);
});

test('a pull request not seen on a tracked branch stays neutral and says what Forge can and cannot know', () => {
  fs.writeFileSync(path.join(dir, 'a.txt'), 'a'); git('add', 'a.txt'); git('commit', '-q', '-m', 'first');
  git('branch', 'staging');
  edit(w => { w.gates = Object.assign({}, w.gates, { m1: Object.assign({}, (w.gates || {}).m1, { ship: { pr: 'https://github.com/acme/surf/pull/7', head: '0'.repeat(40), ts: now() } }) }); });
  forge(['dashboard']);
  assert.match(head('m1'), /<a class="mpr" href="https:\/\/github\.com\/acme\/surf\/pull\/7" title="the pull request this milestone shipped in">PR #7<\/a>/);
  forge(['config', 'set', 'options.environments', 'staging']);
  assert.match(head('m1'), /<a class="mpr" href="[^"]+" title="the pull request this milestone shipped in\. Not seen on a tracked branch yet: Forge reads your local checkout and cannot tell open from closed">PR #7<\/a>/);
  assert.match(html(), /\.mpr\.ok\{color:var\(--ok\);background:var\(--okbg\)\}/);
});

test('Specs: every file says present, empty, or stale (untouched while three milestones were approved)', () => {
  fs.mkdirSync(path.join(dir, 'spec', 'mocks'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'spec', 'new.md'), '# Product\n');
  fs.writeFileSync(path.join(dir, 'spec', 'old.md'), '# Rules\n');
  fs.writeFileSync(path.join(dir, 'spec', 'none.md'), '');
  const day = 86400000, old = new Date(Date.now() - 10 * day);
  fs.utimesSync(path.join(dir, 'spec', 'old.md'), old, old);
  const at = new Date(Date.now() - day).toISOString();
  edit(w => { w.gates = { m1: { approved: true, ts: at }, m2: { approved: true, ts: at }, m0: { approved: true, ts: at }, mx: { approved: false, ts: at } }; });
  forge(['config', 'set', 'specDir', 'spec']);
  const p = page('specs');
  assert.match(p, /<th>File <span class="mut">\(spec\/\)<\/span><\/th><th>Status<\/th><th>Size<\/th><th>Modified<\/th>/);
  assert.match(p, /<code>new\.md<\/code><\/a><\/td><td><span class="pill ok">present<\/span><\/td>/);
  assert.match(p, /<code>old\.md<\/code><\/a><\/td><td><span class="pill you" title="not changed while 3 milestones were approved: check it still says what the product does">stale<\/span><\/td><td class="mut">8 B<\/td><td class="mut">[^<]* · 3 milestones approved since<\/td>/);
  assert.match(p, /<code>none\.md<\/code>(<\/a>)?<\/td><td><span class="pill bad" title="the file has nothing in it">empty<\/span><\/td>/);
  assert.match(p, /<code>mocks<\/code><\/td><td><\/td><td class="mut">dir<\/td>/); // a folder gets no pill
});

test('Journal: a discovery carries its own mark; a decision does not', () => {
  forge(['decision', 'add', '--title', 'Sandbox only', '--decision', 'no Connect', '--why', 'by hand for now', '--authority', 'human']);
  forge(['discovery', 'add', '--title', 'No week view', '--evidence', 'docs checked', '--impact', 'builds its own grid']);
  const p = page('journal');
  assert.match(p, /<div class="jitem disc"><b>No week view<span class="tag d">discovery<\/span><\/b>/);
  assert.match(p, /<div class="jitem human"><b>Sandbox only<span class="tag h">you<\/span><\/b>/);
  assert.match(html(), /\.jitem\.disc::before\{border:0;background:var\(--yous\)\}\.tag\.d\{color:var\(--you\);background:var\(--youbg\)\}/);
});

test('autopilot stopping at a finished milestone and that milestone waiting for review are one thing that needs you', () => {
  edit(w => { for (const id of ['A', 'B']) { w.items[id].status = 'DONE'; w.items[id].attempts = [{ outcome: 'started', ts: now() }, { outcome: 'passed', ts: now() }]; } });
  forge(['autopilot', 'on']);
  const s = JSON.parse(forge(['status', '--json']).out);
  assert.strictEqual(s.autopilot.stop.kind, 'gate');
  assert.deepStrictEqual(s.needsYou.map(n => n.kind), ['milestone-review']);
  assert.strictEqual(s.needsYou[0].milestone, 'm1');
  assert.strictEqual(s.needsYou[0].autopilotStopped, true);
  forge(['dashboard']);
  const o = page('overview');
  assert.strictEqual(o.split('class="ncard"').length - 1, 1, 'one card, not two');
  assert.match(o, /<span class="nk">Your review<\/span> milestone <a href="#\/plan\/m1">m1<\/a>[\s\S]*?Autopilot stopped here: it does not start the next milestone before your verdict\./);
  assert.match(rail(), /<b>1 thing waits on you<\/b>/);
});

test('Insights: rework and the closed-per-week trend take a colour', () => {
  edit(w => {
    w.items.A.status = 'DONE'; w.items.A.attempts = [{ outcome: 'started', ts: now() }, { outcome: 'failed', ts: now() }, { outcome: 'started', ts: now() }, { outcome: 'passed', ts: now() }];
    w.items.B.status = 'DONE'; w.items.B.attempts = [{ outcome: 'started', ts: now() }, { outcome: 'passed', ts: now() }];
  });
  forge(['dashboard']);
  const p = page('insights');
  // one failed attempt over two closed tasks: 0.5 per task, past the 0.4 line
  assert.match(p, /<div class="pk">REWORK ABSORBED<\/div><div class="pv low" title="failed attempts per closed task: up to 0\.2 is good, up to 0\.4 is worth a look">1 <small>/);
  assert.match(p, /<span class="mut">0 the week before<\/span><\/span><span class="pill ok">2 more than the week before<\/span><\/div>/);
  edit(w => { w.items.A.attempts = [{ outcome: 'started', ts: now() }, { outcome: 'passed', ts: now() }]; });
  forge(['dashboard']);
  assert.match(page('insights'), /<div class="pk">REWORK ABSORBED<\/div><div class="pv good"[^>]*>0 <small>/);
});

test('the rail carries a key for the colours, one click away on every page', () => {
  const r = rail();
  assert.match(r, /<span class="ver" title="Forge version">v\d+\.\d+\.\d+<\/span><details class="keyd" id="keyd"><summary aria-label="What the colours and marks mean" title="What the colours and marks mean">\?<\/summary><div class="keypop"><h2>What the colours mean<\/h2><ul class="keyl">/);
  for (const [k, name] of [[' ok', 'Green'], [' run', 'Blue'], [' you', 'Amber'], [' bad', 'Red'], ['', 'Grey']])
    assert.ok(r.includes(`<li><i class="dotc${k}"></i><span><b>${name}</b> `), `${name} is explained`);
  assert.doesNotMatch(r, /<h2>Live on<\/h2>/); // no branches named: nothing about them in the key
  assert.match(html(), /\.dotc\.ok\{background:var\(--oks\)\}\.dotc\.run\{background:var\(--runs\)\}\.dotc\.you\{background:var\(--yous\)\}\.dotc\.bad\{background:var\(--bads\)\}/);
});

test('forge env: where each milestone is, from the local repository; refresh is the one time Forge fetches for it', () => {
  const gitIn = (cwd, ...a) => spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...a], { cwd, encoding: 'utf8' });
  let r = forge(['env']);
  assert.strictEqual(r.code, 1);
  assert.match(r.out, /No branches are named yet[\s\S]*forge config set options\.environments/);
  fs.writeFileSync(path.join(dir, 'a.txt'), 'a'); git('add', 'a.txt'); git('commit', '-q', '-m', 'first');
  git('commit', '-q', '--allow-empty', '-m', 'milestone m1: gate record');
  const main = git('branch', '--show-current').stdout.trim();
  git('branch', 'staging');
  forge(['config', 'set', 'options.environments', `staging=staging, production=${main}`]);
  r = forge(['env']);
  assert.strictEqual(r.code, 0, r.out);
  assert.match(r.out, /Where each milestone is live — from your local repository/);
  assert.match(r.out, /  staging     staging +1 milestone · latest V0\.1 m1\n/);
  assert.match(r.out, /This is your local view\. To fetch these branches first: forge env refresh/);
  const j = JSON.parse(forge(['env', '--json']).out);
  assert.deepStrictEqual(j.envs.map(e => [e.label, e.branch, e.found, e.latest]), [['staging', 'staging', true, 'm1'], ['production', main, true, 'm1']]);
  // no remote: nothing to fetch, and Forge says so
  r = forge(['env', 'refresh']);
  assert.strictEqual(r.code, 1);
  assert.match(r.out, /Refused: no 'origin' remote/);
  // a remote where staging has moved on: m2 arrived there squashed as pull request 12
  const remote = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-v034-remote-')), other = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-v034-other-'));
  gitIn(remote, 'init', '-q', '--bare');
  git('remote', 'add', 'origin', remote); git('push', '-q', 'origin', 'staging', main);
  git('fetch', '-q', 'origin');
  gitIn(other, 'clone', '-q', '-b', 'staging', remote, '.');
  gitIn(other, 'commit', '-q', '--allow-empty', '-m', 'Clubs manage their inventory (#12)'); gitIn(other, 'push', '-q', 'origin', 'staging');
  edit(w => { w.gates = Object.assign({}, w.gates, { m2: Object.assign({}, (w.gates || {}).m2, { ship: { pr: 'https://github.com/acme/surf/pull/12', head: '0'.repeat(40), ts: now() } }) }); });
  forge(['dashboard']);
  assert.match(head('m2'), /aria-label="staging: no, production: no"/); // the local view has not seen it: Forge did not fetch
  r = forge(['env', 'refresh']);
  assert.strictEqual(r.code, 0, r.out);
  assert.match(r.out, /staging \(staging\): fetched\n/);
  assert.match(r.out, /  staging     staging +2 milestones · latest V0\.2 m2\n/);
  assert.doesNotMatch(r.out, /To fetch these branches first/);
  assert.match(head('m2'), /aria-label="staging: yes, production: no"/); // and the dashboard was redrawn
  // the command is listed where commands are
  assert.match(html(), /<code class="cmd">forge env \[--json\] \| env refresh<\/code>/);
  assert.match(forge(['help']).out, /env \[--json\] \| env refresh/);
});

test('a finished gate step shows one check: the icon is drawn and the text check takes no room; no icon can repeat', () => {
  edit(w => { for (const id of ['A', 'B']) { w.items[id].status = 'DONE'; w.items[id].attempts = [{ outcome: 'started', ts: now() }, { outcome: 'passed', ts: now() }]; } });
  forge(['dashboard']);
  assert.match(rail(), /<li class="g-ok"><i>✓<\/i><b>Tasks<\/b><span>2\/2 closed<\/span><\/li>/);
  const h = html();
  // the mark is the icon in ::before; the "✓" stays in the markup for a reader but is given no size, so it is not drawn beside it
  assert.match(h, /\.gsteps \.g-ok i\{border:0;background:var\(--okbg\);color:var\(--ok\);font-size:0\}/);
  // placed from the holder's own centre, so the text check cannot push it off; an even size in the 26px holder
  // leaves whole pixels each side (13px landed half a pixel right and down)
  assert.match(h, /\.gsteps \.g-ok i\{position:relative\}/);
  assert.match(h, /\.gsteps \.g-ok i::before\{content:"";position:absolute;inset:0;margin:auto;width:14px;height:14px;background:currentColor;[^}]*no-repeat\}/);
  assert.match(h, /\.t-done \.mk::after,details\.icd\[data-s="DONE"\] \.stripe::after\{width:14px;height:14px;/);
  const masks = h.match(/mask:var\(--ic-[a-z0-9-]+\)[^;}]*/g) || [];
  assert.ok(masks.length > 10, 'the icons are drawn from masks');
  for (const m of masks) assert.match(m, /no-repeat/, `${m} would tile in a box larger than the icon`);
});

// ---- v0.34.2: what the review on a project of real size found ---------------------------------------------
test('a cancelled task is on neither side of "done", and "closed" counts it everywhere the page says closed', () => {
  edit(w => {
    w.items.A.status = 'DONE'; w.items.A.attempts = [{ outcome: 'started', ts: now() }, { outcome: 'passed', ts: now() }];
    w.items.B.status = 'CANCELLED'; w.items.B.cancelReason = 'folded into A';
  });
  forge(['dashboard']);
  // the milestone row: 1 done of 1 that is still work, the bar full, the cancelled one named on hover
  assert.match(head('m1'), /<span class="mprog" title="1 cancelled, not counted"><span class="pbar"><i style="width:100%"><\/i><\/span><span class="mut num">1\/1 done<\/span><\/span>/);
  assert.match(head('m2'), /<span class="mprog"><span class="pbar"><i style="width:0%"><\/i><\/span><span class="mut num">0\/1 done<\/span><\/span>/);
  // the rail, the dock and Insights say "closed", so they count it, like the gate and the bars beside them
  assert.match(rail(), /2 of 3 tasks closed · 0 of 2 milestones approved/);
  assert.match(html(), /Plan <span class="k">2\/3<\/span><\/a>/);
  assert.match(page('insights'), /<dt>Whole project<\/dt><dd>2\/3 tasks · /);
  assert.match(page('insights'), /<div class="num pv" title="1 cancelled, not counted">1\/1<\/div>/);
});

test('Insights: "the last 7 days" is one window in both places (today and the six days before)', () => {
  const midnight = new Date(); midnight.setHours(0, 0, 0, 0);
  const inside = new Date(midnight.getTime() - 6 * 86400000 + 60000).toISOString();  // six days ago, just after midnight: counted
  const outside = new Date(midnight.getTime() - 6 * 86400000 - 60000).toISOString(); // a minute earlier: within 168 hours, not within the 7 days
  edit(w => {
    w.items.A.status = 'DONE'; w.items.A.attempts = [{ outcome: 'started', ts: inside }, { outcome: 'passed', ts: inside }];
    w.items.B.status = 'DONE'; w.items.B.attempts = [{ outcome: 'started', ts: outside }, { outcome: 'passed', ts: outside }];
  });
  forge(['dashboard']);
  const p = page('insights');
  assert.match(p, /<div class="actnum"><b class="num">1<\/b><span title="today and the six days before">in the last 7 days<br><span class="mut">1 the week before<\/span>/);
  assert.match(p, /<div title="today and the six days before"><div class="pk">LAST 7 DAYS<\/div><div class="pv">1 done /);
});

test('the page keeps your place: a task stays where it was, Plan opens at the work, the dock and the arrows cover nothing', () => {
  const h = html();
  // opening a task changes the list's width at once (no slide), and the script puts the row back where it was
  assert.doesNotMatch(h, /\.stage\{[^}]*transition/);
  assert.match(h, /function holdPlace\(el, y\)/);
  assert.match(h, /holdPlace\(el, seen \? y0 : null\);/);
  assert.match(h, /if \(seen\) holdPlace\(was, y0\);/);
  // Plan lands on the first milestone that is not approved yet
  assert.match(h, /if \(curPage === 'plan' && !arg && before !== curPage\) \{ landPlan\(\); return; \}/);
  assert.match(h, /s === 'awaiting' \|\| s === 'pending'/);
  // what scrolls behind the dock fades into the ground (painted from the window, like the ground itself) and is not seen below it
  const bg = h.match(/\.bg\{position:fixed;inset:0;z-index:-1;pointer-events:none;background:([^}]+)\}/)[1];
  assert.ok(h.includes(`.dockwrap::before{content:"";position:absolute;left:-14px;right:-14px;top:-64px;bottom:calc(-1 * var(--dockb,20px));z-index:-1;pointer-events:none;background:${bg};background-attachment:fixed;`), 'the fade is the ground');
  assert.match(h, /\.dockwrap\{position:sticky;bottom:var\(--dockb,20px\);z-index:20;margin-top:64px\}/); // room for the fade at the page's end
  // a box with more below fades at its bottom edge, where its arrow sits
  assert.match(h, /\.cut-down\{-webkit-mask:linear-gradient\(to bottom,#000 calc\(100% - 84px\),transparent calc\(100% - 14px\)\)/);
  assert.match(h, /el\.classList\.toggle\('cut-down', room >= 8\)/);
});
