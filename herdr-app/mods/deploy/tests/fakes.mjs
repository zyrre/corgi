// The made-up world the Deploy mod is tested in, and looked at in a window:
// a project `weather` (GitLab `team/weather`) whose merge request !41 adds
// a column to the exports, four deploy units (scheduler, alarm-notify,
// alarm-query, api) with a dev and a prod Jenkins job each, and its workflow
// file. GitLab is fake-glab.mjs on a state file; Jenkins is the Jenkins
// mod's fake-jenkins.mjs with jobs of this world. The shapes follow what a
// real GitLab and Jenkins served (read only, 2026-12-10); every name, host
// and commit is made up.
//
//   node fakes.mjs DIR [PORT]   writes DIR/glab.json and DIR/workflows/weather.json,
//                               serves Jenkins on PORT, and prints them
//
// A scenario (scenario.mjs) changes the state file, the Jenkins builds and
// the agent's record, for a look at each state.

import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { startFakeJenkins, INPUTS, STAGES } from '../../jenkins/tests/fake-jenkins.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const FAKE_GLAB = path.join(HERE, 'fake-glab.mjs');
const MIN = 60_000, DAY = 24 * 60 * MIN;

const sha = (name) => createHash('sha1').update(`weather:${name}`).digest('hex');
// The commits: main before the change (prod runs it), the branch's two
// commits, and the squash commit the merge made on main.
export const SHA = { main: sha('main'), older: sha('older'), head: sha('head'), squash: sha('squash'), other: sha('other'), next: sha('next'), revert: sha('revert') };
export const BRANCH = 'export-region';
export const LOCAL_BRANCH = 'worktree/brisk-otter';
export const UNITS = ['scheduler', 'alarm-notify', 'alarm-query', 'api'];
export const DEV = ['Build', 'Deploy to dev'].map((n, i) => [n, [0.7, 0.3][i]]);
const RELEASE = STAGES.RELEASE;

// Merge request !41 as GitLab's GraphQL API gives it (open, not approved).
export function mr(patch = {}) {
  return {
    iid: '41',
    title: 'Exports: add the region column',
    state: 'opened',
    draft: false,
    sourceBranch: BRANCH,
    targetBranch: 'main',
    webUrl: 'https://gitlab.example.com/team/weather/-/merge_requests/41',
    diffHeadSha: SHA.head,
    mergeCommitSha: null,
    mergedAt: null,
    updatedAt: '2026-12-10T08:26:51+01:00',
    approved: false,
    approvedBy: { nodes: [] },
    author: { username: 'jane', name: 'Jane Doe' },
    headPipeline: { status: 'SUCCESS', detailedStatus: { label: 'passed', group: 'success' }, path: '/team/weather/-/pipelines/4625' },
    diffStats: [
      { path: 'pkg/export/columns.go', additions: 37, deletions: 5 },
      { path: 'pkg/store/migrations/0044_region.sql', additions: 6, deletions: 0 },
      { path: 'internal/alarm/rules.go', additions: 3, deletions: 1 },
    ],
    ...patch,
  };
}

// The merge request merged (squashed) and approved.
export const merged = (patch = {}) => mr({
  state: 'merged', approved: true, approvedBy: { nodes: [{ username: 'sam', name: 'Sam Roe' }] },
  mergedAt: '2026-12-10T09:12:00+01:00', squashCommitSha: SHA.squash, ...patch,
});

export function glabState(mrs = [mr()]) {
  return {
    project: 'team/weather',
    mrs,
    commits: { [SHA.main]: [], [SHA.older]: [SHA.main], [SHA.head]: [SHA.older], [SHA.squash]: [SHA.main], [SHA.other]: [SHA.main], [SHA.next]: [SHA.squash], [SHA.revert]: [SHA.next] },
    commitMrs: {},
    branches: { main: SHA.main },
    pipelines: { [SHA.main]: 'success' },
    log: [],
    mrCommits: { 41: [SHA.older, SHA.head] },
  };
}

// main after !41's squash merge (and `more`, newer commits on top), its
// pipeline at the newest one `status`.
export function mainAfterMerge(status = 'success', more = []) {
  const squash = { id: SHA.squash, title: 'Exports: add the region column', message: 'Exports: add the region column\n', created_at: '2026-12-10T09:12:00+01:00' };
  const head = more[0]?.id ?? SHA.squash;
  return { branches: { main: head }, pipelines: { [head]: status }, log: [...more, squash] };
}
export const NEXT = { id: SHA.next, title: 'Scheduler: log the migration', message: 'Scheduler: log the migration\n', created_at: '2026-12-10T10:00:00+01:00' };
export const REVERT = { id: SHA.revert, title: 'Revert "Exports: add the region column"', message: `Revert "Exports: add the region column"\n\nThis reverts commit ${SHA.squash}.\n`, created_at: '2026-12-10T11:00:00+01:00' };

// The workflow file of `weather`, with `glab` the fake on `state`.
export function workflow(state) {
  return {
    about: 'A made-up project for the Deploy mod\'s tests',
    gitlab: { host: 'gitlab.example.com', project: 'team/weather', glab: [process.execPath, FAKE_GLAB, state] },
    jenkins: {
      repo: 'team/weather',
      dev: { folder: 'team-dev', branchParameter: 'gitBranch' },
      prod: { folder: 'team-prod', input: 'Release Notes', deployStage: 'Deploy to PROD', stages: ['Build', 'Deploy to dummy', 'Release Notes', 'Deploy to PROD'] },
    },
    services: {
      affected: ['sh', '-c', 'cat >/dev/null; printf "api\\tpkg/export changed\\nscheduler\\tmigration 0044\\nalarm\\tinternal/alarm changed\\n"'],
      job: '{service}_master',
      units: { alarm: { 'alarm-notify': 'alarm-notify_master', 'alarm-query': 'alarm-query_master' } },
    },
    orderHints: [
      'scheduler alone applies the database migrations',
      'alarm-query reads what alarm-notify writes',
    ],
    watch: { during: 'the error rate of {service} in the logs, and its pod restarts', after: 'compare its error rate with the day before' },
  };
}

// Jenkins' jobs: each unit's dev job (master deployed two days ago) and prod
// job (master at `main`, deployed three days ago), whose builds wait at the
// Release Notes input as the real ones do.
export function jenkinsSeed() {
  const build = (number, agoMs, tookMs, extra = {}) => ({ number, result: 'SUCCESS', ago: agoMs, duration: tookMs, ...extra });
  const job = (name, builds, extra) => ({ kind: 'job', name, builds, parameters: [], disabled: false, queued: null, ...extra });
  const branchParam = { _class: 'hudson.model.StringParameterDefinition', name: 'gitBranch', type: 'StringParameterDefinition', description: 'The branch to build and deploy', defaultParameterValue: { value: 'master' } };
  const dev = (unit, i) => job(`${unit}_master`, [build(30 + i, 2 * DAY + i * MIN, 4 * MIN, { parameters: { gitBranch: 'master' }, revision: SHA.main, branch: 'master' })], { parameters: [branchParam], stages: DEV, typical: 40_000 });
  const prod = (unit, i) => job(`${unit}_master`, [build(12 + i, 3 * DAY + i * MIN, 6 * MIN, { revision: SHA.main, branch: 'master' })], { stages: RELEASE, typical: 30_000, pauseAt: 'Release Notes', input: INPUTS.RELEASE_PLAIN });
  return {
    kind: 'folder', name: '', children: [
      { kind: 'folder', name: 'team-dev', children: UNITS.map(dev) },
      { kind: 'folder', name: 'team-prod', children: UNITS.map(prod) },
    ],
  };
}

// Starts Jenkins and writes the state file and the workflow file into `dir`.
export async function startFakes({ dir, port = 0, clock = Date.now, queueMs = 300 } = {}) {
  fs.mkdirSync(path.join(dir, 'workflows'), { recursive: true });
  const state = path.join(dir, 'glab.json');
  fs.writeFileSync(state, `${JSON.stringify(glabState(), null, 2)}\n`);
  fs.rmSync(`${state}.calls`, { force: true });
  fs.writeFileSync(path.join(dir, 'workflows', 'weather.json'), `${JSON.stringify(workflow(state), null, 2)}\n`);
  const jenkins = await startFakeJenkins({ port, clock, queueMs, seed: jenkinsSeed, repo: 'https://gitlab.example.com/team/weather.git', heads: { master: SHA.main, [BRANCH]: SHA.head } });
  const patch = (fields) => {
    const s = JSON.parse(fs.readFileSync(state, 'utf8'));
    Object.assign(s, fields);
    fs.writeFileSync(state, `${JSON.stringify(s, null, 2)}\n`);
  };
  const setMrs = (mrs) => patch({ mrs });
  const calls = () => (fs.existsSync(`${state}.calls`) ? fs.readFileSync(`${state}.calls`, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
  return { jenkins, state, workflows: path.join(dir, 'workflows'), setMrs, patch, calls };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const dir = path.resolve(process.argv[2] ?? '.');
  const fakes = await startFakes({ dir, port: Number(process.argv[3] ?? 0) });
  console.log(`fake Jenkins on ${fakes.jenkins.url} (jane:fake-token); glab state ${fakes.state}; workflows in ${fakes.workflows}`);
}
