#!/usr/bin/env node
// A made-up `glab` for the Deploy mod's tests and its look in a window: it
// answers the `glab api` calls the mod makes, from a state file, in the
// shapes a real GitLab gave (read only, 2026-12-10; names made up). Nothing
// here reaches a real GitLab.
//
//   node fake-glab.mjs STATE.json api [--hostname H] graphql -f query=…
//   node fake-glab.mjs STATE.json api [--hostname H] projects/<p>/…
//
// STATE.json: { "project": "team/weather", "mrs": [ merge requests as the
// GraphQL API gives them, plus `squashCommitSha` for REST ], "commits": {
// sha: [parent shas] } } (for merge_base), "commitMrs": { sha: [iid] },
// "branches": { name: head sha }, "pipelines": { sha: status } (a commit's
// last_pipeline), "log": [ commits of the target branch, newest first: {
// id, title, message, created_at } ], "mrCommits": { iid: [sha] }.
// Every call is appended to STATE.json.calls (a JSON line each). It answers
// reads alone: a call with another method than GET, a mutation, or any
// command but `api` is refused (exit 1, "refused" in its line), so a test
// sees a write that should never be made.

import fs from 'node:fs';

const [stateFile, ...args] = process.argv.slice(2);
const log = (entry) => fs.appendFileSync(`${stateFile}.calls`, `${JSON.stringify(entry)}\n`);
const fail = (message, refused = false) => {
  log({ args, refused, error: message });
  process.stderr.write(`${message}\n`);
  process.exit(1);
};

let state;
try {
  state = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
} catch (error) {
  fail(`fake glab: no state (${error.message})`);
}

if (args[0] !== 'api') fail(`fake glab: refused ${args[0]}: only api reads are answered`, true);
const rest = args.slice(1);
let host = null;
const plain = [];
const fields = {};
for (let i = 0; i < rest.length; i++) {
  const a = rest[i];
  if (a === '--hostname') host = rest[++i];
  else if (a === '-X' || a === '--method') {
    const method = rest[++i];
    if (String(method).toUpperCase() !== 'GET') fail(`fake glab: refused ${method}: it only reads`, true);
  } else if (a === '-f' || a === '-F' || a === '--field' || a === '--raw-field') {
    const [k, ...v] = String(rest[++i]).split('=');
    fields[k] = v.join('=');
  } else if (a === '--input') fail('fake glab: refused --input: it only reads', true);
  else plain.push(a);
}

const out = (value) => {
  log({ args, host });
  process.stdout.write(`${JSON.stringify(value)}\n`);
  process.exit(0);
};
const mrs = state.mrs ?? [];
const byIid = (iid) => mrs.find((m) => String(m.iid) === String(iid)) ?? null;
const graph = (m) => {
  if (!m) return null;
  const { squashCommitSha, ...rest2 } = m; // GraphQL has no squash commit on this GitLab
  return rest2;
};

if (plain[0] === 'graphql') {
  const q = fields.query ?? '';
  if (/^\s*mutation\b/.test(q)) fail('fake glab: refused a mutation: it only reads', true);
  if (!q.includes(`fullPath: ${JSON.stringify(state.project)}`)) out({ data: { project: null } });
  const one = /mergeRequest\(iid:\s*"([^"]+)"\)/.exec(q);
  if (one) out({ data: { project: { mergeRequest: graph(byIid(one[1])) } } });
  const many = /mergeRequests\(sourceBranches:\s*\[([^\]]*)\]/.exec(q);
  if (many) {
    const branches = JSON.parse(`[${many[1]}]`);
    const nodes = mrs.filter((m) => branches.includes(m.sourceBranch)).sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt))).slice(0, 5).map(graph);
    out({ data: { project: { mergeRequests: { nodes } } } });
  }
  fail('fake glab: a query it does not know');
}

const path = plain[0] ?? '';
const prefix = `projects/${encodeURIComponent(state.project)}/`;
if (!path.startsWith(prefix)) fail(`fake glab: 404 Project Not Found (${path})`);
const tail = path.slice(prefix.length);
let m;
if ((m = /^merge_requests\/(\d+)$/.exec(tail))) {
  const mr = byIid(m[1]);
  if (!mr) fail('fake glab: 404 Not found');
  out({ iid: Number(mr.iid), state: mr.state, sha: mr.diffHeadSha, merge_commit_sha: mr.mergeCommitSha ?? null, squash_commit_sha: mr.squashCommitSha ?? null, squash: Boolean(mr.squashCommitSha), source_branch: mr.sourceBranch });
}
if ((m = /^merge_requests\/(\d+)\/commits(\?.*)?$/.exec(tail))) {
  out((state.mrCommits?.[m[1]] ?? []).map((id) => ({ id, short_id: id.slice(0, 8) })));
}
if ((m = /^repository\/branches\/([^/?]+)$/.exec(tail))) {
  const head = state.branches?.[decodeURIComponent(m[1])];
  if (!head) fail('fake glab: 404 Branch Not Found');
  out({ name: decodeURIComponent(m[1]), commit: { id: head, short_id: head.slice(0, 8) } });
}
if ((m = /^repository\/commits\?(.*)$/.exec(tail))) {
  const q = new URLSearchParams(m[1]);
  const since = q.get('since');
  out((state.log ?? []).filter((c) => !since || !c.created_at || c.created_at >= since).slice(0, Number(q.get('per_page') ?? 20)));
}
if ((m = /^repository\/commits\/([0-9a-f]+)$/.exec(tail))) {
  const status = state.pipelines?.[m[1]] ?? null;
  out({ id: m[1], short_id: m[1].slice(0, 8), title: `commit ${m[1].slice(0, 8)}`, last_pipeline: status ? { id: 1, status } : null });
}
if ((m = /^repository\/commits\/([0-9a-f]+)\/merge_requests$/.exec(tail))) {
  out((state.commitMrs?.[m[1]] ?? []).map((iid) => byIid(iid)).filter(Boolean).map((mr) => ({ iid: Number(mr.iid), state: mr.state, title: mr.title })));
}
if ((m = /^repository\/merge_base\?(.*)$/.exec(tail))) {
  const refs = new URLSearchParams(m[1]).getAll('refs[]');
  const commits = state.commits ?? {};
  const full = (sha) => Object.keys(commits).find((c) => c.startsWith(sha)) ?? sha;
  const ancestors = (sha) => {
    const seen = new Set();
    const todo = [full(sha)];
    while (todo.length) {
      const c = todo.pop();
      if (seen.has(c)) continue;
      seen.add(c);
      todo.push(...(commits[c] ?? []));
    }
    return seen;
  };
  const [a, b] = refs.map(full);
  const ofB = ancestors(b);
  // The newest common ancestor: the one of a's ancestors, walked from a, first found in b's.
  const order = [a];
  const seen = new Set();
  while (order.length) {
    const c = order.shift();
    if (seen.has(c)) continue;
    seen.add(c);
    if (ofB.has(c)) out({ id: c, short_id: c.slice(0, 8), title: `commit ${c.slice(0, 8)}` });
    order.push(...(commits[c] ?? []));
  }
  fail('fake glab: 404 merge base not found');
}
fail(`fake glab: 404 (${path})`);
