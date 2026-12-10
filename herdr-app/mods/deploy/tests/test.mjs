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
import { startFakes, mr, merged, mainAfterMerge, NEXT, REVERT, SHA, BRANCH, LOCAL_BRANCH, UNITS } from './fakes.mjs';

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
  ScrollHandle: { new: () => ({ scroll_to_item() {} }) },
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
  const all = (name) => args.flatMap((a, i) => (a === name ? [args[i + 1]] : []));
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
      if (opt('--step') === 'order') {
        const units = all('--order').map((o) => { const [unit, ...why] = o.split('='); return { unit: unit.trim(), why: why.join('=').trim() }; });
        assert.ok(opt('--state') !== 'recorded' || units.length, 'a recorded order names its units');
        Object.assign(step, { units, manual: all('--manual') });
        // As corgi does: asked again or under way, the last order stays.
        if (step.state !== 'recorded' && r.order?.units?.length) Object.assign(step, { units: r.order.units, manual: r.order.manual, commit: r.order.commit });
        r.order = step;
      } else if (opt('--step') === 'dev-test') r.dev_test = step;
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
  'gpui-base': 'const k = globalThis.__kit; export const v_flex = k.v_flex, h_flex = k.h_flex, ScrollHandle = k.ScrollHandle;',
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
// Ready to deploy, and every row's prod checked.
const ready = (mod) => mod.says('READY TO DEPLOY') && !mod.says('CHECKING PROD');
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

// The agent records !41's deploy order (the units first to last, `unit=why`).
const ORDER = ['scheduler=applies migration 0044, which the others read', 'alarm-notify=writes what alarm-query reads', 'alarm-query=after notify', 'api=last: it serves the exports'];
function recordOrder(w, order = ORDER, more = []) {
  fakeCorgi(w, ['deploy', 'record', '--project', path.join(w.home, 'w', 'weather'), '--mr', '41', '--step', 'order', '--state', 'recorded', '--commit', SHA.head,
    ...order.flatMap((o) => ['--order', o]), '--summary', 'Migrations first; api last.', ...more]);
}

// Everything a deploy waits for: merged, main's newest commit holds the
// change with a green pipeline, approved (merged() is), tested on dev.
function makeReady(fakes, w, { pipeline = 'success', more = [] } = {}) {
  fakes.setMrs([merged()]);
  fakes.patch(mainAfterMerge(pipeline, more));
  fakes.jenkins.setHead('master', SHA.squash);
  fakeCorgi(w, ['deploy', 'record', '--project', path.join(w.home, 'w', 'weather'), '--mr', '41', '--step', 'dev-test', '--state', 'passed', '--commit', SHA.head, '--summary', 'Exports carry the column on dev.']);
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

test('the units: a service with several jobs gives one each; the order is the agent\'s, the rest marked left out', () => {
  const { wf } = M.parseWorkflow(JSON.stringify({ gitlab: { project: 'a/b' }, jenkins: { dev: { folder: 'd' }, prod: { folder: 'p' } }, services: { affected: ['x'], job: '{service}_master', units: { alarm: { 'alarm-notify': 'alarm-notify_master', 'alarm-query': 'alarm-query_master' } } },
    order: [{ service: 'scheduler', why: 'migrations' }, '*'], orderHints: ['api serves the rest'] }), 'b');
  assert.deepEqual(wf.orderHints, ['api serves the rest', 'scheduler: migrations'], 'an older file\'s order rules are hints for the agent');
  const services = M.parseAffected('api\tpkg/export\n# a comment\n\nworker\nscheduler\tmigration\nalarm\tinternal/alarm\napi\tagain\n');
  assert.deepEqual(services.map((s) => s.service), ['api', 'worker', 'scheduler', 'alarm']);
  const units = M.unitsOf(wf, services);
  // Not investigated: as the affected command listed them.
  let o = M.orderOf(wf, units, null, mr());
  assert.equal(o.state, 'none');
  assert.equal(o.ordered, false);
  assert.deepEqual(o.units.map((u) => u.unit), ['api', 'worker', 'scheduler', 'alarm-notify', 'alarm-query']);
  // The agent's order: its units first to last with its reasons, a service it names expanded, one it adds kept,
  // the touched ones it left out after them.
  const record = { order: { state: 'recorded', commit: SHA.head, at: 100, units: [{ unit: 'scheduler', why: 'migrations' }, { unit: 'alarm', why: 'both alarm jobs' }, { unit: 'gateway', why: 'routes the new column' }, { unit: 'api', why: 'last' }], manual: ['before api: set X'] } };
  o = M.orderOf(wf, units, record, mr());
  assert.equal(o.ordered, true);
  assert.deepEqual(o.units.map((u) => [u.unit, u.job, u.orderWhy, Boolean(u.left)]), [
    ['scheduler', 'scheduler_master', 'migrations', false],
    ['alarm-notify', 'alarm-notify_master', 'both alarm jobs', false],
    ['alarm-query', 'alarm-query_master', 'both alarm jobs', false],
    ['api', 'api_master', 'last', false],
    ['worker', 'worker_master', '', true],
  ], 'exactly the touched units: the agent\'s first, then the one it left out');
  assert.deepEqual(o.named, ['gateway'], 'a service the change does not touch is not listed');
  assert.deepEqual(o.manual, ['before api: set X']);
  assert.equal(o.stale, false);
  assert.equal(M.orderOf(wf, units, record, mr({ diffHeadSha: SHA.other })).stale, true, 'the merge request moved since');
});

test('readiness: on latest main, CI green, approved, tested on dev; each ok, bad or not yet, and ready when all pass', () => {
  const passed = { state: 'passed', commit: SHA.head, stale: false };
  const main = { head: SHA.squash, contains: true, pipeline: 'success', revert: null };
  const state = (r) => Object.fromEntries(r.items.map((i) => [i.key, i.state]));
  let r = M.readiness(merged(), passed, main);
  assert.equal(r.ready, true);
  assert.deepEqual(r.missing, []);
  assert.deepEqual(r.items.map((i) => i.label), ['On latest main', 'CI green', 'Approved', 'Tested on dev']);
  r = M.readiness(mr(), { state: 'none' }, undefined);
  assert.deepEqual(state(r), { main: 'todo', ci: 'todo', approved: 'todo', tested: 'todo' });
  assert.equal(r.items[0].why, 'not merged yet');
  assert.equal(M.readiness(merged(), passed, undefined).items[0].why, 'reading main…');
  assert.deepEqual(state(M.readiness(merged(), passed, { ...main, revert: { id: SHA.revert, title: 'Revert "x"' } })).main, 'bad');
  assert.deepEqual(state(M.readiness(merged(), passed, { ...main, contains: false })).main, 'bad');
  assert.deepEqual(state(M.readiness(merged(), passed, { ...main, pipeline: 'failed' })).ci, 'bad');
  assert.deepEqual(state(M.readiness(merged(), passed, { ...main, pipeline: 'running' })).ci, 'todo');
  assert.deepEqual(state(M.readiness(merged(), passed, { ...main, pipeline: 'skipped' })).ci, 'ok', 'a pipeline main skipped fails nothing');
  assert.deepEqual(state(M.readiness(merged({ headPipeline: { status: 'FAILED' } }), passed, main)).ci, 'bad');
  assert.deepEqual(state(M.readiness(merged({ approved: false }), passed, main)).approved, 'todo');
  assert.deepEqual(state(M.readiness(merged(), { ...passed, stale: true }, main)).tested, 'todo');
  assert.deepEqual(state(M.readiness(merged(), { state: 'failed', commit: SHA.head, stale: false }, main)).tested, 'bad');
  assert.deepEqual(M.readiness(merged({ approved: false }), { state: 'none' }, main).missing, ['approved', 'tested on dev']);
  assert.deepEqual(M.readiness(merged(), passed, { ...main, pipeline: 'failed' }).missing, ['CI green']);
  const prodStep = (ready) => M.road(merged(), 'done', [{ phase: 'ready' }], ready).find((x) => x.key === 'prod').state;
  assert.equal(prodStep({ ready: false }), 'todo', 'not ready: the road waits, not done');
  assert.equal(prodStep({ ready: true }), 'you');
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

test('asking for the order: one [deploy] line naming the merge request, its services, what to look at, the hints and how to record it', () => {
  const { wf } = M.parseWorkflow(JSON.stringify({ gitlab: { project: 'a/b' }, jenkins: { dev: { folder: 'd' }, prod: { folder: 'p' } }, services: { affected: ['x'] }, orderHints: ['scheduler alone applies migrations'] }), 'b');
  const text = M.orderPrompt({ wf, mr: mr(), units: [{ unit: 'api' }, { unit: 'scheduler' }], root: '/w/weather' });
  assert.ok(text.startsWith('[deploy] Please investigate the prod deploy order of !41 "Exports: add the region column"'), text);
  assert.ok(!text.includes('\n'));
  for (const part of ['touches api, scheduler', 'migrations', 'config', 'other open or just-merged merge requests and prod deploys', 'Hints for this project: scheduler alone applies migrations.',
    `corgi deploy record --project /w/weather --mr 41 --step order --state recorded --commit ${SHA.head} --order <service>=<why it goes here>`, '--manual', '--state investigating']) {
    assert.ok(text.includes(part), `the line names ${part}: ${text}`);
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
  // Prod: the services the change touches, as the affected check lists them; Start deploy waits until it is ready.
  assert.deepEqual(ids(mod.render(), 'dp-unit-').filter((id) => !id.endsWith('-phase')).map((id) => id.slice(8)), ['api', 'scheduler', 'alarm-notify', 'alarm-query']);
  assert.ok(mod.says('Not ready to deploy') && mod.says('0 OF 4'));
  assert.ok(mod.says('Order not investigated: as the affected check lists them'));
  assert.ok(mod.row('scheduler').includes('NEEDS DEPLOY'));
  assert.ok(mod.row('scheduler').includes('not ready: on latest main, CI green, approved, tested on dev'));
  assert.ok(mod.row('scheduler').includes('migration 0044'), 'what touched it, from the workflow\'s check');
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
  makeReady(fakes, w);
  recordOrder(w);
  await mod.until(() => ready(mod) && mod.says('Order by the agent'), 'ready, in the agent\'s order');
  assert.ok(mod.row('scheduler').includes('NEEDS DEPLOY'));
  assert.ok(mod.says('Ready to deploy: 4 services, scheduler next'));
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
  await mod.until(() => mod.row('scheduler').includes('DEPLOYING TO PROD'), 'deploying to prod', { ms: 2000 });
  assert.ok(mod.says('Deploying scheduler to prod'));
  await mod.until(() => mod.row('scheduler').includes('VERIFYING'), 'done; the agent checks', { ms: 10_000 });
  assert.ok(mod.says('Done: waiting for the agent\'s check'));
  await mod.until(() => mod.row('scheduler').includes('took'), 'the stages as they ended', { ms: 1000 });
  assert.ok(!mod.row('scheduler').includes('Deploy to PROD ·'), 'no stage runs any more');
  assert.ok(mod.says('Agent verifying scheduler'));
  fakeCorgi(w, ['deploy', 'record', '--project', root, '--mr', '41', '--service', 'scheduler', '--step', 'verify', '--state', 'ok', '--summary', 'No new errors in 30 min; migration 0044 applied.\nExports show the region column.']);
  await mod.until(() => mod.row('scheduler').includes('VERIFIED'), 'verified', { ms: 6000 });
  assert.ok(mod.row('scheduler').includes('Exports show the region column.'));
  assert.ok(mod.row('scheduler').includes('DEPLOYED · VERIFIED'), 'it stays listed, deployed');
  assert.ok(mod.says('Ready to deploy: 3 services, alarm-notify next'));
  fakeCorgi(w, ['deploy', 'record', '--project', root, '--mr', '41', '--service', 'scheduler', '--step', 'verify', '--state', 'regressions', '--summary', 'Error rate of scheduler doubled since the deploy.']);
  await mod.until(() => mod.row('scheduler').includes('REGRESSIONS'), 'regressions', { ms: 6000 });
  assert.ok(mod.says('Regressions found in scheduler'));
  assert.equal(w.told.length, 1, 'still one [deploy] line');
  await done();
});

test('Reject asks first, then aborts the build at its input; prod stays; Deploy again offers another try', async () => {
  const { fakes, w, mod, done } = await setup();
  makeReady(fakes, w);
  await mod.until(() => ready(mod) && !disabled(mod, 'dp-start-api'), 'ready');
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
  makeReady(fakes, w);
  await mod.until(() => ready(mod) && !disabled(mod, 'dp-start-scheduler'), 'ready');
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

test('the deploy order is advice: Ask sends one [deploy] line; the agent\'s order with its reasons and manual steps; STALE when the merge request moves; none of it locks Start deploy', async () => {
  const { fakes, w, mod, done } = await setup();
  makeReady(fakes, w);
  await mod.until(() => ready(mod), 'ready');
  assert.ok(mod.says('Order not investigated: as the affected check lists them'));
  assert.deepEqual(ids(mod.render(), 'dp-unit-').filter((id) => !id.endsWith('-phase')).map((id) => id.slice(8)), ['api', 'scheduler', 'alarm-notify', 'alarm-query'], 'as the affected command listed them');
  for (const unit of UNITS) assert.ok(!disabled(mod, `dp-start-${unit}`), `${unit}: no order locks nothing`);
  // Ask: one line, and the record says it was asked.
  await mod.click('dp-ask-order');
  assert.equal(w.told.length, 1);
  assert.ok(w.told[0].text.startsWith('[deploy] Please investigate the prod deploy order of !41'), w.told[0].text);
  assert.ok(w.told[0].text.includes('touches api, scheduler, alarm-notify, alarm-query'));
  assert.ok(w.told[0].text.includes('Hints for this project: scheduler alone applies the database migrations; alarm-query reads what alarm-notify writes.'));
  assert.equal(w.records['weather:41'].order.state, 'asked');
  await mod.until(() => mod.says('Asked the agent for the order'), 'asked', { ms: 6000 });
  // The agent records its order, with a manual step, and names a service the change does not touch.
  recordOrder(w, ['scheduler=applies migration 0044', 'api=serves the column before the alarms fill it', 'gateway=routes it', 'alarm-notify=writes what query reads', 'alarm-query=last'], ['--manual', 'before api: set EXPORT_REGION=1 in its config map']);
  await mod.until(() => mod.says('Order by the agent'), 'the order', { ms: 6000 });
  assert.deepEqual(ids(mod.render(), 'dp-unit-').filter((id) => !id.endsWith('-phase')).map((id) => id.slice(8)), ['scheduler', 'api', 'alarm-notify', 'alarm-query']);
  assert.ok(mod.says('Also named by the agent, but not touched by the change: gateway'));
  assert.ok(mod.row('api').includes('serves the column before the alarms fill it'));
  assert.ok(mod.row('api').includes('2'), 'numbered');
  assert.ok(mod.says('before api: set EXPORT_REGION=1 in its config map'));
  assert.ok(texts(byId(mod.render(), 'dp-order-when')).join('').includes(`at ${SHA.head.slice(0, 7)}`));
  assert.ok(!disabled(mod, 'dp-start-scheduler') && pulses(mod, 'dp-start-scheduler'));
  assert.ok(mod.row('api').includes('after the ones above'));
  // An order that leaves a touched service out: it stays listed, last, marked, and not locked.
  recordOrder(w, ['scheduler=migrations', 'api=last']);
  await mod.until(() => mod.has('dp-left-alarm-query'), 'left out', { ms: 6000 });
  assert.ok(!disabled(mod, 'dp-start-alarm-query'));
  // The merge request moves: the order is stale, with Ask again; still nothing locks (the dev test is stale too, which does).
  fakes.setMrs([merged({ diffHeadSha: SHA.other })]);
  mod.store.forget('mr:');
  await mod.until(() => mod.has('dp-order-stale'), 'stale');
  assert.ok(mod.has('dp-ask-order'));
  assert.equal(w.told.length, 1, 'still one line');
  await done();
});

test('not ready: each missing check is named, Start deploy stays locked; a revert on main, a red pipeline on main; then READY TO DEPLOY', async () => {
  const { fakes, w, mod, done } = await setup();
  fakes.setMrs([merged({ approved: false, approvedBy: { nodes: [] } })]);
  fakes.patch(mainAfterMerge('running'));
  await mod.until(() => mod.has('dp-check-tested') && mod.says(`main at ${SHA.squash.slice(0, 7)} holds it`) && !mod.says('CHECKING PROD'), 'the checklist');
  const check = (key) => texts(byId(mod.render(), `dp-check-${key}`)).join(' ');
  assert.ok(mod.says('Not ready to deploy') && mod.says('1 OF 4'));
  assert.ok(check('ci').includes('merge request: success · main: running'));
  assert.ok(check('approved').includes('no approval yet'));
  assert.ok(check('tested').includes('no dev test recorded'));
  assert.ok(mod.says('Not ready to deploy: CI green, approved, tested on dev'));
  for (const unit of UNITS) assert.ok(disabled(mod, `dp-start-${unit}`), `${unit} is locked`);
  assert.ok(mod.row('api').includes('not ready: CI green, approved, tested on dev'));
  mod.view.start(mod.view.state(true), mod.view.state(true).rows[0], mod.cx);
  await mod.settle();
  assert.deepEqual(posts(fakes), [], 'nothing starts before it is ready');
  // Reverted on main since: bad, red.
  fakes.patch(mainAfterMerge('success', [REVERT, NEXT]));
  mod.store.forget('main:');
  await mod.until(() => check('main').includes('reverted on main by'), 'the revert');
  assert.ok(check('main').includes(`reverted on main by ${SHA.revert.slice(0, 7)} "Revert "Exports: add the region column""`));
  // A newer commit on main that holds the change, its pipeline red.
  fakes.patch(mainAfterMerge('failed', [NEXT]));
  mod.store.forget('main:');
  await mod.until(() => check('ci').includes('main: failed'), 'red on main');
  assert.ok(check('main').includes(`main at ${SHA.next.slice(0, 7)} holds it`));
  // All green.
  makeReady(fakes, w, { more: [NEXT] });
  mod.store.forget('');
  await mod.until(() => ready(mod), 'ready');
  assert.ok(!disabled(mod, 'dp-start-scheduler'));
  assert.ok(mod.says('Ready to deploy: 4 services, api next'));
  await done();
});

test('read only: everything shows, and Start deploy, Approve and Reject do nothing', async () => {
  const { fakes, w, mod, done } = await setup({ deploySettings: { readOnly: true } });
  makeReady(fakes, w);
  fakes.jenkins.run(['team-prod', 'api_master'], { paused: 'Release Notes', ms: 1000 });
  skew += 30_000;
  await mod.until(() => ready(mod) && mod.has('dp-approve-api'), 'ready, and api at its input');
  assert.ok(mod.says('READ ONLY'));
  for (const id of ['dp-start-scheduler', 'dp-approve-api', 'dp-reject-api']) assert.ok(disabled(mod, id), `${id} takes no click`);
  mod.view.start(mod.view.state(true), mod.view.state(true).rows[0], mod.cx);
  await mod.settle();
  assert.deepEqual(posts(fakes), [], 'nothing was built or answered');
  assert.equal(w.told.length, 0);
  assert.ok(mod.row('api').includes('NOT FROM HERE'), 'a build started elsewhere is marked');
  await done();
});

test('a service prod already runs the change on stays listed as DEPLOYED, with nothing to start; with all deployed the card says so', async () => {
  const { fakes, w, mod, done } = await setup();
  makeReady(fakes, w);
  fakes.jenkins.run(['team-prod', 'api_master'], { sha: SHA.squash, ms: 1 });
  skew += 60_000;
  await mod.until(() => mod.row('api').includes('DEPLOYED') && !mod.says('CHECKING PROD'), 'deployed');
  assert.ok(!mod.has('dp-start-api'));
  assert.ok(mod.row('api').includes(`prod runs ${SHA.squash.slice(0, 7)}, which has the change`));
  assert.ok(mod.row('scheduler').includes('NEEDS DEPLOY'));
  assert.ok(mod.says('3 TO GO'));
  for (const unit of ['scheduler', 'alarm-notify', 'alarm-query']) fakes.jenkins.run(['team-prod', `${unit}_master`], { sha: SHA.squash, ms: 1 });
  skew += 60_000;
  mod.store.forget('prod:');
  await mod.until(() => mod.says('ALL DEPLOYED'), 'all deployed');
  assert.deepEqual(ids(mod.render(), 'dp-unit-').filter((id) => !id.endsWith('-phase')).map((id) => id.slice(8)), ['api', 'scheduler', 'alarm-notify', 'alarm-query'], 'every one still listed');
  for (const unit of UNITS) assert.ok(mod.row(unit).includes('DEPLOYED'), unit);
  assert.ok(!mod.has('dp-readiness'), 'nothing left to be ready for');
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

// Herdr's sheet-tabs (mods/sheet-tabs, the tab bar of 0.1.21's main) as far
// as the button needs it: its tree lookup `findNode` from sidebar.js, a
// syncPanel of five arguments, its panel buttons, an overlay of itself (the
// list of hidden tabs), and the window buttons the button goes before.
const STOCK_SHEET_TABS = `import { View, div, svg, image, PathBuilder, Background } from "gpui-kit";
import { Button, h_flex, v_flex, ScrollHandle } from "gpui-base";
import { spaces, panes, checking, run, openOverlay, closeOverlay, props, theme, window, shared, setShared, layout, settings } from "herdr";
import { findNode, toggleSidebar } from "./sidebar.js";

export default class SheetTabs extends View {
  syncPanel(space, panel, body, enabled, cx) {
    if (!space || !panel) return;
    this.enabled = enabled;
  }

  choosePanel(space, value, cx) {
    if (value) { run("layout.select", { stack: "panel-body", child: value }); run("layout.show", { id: "panel" }); }
    else run("layout.hide", { id: "panel" });
  }

  render(cx) {
    const t = theme();
    const space = spaces().find(s => s.active);
    const root = layout(), w = window();
    const stop = (_e, cx) => cx.stop_propagation();
    const more = (hidden) => h_flex().id("more").on_mouse_down("left", stop).on_click(() => openOverlay({ mod: "sheet-tabs", kind: "popup", width: 220, props: { hidden } }));
    const enabled = shared("workspace.panels") ?? ["files", "changes"];
    const panelLabels = true, panelIcons = true;
    const panel = findNode(root, "panel"), body = findNode(root, "panel-body");
    this.syncPanel(space, panel, body, enabled, cx);
    const panelButton = (id, label, icon) => {
      const on = panel && !panel.hidden && body?.active === id;
      return h_flex().id(\`panel-\${id}\`).h(28).on_mouse_down("left", stop)
        .on_click((_e, cx) => this.choosePanel(space, on ? null : id, cx)).child(svg(icon).size(14)).when(panelLabels, el => el.child(label));
    };
    return h_flex().id("sheet-tab-row").size_full()
      .child(more([]))
      .child(h_flex().h(35).flex_none().items_center()
        .when(panelIcons && enabled.includes("files"), el => el.child(panelButton("files", "Files", "mods/files/file.svg")))
        .when(panelIcons && enabled.includes("changes"), el => el.child(panelButton("changes", "Changes", "mods/changes/changes.svg")))
        .when(w?.buttons, el => el.child(h_flex().ml(16).gap(8).flex_none()
          .child(svg("mods/tabs/win-min.svg")))));
  }
}
`;
const SHEET_SIDEBAR = `export function findNode(node, id) {
  if (node?.id === id) return node;
  for (const child of node?.children ?? []) {
    const found = findNode(child, id);
    if (found) return found;
  }
  return null;
}
export const toggleSidebar = () => null;
export const icon = "mods/sheet-tabs/foot-left.svg";
`;

// A tab bar's main.js (and its sidebar.js) run as the app runs it: its panel
// buttons, the list its syncPanel got, the commands a click runs.
function runTabBar(main, sidebar = null, { stack = ['files', 'changes', 'deploy-panel'] } = {}) {
  const body = { id: 'panel-body', type: 'stack', active: 'files', children: stack.map((id) => ({ id })) };
  const root = { id: 'root', children: [{ id: 'tabs' }, { id: 'panel', hidden: true, children: [body] }] };
  const ran = [];
  const side = sidebar ? new Function(`${sidebar.replace(/^export (function|const) /gm, '$1 ')}; return { findNode, toggleSidebar };`)() : {};
  const code = main.replace(/^import .*$/gm, '').replace('export default class', 'return class');
  const names = ['View', 'div', 'svg', 'image', 'PathBuilder', 'Background', 'Button', 'h_flex', 'v_flex', 'ScrollHandle', 'spaces', 'panes', 'checking', 'run', 'openOverlay', 'closeOverlay', 'props', 'theme', 'window', 'shared', 'setShared', 'layout', 'settings', 'findNode', 'toggleSidebar'];
  const colors = new Proxy({}, { get: (_t, name) => (typeof name === 'string' ? `#${name}` : undefined) });
  const Bar = new Function(...names, code)(kit.View, kit.div, kit.svg, kit.svg, {}, {}, {}, kit.h_flex, kit.v_flex, {}, () => [{ id: 's1', active: true }], () => [], () => false,
    (c, a) => ran.push([c, a]), (o) => ran.push(['openOverlay', o]), () => {}, () => ({}), () => colors, () => ({ buttons: true }), () => undefined, () => {}, () => root, () => ({ zoom: 1 }),
    side.findNode, side.toggleSidebar);
  const bar = new Bar();
  return {
    ran,
    buttons() {
      const el = bar.render({ stop_propagation() {} });
      return { el, ids: ids(el, 'panel-'), click: (id) => byId(el, id).handlers.on_click({}, { stop_propagation() {} }) };
    },
    get enabled() { return bar.enabled; },
  };
}

function appHome() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'deploy-install-'));
  const app = path.join(home, 'app');
  fs.mkdirSync(path.join(app, 'mods', 'tabs'), { recursive: true });
  fs.mkdirSync(path.join(app, 'layouts'));
  fs.writeFileSync(path.join(app, 'mods', 'tabs', 'main.js'), STOCK_TABS);
  fs.writeFileSync(path.join(app, 'mods', 'tabs', 'mod.json'), '{ "place": "none" }\n');
  fs.writeFileSync(path.join(app, 'installed.json'), JSON.stringify({ tabs: '1', 'sheet-tabs': '1', files: '1', 'layout:main': '1' }));
  fs.mkdirSync(path.join(app, 'mods', 'sheet-tabs'));
  fs.writeFileSync(path.join(app, 'mods', 'sheet-tabs', 'main.js'), STOCK_SHEET_TABS);
  fs.writeFileSync(path.join(app, 'mods', 'sheet-tabs', 'sidebar.js'), SHEET_SIDEBAR);
  fs.writeFileSync(path.join(app, 'mods', 'sheet-tabs', 'foot-left.svg'), '<svg/>');
  fs.writeFileSync(path.join(app, 'mods', 'sheet-tabs', 'mod.json'), '{ "place": "none", "title": "Sheet tabs" }\n');
  const layout = { id: 'root', type: 'row', children: [
    { id: 'work', type: 'column', children: [
      { id: 'tabs', type: 'block', size: { px: 30 }, content: { mod: 'tabs' } },
      { id: 'work-body', type: 'row', children: [{ id: 'main', type: 'block', content: { tab: 'active' } },
        { id: 'panel', type: 'column', hidden: true, size: { px: 368 }, children: [
          { id: 'panel-body', type: 'stack', active: 'files', children: [
            { id: 'files', type: 'block', content: { mod: 'files' } }, { id: 'changes', type: 'block', content: { mod: 'changes' } }] }] }] }] }],
    cloned_from: { name: 'main', version: '0.1.15' } };
  fs.writeFileSync(path.join(app, 'layouts', 'mine.json'), `${JSON.stringify(layout, null, 2)}\n`);
  // A clone of 0.1.21's main, whose tab bar is sheet-tabs.
  const sheety = JSON.parse(JSON.stringify(layout));
  find(sheety, 'tabs').content.mod = 'sheet-tabs';
  fs.writeFileSync(path.join(app, 'layouts', 'sheety.json'), `${JSON.stringify(sheety, null, 2)}\n`);
  fs.writeFileSync(path.join(app, 'shared.json'), JSON.stringify({ layout: 'mine' }));
  const checker = path.join(home, 'herdr-app');
  fs.writeFileSync(checker, '#!/bin/sh\necho "$@" >> "$0.log"\n: > "$2/jsconfig.json"\n', { mode: 0o755 });
  const runIn = (...args) => {
    const r = spawnSync('sh', [path.join(MOD, 'install.sh'), ...args, '--home', app], { env: { ...process.env, HERDR_APP_BIN: checker, HERDR_APP_HOME: '' }, encoding: 'utf8' });
    return { code: r.status, out: `${r.stdout}${r.stderr}` };
  };
  return {
    home, app, checker, run: runIn,
    read: (n = 'mine') => JSON.parse(fs.readFileSync(path.join(app, 'layouts', `${n}.json`), 'utf8')),
    file: (b, f) => fs.readFileSync(path.join(app, 'mods', b, f), 'utf8'),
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
  let r = h.run('--panel', 'right', '--layout', 'mine');
  assert.equal(r.code, 0, r.out);
  const stack = find(h.read(), 'panel-body');
  assert.deepEqual(stack.children.at(-1), { id: 'deploy-panel', type: 'block', content: { mod: 'deploy', props: { panel: true } } });
  assert.equal(find(h.read(), 'tabs').content.mod, 'tabs-deploy');
  const clone = h.main('tabs-deploy');
  assert.ok(clone.includes('panelButton("deploy-panel", "Deploy", "mods/deploy/icons/rocket.svg")'));
  assert.ok(clone.includes('"deploy-panel"'));
  assert.equal(h.main('tabs'), STOCK_TABS, 'Herdr\'s own is never changed');
  const bar = runTabBar(clone);
  assert.deepEqual(bar.buttons().ids, ['panel-files', 'panel-deploy-panel']);
  assert.deepEqual(bar.enabled, ['files', 'changes', 'deploy-panel']);
  r = h.run('--panel', 'off', '--layout', 'mine');
  assert.equal(r.code, 0, r.out);
  assert.deepEqual(h.read(), before);
  fs.rmSync(h.home, { recursive: true });
});

test('install.sh --panel right on Herdr 0.1.21\'s sheet-tabs: a copy, sheet-tabs-deploy, with every file, its lookup and its own overlay, and the button; again changes nothing; --panel off and --uninstall put it back', () => {
  const h = appHome();
  const before = h.read('sheety');
  const modsBefore = h.mods();
  let r = h.run('--panel', 'right', '--layout', 'sheety');
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /made mods\/sheet-tabs-deploy, a copy of Herdr's sheet-tabs/);
  const layout = h.read('sheety');
  assert.equal(find(layout, 'tabs').content.mod, 'sheet-tabs-deploy');
  assert.deepEqual(find(layout, 'panel-body').children.at(-1), { id: 'deploy-panel', type: 'block', content: { mod: 'deploy', props: { panel: true } } });
  assert.equal(h.main('sheet-tabs'), STOCK_SHEET_TABS, 'Herdr\'s own is never changed');
  assert.deepEqual(fs.readdirSync(path.join(h.app, 'mods', 'sheet-tabs-deploy')).sort(), ['foot-left.svg', 'main.js', 'mod.json', 'sidebar.js'], 'every file of it');
  const clone = h.main('sheet-tabs-deploy');
  assert.match(clone.split('\n')[0], /^\/\/ Herdr's sheet-tabs, cloned by mods\/deploy\/install\.sh/);
  assert.ok(clone.includes('openOverlay({ mod: "sheet-tabs-deploy"'), 'its overlay of itself is the copy');
  assert.ok(clone.includes('findNode(body, "deploy-panel")') && !clone.includes(' find(body, "deploy-panel")'), 'the lines use its own lookup');
  assert.ok(clone.includes('this.syncPanel(space, panel, body, enabled, cx);'), 'its call as it was');
  assert.ok(h.file('sheet-tabs-deploy', 'sidebar.js').includes('mods/sheet-tabs-deploy/foot-left.svg'), 'asset paths point at the copy');
  assert.equal(JSON.parse(h.file('sheet-tabs-deploy', 'mod.json')).cloned_from.name, 'sheet-tabs');
  // The copy as the app runs it: the Deploy button after Files and Changes, its panel in syncPanel's list, a click shows it.
  const bar = runTabBar(clone, h.file('sheet-tabs-deploy', 'sidebar.js'));
  const shown = bar.buttons();
  assert.deepEqual(shown.ids, ['panel-files', 'panel-changes', 'panel-deploy-panel']);
  assert.deepEqual(bar.enabled, ['files', 'changes', 'deploy-panel']);
  shown.click('panel-deploy-panel');
  assert.deepEqual(bar.ran, [['layout.select', { stack: 'panel-body', child: 'deploy-panel' }], ['layout.show', { id: 'panel' }]]);
  assert.deepEqual(runTabBar(clone, h.file('sheet-tabs-deploy', 'sidebar.js'), { stack: ['files', 'changes'] }).buttons().ids, ['panel-files', 'panel-changes'], 'no panel, no button');
  // Again: nothing changes.
  const text = JSON.stringify(layout);
  r = h.run('--panel', 'right', '--layout', 'sheety');
  assert.equal(r.code, 0, r.out);
  assert.equal(JSON.stringify(h.read('sheety')), text);
  assert.equal(h.main('sheet-tabs-deploy'), clone);
  // Both tab bars at once: the classic one's layout gets tabs-deploy beside it.
  assert.equal(h.run('--panel', 'right', '--layout', 'mine').code, 0);
  assert.equal(find(h.read('mine'), 'tabs').content.mod, 'tabs-deploy');
  r = h.run('--panel', 'off', '--layout', 'sheety');
  assert.equal(r.code, 0, r.out);
  assert.deepEqual(h.read('sheety'), before, 'the layout as it was, on Herdr\'s sheet-tabs');
  assert.ok(!h.mods().includes('sheet-tabs-deploy') && h.mods().includes('tabs-deploy'), 'its copy is gone, the other stays');
  assert.equal(h.run('--panel', 'right', '--layout', 'sheety').code, 0);
  r = h.run('--uninstall');
  assert.equal(r.code, 0, r.out);
  assert.deepEqual(h.read('sheety'), before);
  assert.deepEqual(h.mods(), modsBefore, 'both copies and the mod are gone');
  fs.rmSync(h.home, { recursive: true });
});

test('install.sh --panel right on a copy of a tab bar (herdr-gitlab\'s tabs-gitlab) edits it between markers, in place, and --panel off takes the lines out', () => {
  const h = appHome();
  const gitlab = STOCK_TABS.replaceAll('mods/tabs/', 'mods/tabs-gitlab/');
  fs.mkdirSync(path.join(h.app, 'mods', 'tabs-gitlab'));
  fs.writeFileSync(path.join(h.app, 'mods', 'tabs-gitlab', 'main.js'), gitlab);
  fs.writeFileSync(path.join(h.app, 'mods', 'tabs-gitlab', 'mod.json'), '{ "place": "none" }\n');
  const mine = h.read();
  find(mine, 'tabs').content.mod = 'tabs-gitlab';
  fs.writeFileSync(path.join(h.app, 'layouts', 'mine.json'), JSON.stringify(mine, null, 2));
  let r = h.run('--panel', 'right', '--layout', 'mine');
  assert.equal(r.code, 0, r.out);
  assert.equal(find(h.read(), 'tabs').content.mod, 'tabs-gitlab', 'the layout keeps its tab bar');
  const edited = h.main('tabs-gitlab');
  assert.ok(edited.includes('// >>> Deploy button') && edited.includes('// <<< Deploy panel'));
  assert.deepEqual(runTabBar(edited).buttons().ids, ['panel-files', 'panel-deploy-panel']);
  r = h.run('--panel', 'off', '--layout', 'mine');
  assert.equal(r.code, 0, r.out);
  assert.equal(h.main('tabs-gitlab'), gitlab, 'byte for byte as it was');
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
