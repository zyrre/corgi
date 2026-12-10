// Runs the Deploy mod under Node against the made-up world of fakes.mjs:
// Jenkins is the Jenkins mod's fake server with this world's jobs, GitLab is
// fake-glab.mjs (it answers reads alone, and logs every call), and `corgi`
// is a stand-in here that keeps the agent's record in memory and takes the
// `[deploy]` lines a tell would type (no test runs a real corgi, so none
// reaches an hc core). Stand-ins for `gpui-kit`, `gpui-base` and `herdr` keep
// each element's texts, children and handlers, so a test reads what the
// panel shows and clicks in it. The installer runs on scratch app homes.
// Nothing here asks a real GitLab, Jenkins, agent or app.
//
//   node herdr-app/mods/deploy/tests/test.mjs [part of a case's name]

import assert from 'node:assert/strict';
import { execFile, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { registerHooks } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startFakes, mr, merged, SHA, BRANCH, LOCAL_BRANCH, UNITS } from './fakes.mjs';

const MOD = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const MODS = path.dirname(MOD);

// Time the tests move: the mod and the made-up Jenkins both read Date.now.
let skew = 0;
const realNow = Date.now;
Date.now = () => realNow() + skew;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// --- the stand-in modules ------------------------------------------------------

const KEPT = new WeakMap();
const kept = (el) => (el && typeof el === 'object' ? KEPT.get(el) ?? el : el);

function element(kind, args = []) {
  const target = { kind, args, children: [], handlers: {}, id: null, calls: {} };
  const proxy = new Proxy({}, {
    get(_target, name) {
      if (typeof name !== 'string' || name === 'then') return undefined;
      return (...a) => {
        if (name === 'child') target.children.push(a[0]);
        else if (name === 'children') target.children.push(...a[0]);
        else if (name === 'when') {
          if (a[0]) assert.equal(a[1](proxy), proxy, 'a .when callback must return the element it was given');
        } else if (name === 'id') {
          assert.equal(typeof a[0], 'string');
          target.id = a[0];
        } else if (name === 'on_mouse_down' || name === 'on_mouse_up') target.handlers[`${name}:${a[0]}`] = a[1];
        else if (name.startsWith('on_')) target.handlers[name] = a[0];
        else if (name === 'hover') a[0](element('style'));
        else target.calls[name] = a;
        return proxy;
      };
    },
  });
  KEPT.set(proxy, target);
  return proxy;
}

let rendering = false;
const kit = {
  View: class View {},
  div: () => element('div'),
  svg: (file) => element('svg', [file]),
  v_flex: () => element('v_flex'),
  h_flex: () => element('h_flex'),
};

const run = (command, args, opts) => new Promise((resolve) => {
  execFile(command, args, { cwd: opts?.cwd, timeout: opts?.timeout ?? 30000, maxBuffer: 8 << 20 }, (error, stdout, stderr) => {
    resolve({ code: error ? (typeof error.code === 'number' ? error.code : 1) : 0, stdout: String(stdout), stderr: String(stderr || (error && !stderr ? error.message : '')) });
  });
});

// The agent's record as `corgi deploy` keeps it (src/commands/deploy.rs), in memory.
function fakeCorgi(w, args) {
  assert.equal(args[0], 'deploy', `only corgi deploy is run: ${args.join(' ')}`);
  const sub = args[1];
  const opt = (name) => { const i = args.indexOf(name); return i < 0 ? null : args[i + 1]; };
  const project = path.basename(opt('--project') ?? '');
  const key = (n) => `${project}:${n}`;
  const blank = (n) => ({ version: 1, project, mr: Number(n), folders: {}, services: {} });
  const now = Math.floor(Date.now() / 1000);
  if (sub === 'tell') {
    w.told.push({ terminal: opt('--terminal'), text: opt('--text') });
    if (w.draft) return { code: 1, stdout: '', stderr: `Error: ${opt('--terminal')}'s input box holds a draft someone is writing: nothing was typed. Send or clear the draft, then tell it again\n` };
    return { code: 0, stdout: `${JSON.stringify({ sent: true, terminal: opt('--terminal') })}\n`, stderr: '' };
  }
  if (sub === 'show') {
    let n = opt('--mr');
    if (!n) {
      const folder = opt('--folder');
      const hits = Object.values(w.records).filter((r) => r.project === project && r.folders[folder]).sort((a, b) => b.folders[folder] - a.folders[folder]);
      n = hits[0]?.mr ?? null;
      if (!n) return { code: 0, stdout: `${JSON.stringify({ project, mr: null })}\n`, stderr: '' };
    }
    const r = w.records[key(n)];
    return { code: 0, stdout: `${JSON.stringify({ ...(r ?? blank(n)), recorded: Boolean(r) })}\n`, stderr: '' };
  }
  if (sub === 'record' || sub === 'link') {
    const n = opt('--mr');
    const r = (w.records[key(n)] ??= blank(n));
    if (opt('--folder')) r.folders[opt('--folder')] = now;
    if (sub === 'record') {
      const step = { state: opt('--state'), summary: opt('--summary') ?? '', at: now, ...(opt('--build') ? { build: Number(opt('--build')) } : {}), ...(opt('--commit') ? { commit: opt('--commit') } : {}) };
      if (opt('--step') === 'dev-test') r.dev_test = step;
      else ((r.services[opt('--service')] ??= {})[opt('--step')] = step);
    }
    w.recorded.push(args.slice(1));
    return { code: 0, stdout: 'Recorded\n', stderr: '' };
  }
  throw new Error(`corgi deploy ${sub}: not a command the stand-in knows`);
}

// The app around the mod.
function world(fakes, overrides = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'deploy-mod-'));
  const w = {
    home,
    app: path.join(home, '.config', 'herdr-app'),
    pending: 0,
    waiter: null,
    opened: [],
    shared: {},
    props: null,
    layout: null,
    focus: 't3',
    agents: [{ address: 't3', status: 'working', app: 'claude-code' }],
    folder: path.join(home, 'w', 'weather-brisk-otter'),
    git: { branch: LOCAL_BRANCH, upstream: `claude/${BRANCH}`, head: SHA.head },
    records: {}, // corgi deploy's records, by project:mr
    recorded: [], // every record and link call, its arguments
    told: [], // every tell: { terminal, text }
    draft: false, // the agent's box holds a draft: a tell is refused
    execs: [],
    ...overrides,
  };
  fs.mkdirSync(w.folder, { recursive: true });
  fs.mkdirSync(path.join(w.app, 'jenkins'), { recursive: true });
  fs.mkdirSync(path.join(w.app, 'deploy'), { recursive: true });
  fs.writeFileSync(path.join(w.app, 'jenkins', 'settings.json'), JSON.stringify({ url: fakes.jenkins.url, user: 'jane', token: 'fake-token', folders: 'team-dev, team-prod' }));
  fs.writeFileSync(path.join(w.app, 'deploy', 'settings.json'), JSON.stringify({ workflows: fakes.workflows, ...(w.deploySettings ?? {}) }));
  const colors = new Proxy({}, { get: (_t, name) => (typeof name === 'string' ? `#${name}` : undefined) });
  w.api = {
    theme: () => colors,
    home: () => w.home,
    appHome: () => w.app,
    nextCommand: () => new Promise((resolve) => {
      w.pending -= 1;
      w.waiter = (command) => { w.pending += 1; resolve(command); };
    }),
    props: () => w.props,
    layout: () => w.layout,
    focused: () => (w.focus ? { space: 's1', tab: 'x', pane: 'p1', terminal: w.focus, shown: null, agent: null, cwd: w.folder } : null),
    agents: () => w.agents,
    panes: () => w.agents.map((a) => ({ pane: `p-${a.address}`, terminal: a.address, cwd: w.folder })),
    readTextFile: async (file) => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null),
    exec: async (command, args = [], opts = {}) => {
      w.execs.push([command, args, opts]);
      if (command === 'corgi' || command.endsWith('/corgi')) return fakeCorgi(w, args);
      if (command === 'sh' && String(args[1]).includes('git rev-parse --show-toplevel')) {
        assert.equal(opts.cwd, w.folder);
        const g = w.git;
        return { code: 0, stdout: `top=${w.folder}\ncommon=${path.join(w.home, 'w', 'weather', '.git')}\nbranch=${g.branch}\nhead=${g.head}\nupstream=${g.upstream ?? '@{u}'}\n`, stderr: '' };
      }
      if (command === 'chmod') return { code: 0, stdout: '', stderr: '' };
      return run(command, args, opts);
    },
  };
  return w;
}

const sources = {
  'gpui-kit': 'const k = globalThis.__kit; export const View = k.View, div = k.div, svg = k.svg;',
  'gpui-base': 'const k = globalThis.__kit; export const v_flex = k.v_flex, h_flex = k.h_flex;',
  herdr: ['theme', 'home', 'appHome', 'nextCommand', 'props', 'layout', 'focused', 'agents', 'panes', 'readTextFile', 'exec']
    .map((name) => `export const ${name} = (...a) => globalThis.__world.api.${name}(...a);`).join('\n')
    + '\nexport const writeTextFile = async () => { throw new Error("the Deploy mod writes no files"); };',
  'fs/promises': 'export const mkdir = async () => { throw new Error("the Deploy mod makes no folders"); };',
};
globalThis.__kit = kit;
registerHooks({
  resolve(specifier, context, next) {
    if (specifier in sources) return { url: `stand-in:${specifier}`, shortCircuit: true };
    return next(specifier, context);
  },
  load(url, context, next) {
    if (url.startsWith('stand-in:')) return { format: 'module', source: sources[url.slice(9)], shortCircuit: true };
    return next(url, url.includes('/mods/deploy/') && url.split('?')[0].endsWith('.js') ? { ...context, format: 'module' } : context);
  },
});
registerHooks({
  resolve(specifier, context, next) {
    const resolved = next(specifier, context);
    const parent = context.parentURL ? new URL(context.parentURL) : null;
    if (!parent?.pathname.includes('/mods/deploy/') || !parent.search || !specifier.startsWith('.')) return resolved;
    const url = new URL(resolved.url);
    url.search = parent.search;
    return { ...resolved, url: url.href };
  },
});

const M = await import(new URL('../model.js', import.meta.url));

let copies = 0;
async function start(w) {
  globalThis.__world = w;
  const module = `copy-${copies++}`;
  const main = await import(new URL(`../main.js?module=${module}`, import.meta.url));
  const { store } = await import(new URL(`../sources.js?module=${module}`, import.meta.url));
  const inflight = () => [...store.entries.values()].filter((e) => e.busy).length;
  const cx = {
    timers: [],
    notify() {},
    spawn(task) {
      w.pending += 1;
      Promise.resolve().then(() => task(cx)).catch((error) => { w.failed = error; }).finally(() => { w.pending -= 1; });
    },
    timer: { every: (ms, tick) => cx.timers.push({ ms, tick }) },
    stop_propagation() {},
    open_url: (url) => w.opened.push(url),
  };
  const view = new main.default();
  view.init(null, cx);
  const settle = async () => {
    do await sleep(3); while (w.pending > 0 || inflight() > 0);
    if (w.failed) throw w.failed;
  };
  await settle();
  const render = () => {
    globalThis.__world = w;
    rendering = true;
    try { return view.render(cx); } finally { rendering = false; }
  };
  const mod = {
    view, cx, store, settle, render,
    tick: async () => {
      globalThis.__world = w;
      for (const timer of cx.timers) timer.tick(cx);
      await settle();
    },
    // Ticks, `ms` of time moved on between them, until `ok()` holds.
    until: async (ok, what, { ms = 0, tries = 40 } = {}) => {
      for (let i = 0; i < tries; i++) {
        await mod.tick();
        if (ok()) return;
        skew += ms;
      }
      assert.fail(`never: ${what}\n${mod.texts().join(' | ')}`);
    },
    click: async (id) => {
      mod.press(id);
      await settle();
    },
    press: (id) => {
      const el = byId(render(), id);
      assert.ok(el, `nothing with the id ${id}; there is ${ids(render(), 'dp-').join(', ')}`);
      assert.ok(el.handlers.on_click, `${id} takes no click`);
      el.handlers.on_click({}, cx);
    },
    send: async (command) => { w.waiter(command); await settle(); },
    texts: () => texts(render()),
    says: (text) => mod.texts().some((line) => line.includes(text)),
    has: (id) => Boolean(byId(render(), id)),
    // What a unit's row shows, as one line.
    row: (unit) => texts(byId(render(), `dp-unit-${unit}`) ?? element('none')).join(' | '),
  };
  return mod;
}

function walk(el, visit) {
  const node = kept(el);
  if (node === null || typeof node !== 'object') return;
  visit(node);
  for (const child of node.children ?? []) walk(child, visit);
}
function texts(el) {
  const out = [];
  const collect = (el) => {
    const node = kept(el);
    if (typeof node === 'string') out.push(node);
    else if (node && typeof node === 'object' && 'frames' in node.calls) return;
    else if (node && typeof node === 'object') for (const child of node.children ?? []) collect(child);
  };
  collect(el);
  return out;
}
function byId(root, id) {
  let found = null;
  walk(root, (node) => { if (node.id === id) found ??= node; });
  return found;
}
function ids(root, prefix) {
  const out = [];
  walk(root, (node) => { if (typeof node.id === 'string' && node.id.startsWith(prefix)) out.push(node.id); });
  return out;
}
// Whether an element (by id) pulses: it waits for the person.
const pulses = (mod, id) => 'loop' in (byId(mod.render(), id)?.calls ?? {});
const disabled = (mod, id) => !byId(mod.render(), id)?.handlers.on_click;

// --- the cases --------------------------------------------------------------------

const cases = [];
const test = (name, fn) => cases.push({ name, fn });

// A fresh world with its fakes, and the mod started in it.
async function setup(overrides = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'deploy-fakes-'));
  const fakes = await startFakes({ dir, clock: Date.now, queueMs: 200 });
  const w = world(fakes, overrides);
  const mod = await start(w);
  const done = async () => {
    await fakes.jenkins.close();
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(w.home, { recursive: true, force: true });
    // GitLab is only ever read.
    const refused = fakes.calls().filter((c) => c.refused);
    assert.deepEqual(refused, [], 'no write ever reached the fake GitLab');
  };
  return { fakes, w, mod, done };
}

// The POSTs Jenkins got, as `path` (all of them answered by jane with the crumb).
const posts = (fakes) => fakes.jenkins.requests.filter((r) => r.method === 'POST').map((r) => {
  assert.equal(r.user, 'jane');
  assert.equal(r.crumb, 'fake-crumb-1');
  return r.path;
});

test('the workflow file: what it must name, its defaults, and a file that is not JSON', () => {
  assert.match(M.parseWorkflow('{', 'x').error, /x\.json is not JSON/);
  assert.match(M.parseWorkflow('{}', 'x').error, /lacks gitlab\.project, jenkins\.dev\.folder, jenkins\.prod\.folder, services\.affected/);
  const { wf } = M.parseWorkflow(JSON.stringify({ gitlab: { project: 'a/b' }, jenkins: { dev: { folder: 'd' }, prod: { folder: 'p' } }, services: { affected: 'list-them' } }), 'b');
  assert.deepEqual(wf.gitlab.glab, ['glab']);
  assert.equal(wf.jenkins.repo, 'a/b');
  assert.equal(wf.jenkins.dev.branchParameter, 'gitBranch');
  assert.deepEqual(wf.services.affected, ['list-them']);
  assert.equal(wf.services.job, '{service}');
});

test('the units: a service with several jobs gives one each, in the workflow\'s order, the rest where * is', () => {
  const { wf } = M.parseWorkflow(JSON.stringify({ gitlab: { project: 'a/b' }, jenkins: { dev: { folder: 'd' }, prod: { folder: 'p' } }, services: { affected: ['x'], job: '{service}_master', units: { alarm: { 'alarm-notify': 'alarm-notify_master', 'alarm-query': 'alarm-query_master' } } },
    order: [{ service: 'scheduler', why: 'migrations' }, 'alarm-notify', '*', { service: 'api', why: 'last' }] }), 'b');
  const services = M.parseAffected('api\tpkg/export\n# a comment\n\nworker\nscheduler\tmigration\nalarm\tinternal/alarm\napi\tagain\n');
  assert.deepEqual(services.map((s) => s.service), ['api', 'worker', 'scheduler', 'alarm']);
  const units = M.ordered(wf, M.unitsOf(wf, services));
  assert.deepEqual(units.map((u) => [u.unit, u.job]), [['scheduler', 'scheduler_master'], ['alarm-notify', 'alarm-notify_master'], ['alarm-query', 'alarm-query_master'], ['worker', 'worker_master'], ['api', 'api_master']]);
  assert.equal(units[0].orderWhy, 'migrations');
  assert.equal(units[2].why, 'internal/alarm', 'a unit keeps its service\'s reason');
});

test('a build\'s commit is the project\'s of its git data, not the pipeline library\'s', () => {
  const build = { actions: [{}, { remoteUrls: ['ssh://git@git.example.com:7999/tools/library.git'], lastBuiltRevision: { SHA1: 'aaa' } }, { remoteUrls: ['ssh://git@git.example.com:7999/team/weather.git'], lastBuiltRevision: { SHA1: 'bbb' } }] };
  assert.equal(M.revisionOf(build, 'team/weather'), 'bbb');
  assert.equal(M.revisionOf(build, 'team/other'), null, 'two checkouts, none the project\'s: unknown');
  assert.equal(M.revisionOf({ actions: [{ lastBuiltRevision: { SHA1: 'ccc' } }] }, 'team/weather'), 'ccc', 'one checkout: it');
});

test('the prompt: one [deploy] line naming the merge request, the build, the watchers and how to record', () => {
  const { wf } = M.parseWorkflow(JSON.stringify({ gitlab: { project: 'a/b' }, jenkins: { dev: { folder: 'd' }, prod: { folder: 'team-prod', input: 'Release Notes', stages: ['Build', 'Release Notes', 'Deploy to PROD'] } }, services: { affected: ['x'] }, watch: { during: 'errors of {service}', after: 'compare {unit} with yesterday' } }), 'b');
  const text = M.promptFor({ wf, mr: merged(), unit: { unit: 'api', service: 'api' }, job: 'api_master', build: 13, url: 'http://j/job/team-prod/job/api_master/13/', root: '/w/weather' });
  assert.ok(text.startsWith('[deploy] The prod deploy of api started for !41 "Exports: add the region column"'), text);
  assert.ok(!text.includes('\n'), 'one line');
  for (const part of [`merged as ${SHA.squash.slice(0, 7)}`, 'team-prod/api_master #13', 'http://j/job/team-prod/job/api_master/13/', 'errors of api', 'compare api with yesterday', 'Build → Release Notes → Deploy to PROD', '"Release Notes" step',
    'corgi deploy record --project /w/weather --mr 41 --service api --step watch --state watching', '--step verify --state verifying|ok|unconfirmed|regressions', '--step dev-test --state testing|passed|failed --commit']) {
    assert.ok(text.includes(part), `the prompt names ${part}: ${text}`);
  }
});

test('the jenkins/ files are the Jenkins mod\'s own, byte for byte', () => {
  for (const file of ['api.js', 'util.js']) {
    assert.equal(fs.readFileSync(path.join(MOD, 'jenkins', file), 'utf8'), fs.readFileSync(path.join(MODS, 'jenkins', file), 'utf8'), `jenkins/${file} differs from mods/jenkins/${file}: copy it again`);
  }
});

test('with no agent in focus it says so; it follows the focused agent and keeps it while focus is on a shell or the panel', async () => {
  const { w, mod, done } = await setup({ focus: null });
  await mod.tick();
  assert.ok(mod.says('No agent in focus'));
  w.focus = 't3';
  await mod.until(() => mod.has('dp-mr'), 'the merge request shows');
  w.focus = 't9'; // a shell: not an agent
  await mod.tick();
  assert.ok(mod.has('dp-mr'), 'still the agent it followed');
  await done();
});

test('no merge request for the branch: the line says so, with how an agent ties one; a link finds it', async () => {
  const { fakes, w, mod, done } = await setup();
  fakes.setMrs([]);
  await mod.until(() => mod.says('No merge request found'), 'no merge request');
  assert.ok(mod.says(`No merge request for ${BRANCH}`), mod.texts().join(' | '));
  assert.ok(mod.says('corgi deploy link --mr <n>'));
  // The agent made it from another branch and tied its folder to it.
  fakes.setMrs([mr({ sourceBranch: 'elsewhere' })]);
  fakeCorgi(w, ['deploy', 'link', '--project', path.join(w.home, 'w', 'weather'), '--mr', '41', '--folder', w.folder]);
  mod.store.forget('');
  await mod.until(() => mod.has('dp-mr'), 'the linked merge request');
  assert.ok(mod.says('Exports: add the region column'));
  await done();
});

test('an open merge request: not approved, its pipeline, dev not deployed, not tested, and prod after the merge', async () => {
  const { fakes, mod, done } = await setup();
  await mod.until(() => mod.texts().filter((x) => x === 'NOT ON DEV').length === 4, 'the units, dev read');
  assert.ok(mod.says('!41 waits for approval'));
  assert.ok(mod.says('OPEN') && mod.says('NOT APPROVED') && mod.says('PIPELINE PASSED'));
  assert.deepEqual(['dp-road-mr', 'dp-road-dev', 'dp-road-prod', 'dp-road-verify'].map((id) => mod.has(id)), [true, true, true, true]);
  for (const unit of UNITS) assert.ok(texts(byId(mod.render(), `dp-dev-${unit}`)).includes('NOT ON DEV'), unit);
  // A dev job that cannot be read is said to be unknown, never "not on dev".
  fakes.jenkins.fail({ mode: 'status', status: 503, path: 'team-dev/job/api_master' });
  mod.store.forget('dev:');
  await mod.until(() => texts(byId(mod.render(), 'dp-dev-api')).includes('UNKNOWN'), 'the dev read failed');
  assert.ok(!texts(byId(mod.render(), 'dp-dev-api')).includes('NOT ON DEV'));
  fakes.jenkins.recover();
  assert.ok(mod.says('Not tested yet'));
  // Prod: in the workflow's order, each with Start deploy, which waits for the merge.
  assert.deepEqual(ids(mod.render(), 'dp-unit-').filter((id) => !id.endsWith('-phase')).map((id) => id.slice(8)), ['scheduler', 'alarm-notify', 'alarm-query', 'api']);
  assert.ok(mod.row('scheduler').includes('AFTER MERGE'));
  assert.ok(mod.row('scheduler').includes('applies the database migrations the others need'));
  assert.ok(disabled(mod, 'dp-start-scheduler'), 'Start deploy waits for the merge');
  assert.deepEqual(posts(fakes), []);
  await done();
});

test('approved: the line says it is your turn to merge', async () => {
  const { fakes, mod, done } = await setup();
  fakes.setMrs([mr({ approved: true, approvedBy: { nodes: [{ username: 'sam', name: 'Sam Roe' }] } })]);
  await mod.until(() => mod.says('APPROVED · sam'), 'approved');
  assert.ok(mod.says('!41 approved: merge it to deploy'));
  assert.ok(mod.says('YOUR TURN'));
  await done();
});

test('dev: an older commit, the head, a test that passed with its lines, a failed one, and one of an older commit', async () => {
  const { fakes, w, mod, done } = await setup();
  await mod.until(() => mod.has('dp-dev-api'), 'dev rows');
  for (const unit of UNITS) fakes.jenkins.run(['team-dev', `${unit}_master`], { branch: BRANCH, sha: SHA.older, ms: 1 });
  skew += 60_000;
  await mod.until(() => mod.texts().filter((x) => x === 'OLDER').length === 4, 'every unit at an older commit');
  for (const unit of UNITS) fakes.jenkins.run(['team-dev', `${unit}_master`], { branch: BRANCH, sha: SHA.head, ms: 1 });
  skew += 60_000;
  await mod.until(() => mod.texts().filter((x) => x === 'CURRENT').length === 4, 'every unit at the head');
  const root = path.join(w.home, 'w', 'weather');
  fakeCorgi(w, ['deploy', 'record', '--project', root, '--mr', '41', '--step', 'dev-test', '--state', 'passed', '--commit', SHA.head, '--summary', 'Exports for 3 regions have the column.\nNo new errors on dev in 20 min.']);
  await mod.until(() => mod.says('Test passed'), 'test passed', { ms: 6000 });
  assert.ok(mod.says('Exports for 3 regions have the column.') && mod.says('No new errors on dev in 20 min.'));
  assert.ok(mod.says('TESTED'));
  fakeCorgi(w, ['deploy', 'record', '--project', root, '--mr', '41', '--step', 'dev-test', '--state', 'failed', '--commit', SHA.head, '--summary', 'The region column is empty for alarms.']);
  await mod.until(() => mod.says('Test failed'), 'test failed', { ms: 6000 });
  assert.ok(mod.says('TEST FAILED'));
  assert.ok(mod.says(`Dev test failed on ${SHA.head.slice(0, 7)}`), 'the line on top says it');
  fakeCorgi(w, ['deploy', 'record', '--project', root, '--mr', '41', '--step', 'dev-test', '--state', 'passed', '--commit', SHA.older, '--summary', 'Passed.']);
  await mod.until(() => mod.says('STALE'), 'stale', { ms: 6000 });
  // Another branch deployed since.
  fakes.jenkins.run(['team-dev', 'api_master'], { branch: 'other-work', sha: SHA.other, ms: 1 });
  skew += 60_000;
  await mod.until(() => texts(byId(mod.render(), 'dp-dev-api')).includes('REPLACED'), 'replaced');
  await done();
});

test('merged: Start deploy builds the prod job, tells the agent once, shows it at once; Approve at the input; the agent\'s verdict shows', async () => {
  const { fakes, w, mod, done } = await setup();
  fakes.setMrs([merged()]);
  fakes.jenkins.setHead('master', SHA.squash);
  await mod.until(() => mod.row('scheduler').includes('READY'), 'ready');
  assert.ok(mod.says('4 services to deploy: scheduler next'));
  assert.ok(pulses(mod, 'dp-start-scheduler'), 'the first to deploy pulses');
  assert.ok(!pulses(mod, 'dp-start-api'));
  assert.ok(mod.row('api').includes('after the ones above'));
  mod.press('dp-start-scheduler');
  assert.ok(byId(mod.render(), 'dp-start-scheduler').children.some((c) => 'frames' in (kept(c).calls ?? {})), 'the button spins at once');
  await mod.settle();
  assert.deepEqual(posts(fakes), ['/job/team-prod/job/scheduler_master/build']);
  assert.equal(w.told.length, 1, 'exactly one [deploy] line');
  assert.equal(w.told[0].terminal, 't3');
  assert.ok(w.told[0].text.startsWith('[deploy] The prod deploy of scheduler started for !41'), w.told[0].text);
  assert.ok(w.told[0].text.includes('team-prod/scheduler_master #13'));
  const steps = w.records[`weather:41`].services.scheduler;
  assert.deepEqual([steps.deploy.state, steps.deploy.build], ['told', 13]);
  assert.ok(mod.says('Started team-prod/scheduler_master #13 and told the agent (t3)'));
  assert.ok(/QUEUED|DEPLOYING/.test(mod.row('scheduler')), mod.row('scheduler'));
  assert.ok(mod.row('scheduler').includes('Agent told'));
  // The build runs its stages, then waits at Release Notes for the person.
  await mod.until(() => mod.has('dp-approve-scheduler'), 'the input', { ms: 4000 });
  assert.ok(mod.row('scheduler').includes('WAITS FOR YOU'));
  assert.ok(mod.says('scheduler waits for your approval'));
  assert.ok(mod.row('scheduler').includes('Release Notes: your answer'));
  assert.ok(mod.row('scheduler').includes('Proceeding will generate release notes and auto deploy to production.'));
  assert.ok(pulses(mod, 'dp-approve-scheduler'));
  // The agent starts its watchers.
  const root = path.join(w.home, 'w', 'weather');
  fakeCorgi(w, ['deploy', 'record', '--project', root, '--mr', '41', '--service', 'scheduler', '--step', 'watch', '--state', 'watching', '--summary', 'Loki errors of scheduler, pod restarts']);
  await mod.until(() => mod.row('scheduler').includes('Watching: Loki errors of scheduler, pod restarts'), 'watching', { ms: 6000 });
  await mod.click('dp-approve-scheduler');
  const id = posts(fakes).at(-1);
  assert.match(id, /^\/job\/team-prod\/job\/scheduler_master\/13\/input\/[0-9A-F][0-9a-f]{31}\/proceedEmpty$/);
  await mod.until(() => mod.row('scheduler').includes('TO PROD'), 'deploying to prod', { ms: 2000 });
  assert.ok(mod.says('Deploying scheduler to prod'));
  await mod.until(() => mod.row('scheduler').includes('VERIFYING'), 'done; the agent checks', { ms: 10_000 });
  assert.ok(mod.says('Done: waiting for the agent\'s check'));
  await mod.until(() => mod.row('scheduler').includes('took'), 'the stages as they ended', { ms: 1000 });
  assert.ok(!mod.row('scheduler').includes('Deploy to PROD ·'), 'no stage runs any more');
  assert.ok(mod.says('Agent verifying scheduler'));
  fakeCorgi(w, ['deploy', 'record', '--project', root, '--mr', '41', '--service', 'scheduler', '--step', 'verify', '--state', 'ok', '--summary', 'No new errors in 30 min; migration 0044 applied.\nExports show the region column.']);
  await mod.until(() => mod.row('scheduler').includes('VERIFIED'), 'verified', { ms: 6000 });
  assert.ok(mod.row('scheduler').includes('Exports show the region column.'));
  assert.ok(mod.says('alarm-notify') && mod.says('3 services to deploy: alarm-notify next'));
  fakeCorgi(w, ['deploy', 'record', '--project', root, '--mr', '41', '--service', 'scheduler', '--step', 'verify', '--state', 'regressions', '--summary', 'Error rate of scheduler doubled since the deploy.']);
  await mod.until(() => mod.row('scheduler').includes('REGRESSIONS'), 'regressions', { ms: 6000 });
  assert.ok(mod.says('Regressions found in scheduler'));
  assert.equal(w.told.length, 1, 'still one [deploy] line');
  await done();
});

test('Reject asks first, then aborts the build at its input; prod stays; Deploy again offers another try', async () => {
  const { fakes, mod, done } = await setup();
  fakes.setMrs([merged()]);
  fakes.jenkins.setHead('master', SHA.squash);
  await mod.until(() => mod.row('api').includes('READY'), 'ready');
  await mod.click('dp-start-api');
  await mod.until(() => mod.has('dp-reject-api'), 'the input', { ms: 4000 });
  const before = posts(fakes).length;
  await mod.click('dp-reject-api');
  assert.ok(mod.says('Reject api #16? Jenkins ends the build as aborted at its input, and nothing goes to prod.'));
  assert.equal(posts(fakes).length, before, 'nothing yet');
  await mod.click('dp-reject-no');
  assert.ok(!mod.has('dp-confirm'));
  await mod.click('dp-reject-api');
  await mod.click('dp-reject-yes');
  assert.match(posts(fakes).at(-1), /^\/job\/team-prod\/job\/api_master\/16\/input\/[0-9A-F][0-9a-f]{31}\/abort$/);
  await mod.until(() => mod.row('api').includes('REJECTED'), 'rejected', { ms: 2000 });
  assert.ok(mod.says('api: prod deploy rejected'));
  assert.ok(mod.has('dp-start-api') && mod.texts().includes('Deploy again'));
  await done();
});

test('a draft in the agent\'s box: the deploy starts, the line is not typed, and Tell again types it once the box is clear', async () => {
  const { fakes, w, mod, done } = await setup({ draft: true });
  fakes.setMrs([merged()]);
  fakes.jenkins.setHead('master', SHA.squash);
  await mod.until(() => mod.row('scheduler').includes('READY'), 'ready');
  await mod.click('dp-start-scheduler');
  assert.deepEqual(posts(fakes), ['/job/team-prod/job/scheduler_master/build']);
  assert.ok(mod.says('but the agent was not told: t3\'s input box holds a draft'), mod.texts().join(' | '));
  assert.equal(w.records['weather:41'].services.scheduler.deploy.state, 'started');
  w.draft = false;
  await mod.click('dp-retell');
  assert.equal(w.told.length, 2);
  assert.equal(w.told[1].text, w.told[0].text);
  assert.equal(w.records['weather:41'].services.scheduler.deploy.state, 'told');
  assert.deepEqual(posts(fakes), ['/job/team-prod/job/scheduler_master/build'], 'built once');
  await done();
});

test('read only: everything shows, and Start deploy, Approve and Reject do nothing', async () => {
  const { fakes, w, mod, done } = await setup({ deploySettings: { readOnly: true } });
  fakes.setMrs([merged()]);
  fakes.jenkins.setHead('master', SHA.squash);
  fakes.jenkins.run(['team-prod', 'api_master'], { paused: 'Release Notes', ms: 1000 });
  skew += 30_000;
  await mod.until(() => mod.row('scheduler').includes('READY') && mod.has('dp-approve-api'), 'ready, and api at its input');
  assert.ok(mod.says('READ ONLY'));
  for (const id of ['dp-start-scheduler', 'dp-approve-api', 'dp-reject-api']) assert.ok(disabled(mod, id), `${id} takes no click`);
  mod.view.start(mod.view.state(true), mod.view.state(true).rows[0], mod.cx);
  await mod.settle();
  assert.deepEqual(posts(fakes), [], 'nothing was built or answered');
  assert.equal(w.told.length, 0);
  assert.ok(mod.row('api').includes('NOT FROM HERE'), 'a build started elsewhere is marked');
  await done();
});

test('a unit prod already runs the change shows IN PROD, with nothing to start', async () => {
  const { fakes, mod, done } = await setup();
  fakes.setMrs([merged()]);
  fakes.jenkins.run(['team-prod', 'api_master'], { sha: SHA.squash, ms: 1 });
  skew += 60_000;
  await mod.until(() => mod.row('api').includes('IN PROD'), 'in prod');
  assert.ok(!mod.has('dp-start-api'));
  assert.ok(mod.row('api').includes(`prod runs ${SHA.squash.slice(0, 7)}, which has the change`));
  assert.ok(mod.row('scheduler').includes('READY'));
  await done();
});

// --- install.sh -----------------------------------------------------------------

const STOCK_TABS = `import { View, div, svg, image } from "gpui-kit";
import { h_flex } from "gpui-base";
import { spaces, panes, run, openOverlay, theme, window, shared, layout, settings } from "herdr";

function find(node, id) {
  if (node?.id === id) return node;
  for (const child of node?.children ?? []) {
    const found = find(child, id);
    if (found) return found;
  }
  return null;
}

export default class Tabs extends View {
  syncPanel(space, panel, body, enabled) {
    if (!space || !panel) return;
    this.enabled = enabled;
  }

  render() {
    const t = theme();
    const space = spaces().find(p => p.active);
    const stop = (_e, cx) => cx.stop_propagation();
    const button = (id, label, action) => div().id(id).size(26).on_mouse_down("left", stop).on_click(action).child(label);
    const root = layout(), w = window();
    const panel = find(root, "panel"), body = find(root, "panel-body");
    const enabled = shared("workspace.panels") ?? ["files", "changes"];
    this.syncPanel(space, panel, body, enabled);
    const panelButton = (id, label, icon) => h_flex().id(\`panel-\${id}\`).child(svg(icon).size(14)).child(label);
    return h_flex().size_full()
      .when(enabled.includes("files"), el => el.child(panelButton("files", "Files", "mods/files/file.svg")))
      .when(w?.buttons, el => el.child(button("minimize", svg("mods/tabs/win-min.svg").size(16), () => run("window.minimize"))));
  }
}
`;

function appHome() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'deploy-install-'));
  const app = path.join(home, 'app');
  fs.mkdirSync(path.join(app, 'mods', 'tabs'), { recursive: true });
  fs.mkdirSync(path.join(app, 'layouts'));
  fs.writeFileSync(path.join(app, 'mods', 'tabs', 'main.js'), STOCK_TABS);
  fs.writeFileSync(path.join(app, 'mods', 'tabs', 'mod.json'), '{ "place": "none" }\n');
  fs.writeFileSync(path.join(app, 'installed.json'), JSON.stringify({ tabs: '1', files: '1', 'layout:main': '1' }));
  const layout = { id: 'root', type: 'row', children: [
    { id: 'work', type: 'column', children: [
      { id: 'tabs', type: 'block', size: { px: 30 }, content: { mod: 'tabs' } },
      { id: 'work-body', type: 'row', children: [{ id: 'main', type: 'block', content: { tab: 'active' } },
        { id: 'panel', type: 'column', hidden: true, size: { px: 368 }, children: [
          { id: 'panel-body', type: 'stack', active: 'files', children: [
            { id: 'files', type: 'block', content: { mod: 'files' } }, { id: 'changes', type: 'block', content: { mod: 'changes' } }] }] }] }] }],
    cloned_from: { name: 'main', version: '0.1.15' } };
  fs.writeFileSync(path.join(app, 'layouts', 'mine.json'), `${JSON.stringify(layout, null, 2)}\n`);
  fs.writeFileSync(path.join(app, 'shared.json'), JSON.stringify({ layout: 'mine' }));
  const checker = path.join(home, 'herdr-app');
  fs.writeFileSync(checker, '#!/bin/sh\necho "$@" >> "$0.log"\n: > "$2/jsconfig.json"\n', { mode: 0o755 });
  const runIn = (...args) => {
    const r = spawnSync('sh', [path.join(MOD, 'install.sh'), ...args, '--home', app], { env: { ...process.env, HERDR_APP_BIN: checker, HERDR_APP_HOME: '' }, encoding: 'utf8' });
    return { code: r.status, out: `${r.stdout}${r.stderr}` };
  };
  return {
    home, app, checker, run: runIn,
    read: () => JSON.parse(fs.readFileSync(path.join(app, 'layouts', 'mine.json'), 'utf8')),
    main: (b) => fs.readFileSync(path.join(app, 'mods', b, 'main.js'), 'utf8'),
    mods: () => fs.readdirSync(path.join(app, 'mods')).sort(),
  };
}
const find = (node, id) => (node?.id === id ? node : (node?.children ?? []).map((c) => find(c, id)).find(Boolean) ?? null);

test('install.sh puts the mod\'s own files in an app home, checked first, without its tests; --uninstall takes them out', () => {
  const h = appHome();
  const target = path.join(h.app, 'mods', 'deploy');
  let r = h.run();
  assert.equal(r.code, 0, r.out);
  assert.deepEqual(fs.readdirSync(target).sort(), ['icons', 'jenkins', 'main.js', 'mod.json', 'model.js', 'sources.js', 'ui.js']);
  assert.deepEqual(fs.readdirSync(path.join(target, 'jenkins')).sort(), ['api.js', 'util.js']);
  assert.equal(fs.readdirSync(path.join(target, 'icons')).length, fs.readdirSync(path.join(MOD, 'icons')).length);
  assert.ok(fs.readFileSync(`${h.checker}.log`, 'utf8').startsWith('check '));
  assert.deepEqual(find(h.read(), 'tabs').content, { mod: 'tabs' }, 'no --panel: no layout changes');
  r = h.run();
  assert.match(r.out, /up to date/);
  r = h.run('--uninstall');
  assert.equal(r.code, 0, r.out);
  assert.ok(!fs.existsSync(target));
  fs.mkdirSync(target);
  fs.writeFileSync(path.join(target, 'main.js'), '// somebody else\'s\n');
  assert.notEqual(h.run().code, 0, 'another mod of the name is left alone');
  fs.rmSync(h.home, { recursive: true });
});

test('install.sh --panel right: a Deploy panel in the right-hand stack and a Deploy button in a copy of Herdr\'s tab bar; --panel off puts it back', () => {
  const h = appHome();
  const before = h.read();
  let r = h.run('--panel', 'right');
  assert.equal(r.code, 0, r.out);
  const stack = find(h.read(), 'panel-body');
  assert.deepEqual(stack.children.at(-1), { id: 'deploy-panel', type: 'block', content: { mod: 'deploy', props: { panel: true } } });
  assert.equal(find(h.read(), 'tabs').content.mod, 'tabs-deploy');
  const clone = h.main('tabs-deploy');
  assert.ok(clone.includes('panelButton("deploy-panel", "Deploy", "mods/deploy/icons/rocket.svg")'));
  assert.ok(clone.includes('"deploy-panel"'));
  assert.equal(h.main('tabs'), STOCK_TABS, 'Herdr\'s own is never changed');
  r = h.run('--panel', 'off');
  assert.equal(r.code, 0, r.out);
  assert.deepEqual(h.read(), before);
  fs.rmSync(h.home, { recursive: true });
});

// --- running them ------------------------------------------------------------------

const only = process.argv[2];
let failed = 0, ran = 0;
for (const c of cases) {
  if (only && !c.name.includes(only)) continue;
  ran += 1;
  skew = 0;
  try {
    await c.fn();
    console.log(`ok    ${c.name}`);
  } catch (error) {
    failed += 1;
    console.log(`FAIL  ${c.name}\n${error?.stack ?? error}`);
  }
}
console.log(failed ? `${failed} of ${ran} failed` : `all ${ran} passed`);
process.exit(failed ? 1 : 0);
