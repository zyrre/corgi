// Everything the Deploy panel reads and does outside itself: git in the
// session's folder, GitLab through the workflow's `glab` command (read only),
// Jenkins with the Jenkins mod's client and settings, and `corgi deploy` for
// what the agent recorded and to tell it. One store for every copy of the
// mod (the app shares a mod's modules by its copies), so a thing is read once
// whatever the number of copies.

import { exec, home, appHome, readTextFile } from "herdr";
import { Client, loadSettings, ready } from "./jenkins/api.js";
import { parseWorkflow, parseAffected } from "./model.js";

// A read that may take a while, kept with when it was done and how it went.
class Entry {
  constructor() {
    this.data = undefined; // the last good answer
    this.error = null; // why the last read failed, as a line
    this.at = 0; // when the last read ended
    this.busy = 0; // when the running read began (0: none)
    this.seq = 0;
  }
  due(every, now = Date.now()) {
    if (this.busy && now - this.busy < 60000) return false; // one at a time; a read lost with its copy is given up on
    return this.at === 0 || now - this.at >= (this.error ? Math.min(every, 15000) : every);
  }
}

class Store {
  constructor() {
    this.entries = new Map();
    this.version = 0; // bumped on every answer, for the copies to redraw
    this.corgi = undefined; // the corgi that answered, once found
    this.settings = null; // { workflows, corgi } from deploy/settings.json in the app's home
    this.jenkins = null; // { client, user } once the Jenkins mod's settings are read
  }
  entry(key) {
    if (!this.entries.has(key)) this.entries.set(key, new Entry());
    return this.entries.get(key);
  }
  peek(key) {
    return this.entries.get(key) ?? null;
  }
  // Reads `key` with `read()` when it is due by `every` (or `force`d).
  read(key, every, read, { force = false } = {}) {
    const e = this.entry(key);
    if (!force && !e.due(every)) return e;
    if (force && e.busy && Date.now() - e.busy < 60000) return e;
    const seq = ++e.seq;
    e.busy = Date.now();
    Promise.resolve().then(read).then((data) => {
      if (seq !== e.seq) return;
      e.data = data;
      e.error = null;
    }, (err) => {
      if (seq !== e.seq) return;
      e.error = lineOf(err);
    }).finally(() => {
      if (seq !== e.seq) return;
      e.busy = 0;
      e.at = Date.now();
      this.version += 1;
    });
    return e;
  }
  forget(prefix) {
    for (const key of [...this.entries.keys()]) if (key.startsWith(prefix)) this.entries.delete(key);
    this.version += 1;
  }
}

export const store = new Store();

export function lineOf(err) {
  const s = String(err?.message ?? err ?? "").trim();
  return s.split("\n").filter(Boolean).slice(-1)[0] || "failed";
}

const expand = (p) => (typeof p === "string" && p.startsWith("~/") ? `${home()}${p.slice(1)}` : p);

// A file anywhere: the app reads files under the home folder itself, and
// answers null (as for a missing file) for one elsewhere, such as an app home
// under /tmp: that is read with `cat`.
export async function readFile(path) {
  let text = null;
  try { text = await readTextFile(path); } catch { text = null; }
  if (text !== null) return text;
  try {
    const r = await exec("cat", [path]);
    return r.code === 0 ? r.stdout : null;
  } catch {
    return null;
  }
}

// --- settings ------------------------------------------------------------------------

// `deploy/settings.json` in the app's home, all optional: `workflows`, the
// folder of the workflow files (~/.config/corgi/deploy), `corgi`, the corgi
// to run (else the Corgi mod's, or the usual places), and `readOnly`: true
// shows everything and starts and answers nothing.
export async function loadDeploySettings() {
  let saved = {};
  try { saved = JSON.parse((await readFile(`${appHome()}/deploy/settings.json`)) ?? "{}") ?? {}; } catch { saved = {}; }
  store.settings = {
    workflows: expand(typeof saved.workflows === "string" && saved.workflows ? saved.workflows : "~/.config/corgi/deploy"),
    corgi: expand(typeof saved.corgi === "string" ? saved.corgi : ""),
    readOnly: saved.readOnly === true,
  };
  return store.settings;
}

// The Jenkins mod's settings (jenkins/settings.json in the app's home): the
// panel reaches Jenkins as that panel does, with its token.
export async function jenkins() {
  if (store.jenkins) return store.jenkins;
  const s = await loadSettings();
  if (!ready(s)) throw new Error("No Jenkins settings: set the Jenkins mod's URL, user and token first (its panel's settings)");
  store.jenkins = { client: new Client(s), user: s.user, url: s.url };
  return store.jenkins;
}

// --- corgi ---------------------------------------------------------------------------

async function corgiCandidates() {
  const out = [];
  if (store.settings?.corgi) out.push(store.settings.corgi);
  try {
    const c = JSON.parse((await readFile(`${appHome()}/mods/corgi/config.json`)) ?? "{}");
    if (c?.corgi) out.push(c.corgi);
  } catch { /* no Corgi mod config */ }
  const h = home();
  out.push("corgi", `${h}/.local/bin/corgi`, `${h}/.local/share/corgi/target/release/corgi`, `${h}/.cargo/bin/corgi`);
  return [...new Set(out)];
}

// Runs `corgi deploy <args>`: the stdout, or an error with corgi's own words.
export async function corgi(args, timeout = 30000) {
  const tries = store.corgi ? [store.corgi] : await corgiCandidates();
  let last = null;
  for (const bin of tries) {
    let r;
    try { r = await exec(bin, ["deploy", ...args], { timeout }); } catch (e) { last = e; continue; }
    store.corgi = bin;
    if (r.code !== 0) throw new Error(lineOf(r.stderr || r.stdout || `corgi deploy exited ${r.code}`).replace(/^Error:\s*/, ""));
    return r.stdout;
  }
  throw new Error(`The corgi command was not found (${lineOf(last)}). Install Corgi, or name it in deploy/settings.json`);
}

// --- the session ------------------------------------------------------------------------

const GIT = [
  'printf "top=%s\\n" "$(git rev-parse --show-toplevel 2>/dev/null)"',
  'printf "common=%s\\n" "$(git rev-parse --path-format=absolute --git-common-dir 2>/dev/null)"',
  'printf "branch=%s\\n" "$(git rev-parse --abbrev-ref HEAD 2>/dev/null)"',
  'printf "head=%s\\n" "$(git rev-parse HEAD 2>/dev/null)"',
  'printf "upstream=%s\\n" "$(git rev-parse --abbrev-ref --symbolic-full-name "@{u}" 2>/dev/null)"',
].join("; ");

// What git says of the agent's folder: { top, root, project, branch, head,
// upstream } (upstream: the branch it tracks, without the remote's name).
export async function readSession(cwd) {
  const r = await exec("sh", ["-c", GIT], { cwd, timeout: 15000 });
  const v = Object.fromEntries(String(r.stdout ?? "").split("\n").filter((l) => l.includes("=")).map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1).trim()]));
  if (!v.top) return { top: null };
  const root = v.common && /\/\.git\/?$/.test(v.common) ? v.common.replace(/\/\.git\/?$/, "") : v.top;
  const project = root.split("/").filter(Boolean).pop();
  const upstream = v.upstream && v.upstream !== "@{u}" ? v.upstream.replace(/^[^/]+\//, "") : null;
  return { top: v.top, root, project, branch: v.branch === "HEAD" ? null : v.branch, head: v.head || null, upstream };
}

// The workflow file of a project, parsed: { ok, wf } or { ok: false, error },
// `missing` when there is none.
export async function readWorkflow(project) {
  const dir = store.settings?.workflows ?? expand("~/.config/corgi/deploy");
  const source = await readFile(`${dir}/${project}.json`);
  if (source === null) return { ok: false, missing: true, error: `No workflow for ${project}: ${dir}/${project}.json` };
  return parseWorkflow(source, project);
}

// --- GitLab, through glab (read only) ------------------------------------------------------

async function glab(wf, args, timeout = 30000) {
  const [bin, ...pre] = wf.gitlab.glab;
  const host = wf.gitlab.host ? ["--hostname", wf.gitlab.host] : [];
  let r;
  try {
    r = await exec(expand(bin), [...pre.map(expand), "api", ...host, ...args], { timeout });
  } catch (e) {
    throw new Error(`glab did not run (${lineOf(e)}): name it in the workflow's gitlab.glab`);
  }
  if (r.code !== 0) throw new Error(`GitLab: ${lineOf(r.stderr || r.stdout)}`);
  try { return JSON.parse(r.stdout); } catch { throw new Error("GitLab answered something that is not JSON"); }
}

const lit = (s) => JSON.stringify(String(s));
const MR_FIELDS = "iid title state draft sourceBranch targetBranch webUrl diffHeadSha mergeCommitSha mergedAt updatedAt approved approvedBy { nodes { username name } } author { username name } headPipeline { status detailedStatus { label group } path } diffStats { path additions deletions }";

async function graphql(wf, query) {
  const out = await glab(wf, ["graphql", "-f", `query=${query}`]);
  if (out?.errors?.length) throw new Error(`GitLab: ${out.errors[0].message}`);
  return out?.data;
}

// The merge request of a session: the one its folder was tied to (corgi
// deploy link), else the newest of its branch (the branch it tracks, then
// its own), else one holding its head commit. null when none is found.
export async function findMr(wf, session, linked) {
  const project = lit(wf.gitlab.project);
  if (linked) {
    const d = await graphql(wf, `query { project(fullPath: ${project}) { mergeRequest(iid: ${lit(linked)}) { ${MR_FIELDS} } } }`);
    if (d?.project?.mergeRequest) return withSquash(wf, d.project.mergeRequest);
  }
  const branches = [...new Set([session.upstream, session.branch].filter(Boolean))];
  if (branches.length) {
    const d = await graphql(wf, `query { project(fullPath: ${project}) { mergeRequests(sourceBranches: [${branches.map(lit).join(", ")}], first: 5, sort: UPDATED_DESC) { nodes { ${MR_FIELDS} } } } }`);
    const nodes = d?.project?.mergeRequests?.nodes ?? [];
    const pick = branches.map((b) => nodes.find((n) => n.sourceBranch === b && n.state !== "closed") ?? nodes.find((n) => n.sourceBranch === b)).find(Boolean);
    if (pick) return withSquash(wf, pick);
  }
  if (session.head) {
    const list = await glab(wf, [`projects/${encodeURIComponent(wf.gitlab.project)}/repository/commits/${session.head}/merge_requests`]).catch(() => []);
    const iid = (Array.isArray(list) ? list : []).sort((a, b) => (b.state === "opened") - (a.state === "opened") || b.iid - a.iid)[0]?.iid;
    if (iid) {
      const d = await graphql(wf, `query { project(fullPath: ${project}) { mergeRequest(iid: ${lit(iid)}) { ${MR_FIELDS} } } }`);
      if (d?.project?.mergeRequest) return withSquash(wf, d.project.mergeRequest);
    }
  }
  return null;
}

// A merged merge request's squash commit, which GitLab's REST API alone gives.
async function withSquash(wf, mr) {
  if (mr.state !== "merged" || mr.mergeCommitSha) return mr;
  try {
    const rest = await glab(wf, [`projects/${encodeURIComponent(wf.gitlab.project)}/merge_requests/${mr.iid}`]);
    return { ...mr, squashCommitSha: rest?.squash_commit_sha ?? null, mergeCommitSha: rest?.merge_commit_sha ?? null };
  } catch {
    return mr;
  }
}

// Whether `sha` (a commit prod runs) holds `change`: their merge base is the change.
const contained = new Map();
export async function holds(wf, sha, change) {
  const key = `${sha}..${change}`;
  if (contained.has(key)) return contained.get(key);
  const base = await glab(wf, [`projects/${encodeURIComponent(wf.gitlab.project)}/repository/merge_base?refs[]=${change}&refs[]=${sha}`]);
  const yes = Boolean(base?.id) && base.id.startsWith(change.slice(0, 7)) && change.startsWith(base.id.slice(0, 7));
  contained.set(key, yes);
  return yes;
}
// The target branch as the readiness checklist needs it, for a merged
// merge request whose change is `change`: its newest commit (`head`),
// whether that holds the change, the pipeline at it (null: none ran), and a
// commit since the merge that reverts the change or one of the merge
// request's commits ("This reverts commit <sha>", as git revert writes it).
export async function mainState(wf, mr, change) {
  const p = encodeURIComponent(wf.gitlab.project), b = encodeURIComponent(mr.targetBranch);
  const branch = await glab(wf, [`projects/${p}/repository/branches/${b}`]);
  const head = branch?.commit?.id ?? null;
  if (!head) throw new Error(`GitLab names no newest commit of ${mr.targetBranch}`);
  const contains = change ? await holds(wf, head, change) : false;
  const commit = await glab(wf, [`projects/${p}/repository/commits/${head}`]);
  const pipeline = commit?.last_pipeline?.status ?? null;
  const since = mr.mergedAt ? `&since=${encodeURIComponent(mr.mergedAt)}` : "";
  const log = await glab(wf, [`projects/${p}/repository/commits?ref_name=${b}${since}&per_page=100`]);
  const ours = await glab(wf, [`projects/${p}/merge_requests/${mr.iid}/commits?per_page=100`]).catch(() => []);
  const shas = [change, mr.diffHeadSha, ...(Array.isArray(ours) ? ours : []).map((c) => c?.id)].filter(Boolean);
  const reverts = (c) => [...String(c?.message ?? "").matchAll(/This reverts commit ([0-9a-f]{7,40})/g)]
    .some((m) => shas.some((s) => s.startsWith(m[1]) || m[1].startsWith(s)));
  const revert = (Array.isArray(log) ? log : []).find(reverts) ?? null;
  return { head, contains, pipeline, revert: revert ? { id: revert.id, title: revert.title ?? "" } : null };
}

export const known = (sha, change) => (contained.has(`${sha}..${change}`) ? contained.get(`${sha}..${change}`) : null);

// The services the change touches: the workflow's `affected` command, run in
// the session's folder with the changed paths on its input (and in
// DEPLOY_CHANGED, a line each).
export async function affected(wf, folder, paths, mr) {
  const [bin, ...args] = wf.services.affected.map(expand);
  const changed = paths.join("\n");
  const script = 'printf "%s\\n" "$DEPLOY_CHANGED" | "$@"';
  const r = await exec("sh", ["-c", `DEPLOY_CHANGED=${shq(changed)} DEPLOY_MR=${shq(String(mr.iid))} DEPLOY_HEAD=${shq(mr.diffHeadSha ?? "")}; export DEPLOY_CHANGED DEPLOY_MR DEPLOY_HEAD; ${script}`, "affected", bin, ...args], { cwd: folder, timeout: 120000 });
  if (r.code !== 0) throw new Error(`The affected command failed: ${lineOf(r.stderr || r.stdout || `exit ${r.code}`)}`);
  return parseAffected(r.stdout);
}
const shq = (s) => `'${String(s).replace(/'/g, "'\\''")}'`;

// --- Jenkins ---------------------------------------------------------------------------------

const BUILD = "number,result,building,timestamp,duration,estimatedDuration,actions[causes[shortDescription],parameters[name,value],remoteUrls,lastBuiltRevision[SHA1]]";

// A job with its recent builds (each with its parameters and revision), its
// last good build and its next build's number.
export async function readJob(place, count = 15) {
  const { client } = await jenkins();
  return client.getJson(place.path, `name,nextBuildNumber,inQueue,builds[${BUILD}]{0,${count}},lastSuccessfulBuild[${BUILD}]`);
}

export async function readStages(place, number) {
  const { client } = await jenkins();
  return client.stages(place, number);
}

export async function readInputs(place, number) {
  const { client } = await jenkins();
  return client.pendingInputs(place, number);
}
