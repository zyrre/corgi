// What the Deploy panel decides, from what it read: the project's workflow
// file, the merge request, the dev and prod Jenkins jobs and what the agent
// recorded. No Herdr, GPUI or network calls here, so it runs anywhere.

import { stageState, isPaused } from "./jenkins/util.js";

// --- the workflow file ---------------------------------------------------------

const text = (v) => (typeof v === "string" ? v.trim() : "");
const list = (v) => (Array.isArray(v) ? v.filter((x) => typeof x === "string" && x.trim()).map((x) => x.trim()) : []);
const argv = (v, fallback) => (Array.isArray(v) && v.length && v.every((x) => typeof x === "string") ? v : typeof v === "string" && v.trim() ? [v.trim()] : fallback);

// A project's workflow file (`<project>.json`, README.md says what it holds),
// checked and with its defaults: { ok: true, wf } or { ok: false, error }.
export function parseWorkflow(source, project) {
  let raw;
  try { raw = JSON.parse(source); } catch (e) { return { ok: false, error: `${project}.json is not JSON: ${e.message}` }; }
  if (!raw || typeof raw !== "object") return { ok: false, error: `${project}.json holds no object` };
  const g = raw.gitlab ?? {}, j = raw.jenkins ?? {}, s = raw.services ?? {}, w = raw.watch ?? {};
  const missing = [];
  if (!text(g.project)) missing.push("gitlab.project");
  if (!text(j.dev?.folder)) missing.push("jenkins.dev.folder");
  if (!text(j.prod?.folder)) missing.push("jenkins.prod.folder");
  if (!argv(s.affected, null)) missing.push("services.affected");
  if (missing.length) return { ok: false, error: `${project}.json lacks ${missing.join(", ")}` };
  const units = {};
  for (const [service, jobs] of Object.entries(s.units ?? {})) {
    const entries = Object.entries(jobs && typeof jobs === "object" ? jobs : {}).filter(([u, job]) => text(u) && text(job));
    if (entries.length) units[service] = entries.map(([unit, job]) => ({ unit, job }));
  }
  // Hints for the agent that investigates a merge request's deploy order
  // (the order itself is the agent's, per merge request): strings, or an
  // older file's `order` rules ({ service, why }) as hints.
  const hint = (r) => (typeof r === "string" ? r.trim() : r && text(r.service) ? (text(r.why) ? `${text(r.service)}: ${text(r.why)}` : text(r.service)) : "");
  const orderHints = [...(Array.isArray(raw.orderHints) ? raw.orderHints : typeof raw.orderHints === "string" ? [raw.orderHints] : []), ...(Array.isArray(raw.order) ? raw.order : [])]
    .map(hint).filter((h) => h && h !== "*");
  return {
    ok: true,
    wf: {
      project,
      gitlab: { host: text(g.host), project: text(g.project), glab: argv(g.glab, ["glab"]) },
      jenkins: {
        repo: text(j.repo) || text(g.project),
        dev: { folder: text(j.dev.folder), branchParameter: text(j.dev.branchParameter) || "gitBranch" },
        prod: {
          folder: text(j.prod.folder),
          input: text(j.prod.input),
          deployStage: text(j.prod.deployStage),
          stages: list(j.prod.stages),
        },
      },
      services: { affected: argv(s.affected, null), job: text(s.job) || "{service}", units },
      orderHints,
      watch: { during: text(w.during), after: text(w.after) },
      prompt: text(raw.prompt),
    },
  };
}

// --- services, units and their order ------------------------------------------

// What the workflow's `affected` command printed: a service a line, with what
// made it one after a tab. Blank lines and `#` comments are skipped.
export function parseAffected(stdout) {
  const seen = new Map();
  for (const line of String(stdout ?? "").split("\n")) {
    if (!line.trim() || line.trim().startsWith("#")) continue;
    const [service, ...why] = line.split("\t");
    if (service.trim() && !seen.has(service.trim())) seen.set(service.trim(), why.join(" ").trim());
  }
  return [...seen].map(([service, why]) => ({ service, why }));
}

// The deploy units of the services: one per Jenkins job, a service with
// several jobs (`services.units`) giving one each.
export function unitsOf(wf, services) {
  return services.flatMap(({ service, why }) => (wf.services.units[service] ?? [{ unit: service, job: wf.services.job.replaceAll("{service}", service) }])
    .map(({ unit, job }) => ({ unit, service, job, why })));
}

// The deploy order of a merge request, as its agent investigated and
// recorded it (`corgi deploy record --step order`), over the units the
// change touches (`affected`, from the workflow's command):
//   state     none (never asked), asked, investigating, recorded
//   ordered   whether there is an order to deploy by
//   units     the agent's units first to last, each with `orderWhy`, then
//             the touched units it left out (`left: true`); without an
//             order, the touched units by name
//   manual    the steps a person takes, each saying when
//   commit, stale (the merge request's head moved since), at, summary
// A unit the agent names that the change does not touch is taken as it
// names it: a service of several units gives each.
export function orderOf(wf, affected, record, mr) {
  const o = record?.order ?? null;
  const placed = (o?.units ?? []).filter((p) => p?.unit);
  const base = {
    state: o?.state ?? "none",
    manual: o?.manual ?? [],
    commit: o?.commit ?? null,
    at: (o?.at ?? 0) * 1000,
    summary: o?.summary ?? "",
    stale: Boolean(placed.length && o?.commit && mr?.diffHeadSha) && !same(o.commit, mr.diffHeadSha),
  };
  if (!placed.length) {
    return { ...base, ordered: false, units: [...affected].sort((a, b) => a.unit.localeCompare(b.unit)).map((u) => ({ ...u, orderWhy: "" })) };
  }
  const out = [];
  const seen = new Set();
  for (const p of placed) {
    const known = affected.filter((u) => u.unit === p.unit || u.service === p.unit);
    const units = known.length ? known : unitsOf(wf, [{ service: p.unit, why: "" }]);
    for (const u of units) {
      if (seen.has(u.unit)) continue;
      seen.add(u.unit);
      out.push({ ...u, orderWhy: p.why ?? "", extra: !known.length });
    }
  }
  const left = affected.filter((u) => !seen.has(u.unit)).map((u) => ({ ...u, orderWhy: "", left: true }));
  return { ...base, ordered: true, units: [...out, ...left] };
}

const enc = encodeURIComponent;
export const placeOf = (folder, job) => ({ path: `/job/${enc(folder)}/job/${enc(job)}`, label: `${folder}/${job}` });

// --- Jenkins builds ---------------------------------------------------------------

// The commit of the project a build checked out: of its git data (a build has
// one per repository it fetched, the pipeline's library too), the one whose
// remote names `repo`.
export function revisionOf(build, repo) {
  const data = (build?.actions ?? []).filter((a) => a?.lastBuiltRevision?.SHA1);
  const ours = data.find((a) => (a.remoteUrls ?? []).some((u) => repo && String(u).replace(/\.git$/, "").endsWith(repo)));
  return (ours ?? (data.length === 1 ? data[0] : null))?.lastBuiltRevision.SHA1 ?? null;
}

export const paramOf = (build, name) => (build?.actions ?? []).flatMap((a) => a?.parameters ?? []).find((p) => p?.name === name)?.value ?? null;

export const short = (sha) => String(sha ?? "").slice(0, 7);
const same = (a, b) => Boolean(a && b) && (a.startsWith(b) || b.startsWith(a));

// --- the merge request -------------------------------------------------------------

// open, draft, merged or closed.
export function mrState(mr) {
  if (!mr) return "none";
  if (mr.state === "merged") return "merged";
  if (mr.state === "closed" || mr.state === "locked") return "closed";
  return mr.draft ? "draft" : "open";
}

// The commit on the target branch that brings the change in: the merge
// commit, else the squash commit (REST alone gives it), else its head (a
// fast-forward or rebase merge).
export const changeCommit = (mr) => mr?.mergeCommitSha || mr?.squashCommitSha || mr?.diffHeadSha || null;

// The pipeline's state as a word: running, success, failed, canceled, …
export function pipelineState(mr) {
  const p = mr?.headPipeline;
  if (!p) return "none";
  const s = String(p.status ?? "").toLowerCase();
  if (["running", "pending", "preparing", "waiting_for_resource", "created", "scheduled"].includes(s)) return "running";
  if (s === "success") return "success";
  if (s === "failed") return "failed";
  if (s === "canceled" || s === "skipped") return "canceled";
  if (s === "manual") return "manual";
  return s || "none";
}

// --- dev ------------------------------------------------------------------------------

// Whether dev runs the merge request's head, by the dev job's last builds
// (newest first, each with its parameters and revision):
//   running   a build of the branch runs now
//   current   dev's last good build is the branch at its head
//   older     … the branch at an older commit
//   replaced  the branch was on dev, but another build came after it
//   failed    the branch's last build failed, and dev runs something else
//   none      no build of the branch among those read
export function devState(wf, mr, builds) {
  const branch = mr?.sourceBranch, head = mr?.diffHeadSha, param = wf.jenkins.dev.branchParameter, repo = wf.jenkins.repo;
  const all = (builds ?? []).filter(Boolean);
  const ofBranch = all.filter((b) => paramOf(b, param) === branch);
  const latest = ofBranch[0] ?? null;
  if (!latest) return { state: "none", build: null, sha: null };
  const sha = revisionOf(latest, repo);
  if (latest.building) return { state: "running", build: latest, sha };
  const lastGood = all.find((b) => !b.building && b.result === "SUCCESS");
  if (lastGood && lastGood !== latest && lastGood.number > latest.number) return { state: "replaced", build: latest, sha, by: paramOf(lastGood, param) };
  if (latest.result !== "SUCCESS") return { state: "failed", build: latest, sha };
  return { state: same(sha, head) ? "current" : "older", build: latest, sha };
}

// The dev test as the agent recorded it, against the head: none, testing,
// passed or failed, `stale` when it tested another commit.
export function testState(mr, record) {
  const t = record?.dev_test;
  if (!t) return { state: "none" };
  const stale = Boolean(t.commit && mr?.diffHeadSha) && !same(t.commit, mr.diffHeadSha);
  return { state: t.state, summary: t.summary ?? "", at: (t.at ?? 0) * 1000, commit: t.commit ?? null, stale };
}

// The dev part as one state for the road: done (every unit runs the head and
// the test passed on it), failed, running (a build or the test), todo.
export function devStep(devs, test) {
  if (!devs.length) return "todo";
  if (test.state === "failed" && !test.stale) return "failed";
  if (devs.some((d) => d.state === "running") || (test.state === "testing" && !test.stale)) return "running";
  if (devs.every((d) => d.state === "current") && test.state === "passed" && !test.stale) return "done";
  return "todo";
}

// --- prod ------------------------------------------------------------------------------

// What a stage's name says: the input step, the roll-out to prod.
export const isInputStage = (wf, name) => (wf.jenkins.prod.input ? name === wf.jenkins.prod.input : false);
export const isProdStage = (wf, name) => (wf.jenkins.prod.deployStage ? name === wf.jenkins.prod.deployStage : /prod/i.test(name ?? ""));

// The track of a prod build: its stages so far (Pipeline Stage View), then
// the rest of the workflow's `prod.stages` still to come, as "pending".
export function track(wf, describe) {
  const seen = (describe?.stages ?? []).filter((s) => s?.name).map((s) => ({ name: s.name, state: stageState(s.status), error: s.error?.message ?? "", start: s.startTimeMillis ?? 0 }));
  const names = new Set(seen.map((s) => s.name));
  const ended = describe && !["IN_PROGRESS", "PAUSED_PENDING_INPUT", "QUEUED", "NOT_EXECUTED"].includes(describe.status) && describe.status;
  const rest = ended ? [] : wf.jenkins.prod.stages.filter((n) => !names.has(n)).map((name) => ({ name, state: "pending", error: "", start: 0 }));
  return [...seen, ...rest];
}

// One unit's prod deploy, as the panel shows it. `job`: the prod job as read
// (its recent builds and last good build), `stages`: the describe of the
// build shown, `contains(sha)`: whether a prod commit holds the change (true,
// false, or null while unknown), `steps`: the unit's record.
//   phase: blocked (not merged), ready, queued, running, waiting (at the
//   input: the person's turn), prod (rolling out to prod), verifying (done;
//   the agent checks), verified, unconfirmed, regressions, failed, aborted,
//   inprod (prod already runs the change; nothing to do)
export function prodState(wf, mr, unit, job, stages, contains, steps = {}) {
  const merged = mrState(mr) === "merged";
  const builds = job?.builds ?? [];
  const goodSha = revisionOf(job?.lastSuccessfulBuild, wf.jenkins.repo);
  const inProd = merged && goodSha ? contains(goodSha) : false;
  const started = steps.deploy?.build ?? null;
  const mine = started ? builds.find((b) => b.number === started) ?? null : null;
  const other = !mine && builds[0]?.building ? builds[0] : null;
  const build = mine ?? other;
  const base = { unit, build, ours: Boolean(mine), queued: Boolean(started && !mine), inProd, goodSha, steps };
  if (started && !mine && !(builds[0]?.number > started)) return { ...base, phase: "queued" };
  if (build?.building) {
    const t = track(wf, stages);
    const at = t.find((s) => s.state === "running" || s.state === "paused");
    if (isPaused(stages)) return { ...base, phase: "waiting", track: t, stage: at?.name ?? "" };
    return { ...base, phase: at && isProdStage(wf, at.name) ? "prod" : "running", track: t, stage: at?.name ?? "" };
  }
  if (mine) {
    const t = track(wf, stages);
    if (mine.result === "ABORTED") return { ...base, phase: "aborted", track: t };
    if (mine.result !== "SUCCESS") return { ...base, phase: "failed", track: t };
    const v = steps.verify;
    const verdict = !v || v.at * 1000 < mine.timestamp ? "verifying" : v.state === "ok" ? "verified" : v.state === "unconfirmed" ? "unconfirmed" : v.state === "regressions" ? "regressions" : "verifying";
    return { ...base, phase: verdict, track: t };
  }
  if (inProd) return { ...base, phase: "inprod" };
  if (!merged) return { ...base, phase: "blocked" };
  // Not read yet: what prod runs is not known, so nothing is ready.
  if (!job) return { ...base, phase: "checking" };
  return { ...base, phase: inProd === null ? "checking" : "ready" };
}

// Whether a unit's phase waits for the person, is busy, or is settled.
export const WAITS = new Set(["waiting", "ready"]);
export const BUSY = new Set(["queued", "running", "prod", "verifying", "checking"]);

// --- the road and the headline -----------------------------------------------------------

// The four steps, each done, running, you (waits for the person), failed or todo.
export function road(mr, dev, prods) {
  const s = mrState(mr);
  const mrStep = s === "merged" ? "done" : s === "closed" ? "failed" : mr?.approved ? "you" : s === "none" ? "todo" : "running";
  const phases = prods.map((p) => p.phase);
  const prodStep = !prods.length || s !== "merged" ? "todo"
    : phases.some((p) => p === "failed" || p === "aborted") ? "failed"
      : phases.some((p) => WAITS.has(p)) ? "you"
        : phases.some((p) => ["queued", "running", "prod", "checking"].includes(p)) ? "running"
          : "done";
  const verifyStep = !prods.length || prodStep === "todo" ? "todo"
    : phases.some((p) => p === "regressions") ? "failed"
      : phases.every((p) => ["verified", "unconfirmed", "inprod"].includes(p)) ? "done"
        : phases.some((p) => p === "verifying") ? "running" : "todo";
  return [
    { key: "mr", label: "MR", state: mrStep },
    { key: "dev", label: "Dev", state: dev },
    { key: "prod", label: "Prod", state: prodStep },
    { key: "verify", label: "Verified", state: verifyStep },
  ];
}

// The one line a glance takes in: { tone: ok | you | busy | bad | quiet, icon, text }.
export function headline(mr, prods, branch, test = null, order = null) {
  const s = mrState(mr);
  if (s === "none") return { tone: "quiet", icon: "git-branch", text: branch ? `No merge request for ${branch}` : "No merge request" };
  if (s === "closed") return { tone: "quiet", icon: "failed", text: `!${mr.iid} is closed` };
  const waiting = prods.find((p) => p.phase === "waiting");
  if (waiting) return { tone: "you", icon: "paused", text: `${waiting.unit} waits for your approval` };
  const bad = prods.find((p) => p.phase === "regressions");
  if (bad) return { tone: "bad", icon: "shield-alert", text: `Regressions found in ${bad.unit}` };
  const failed = prods.find((p) => p.phase === "failed" || p.phase === "aborted");
  if (failed) return { tone: "bad", icon: "failed", text: `${failed.unit}: prod deploy ${failed.phase === "aborted" ? "rejected" : "failed"}` };
  const prod = prods.find((p) => p.phase === "prod");
  if (prod) return { tone: "busy", icon: "rocket", text: `Deploying ${prod.unit} to prod` };
  const running = prods.find((p) => p.phase === "running" || p.phase === "queued");
  if (running) return { tone: "busy", icon: "rocket", text: `${running.unit}: deploy running` };
  const verifying = prods.find((p) => p.phase === "verifying");
  if (verifying) return { tone: "busy", icon: "eye", text: `Agent verifying ${verifying.unit}` };
  if (s !== "merged") {
    if (test?.state === "failed" && !test.stale) return { tone: "bad", icon: "flask", text: `Dev test failed on ${short(mr.diffHeadSha)}` };
    if (s === "draft") return { tone: "quiet", icon: "git-pull-request", text: `!${mr.iid} is a draft` };
    return mr.approved ? { tone: "you", icon: "user-check", text: `!${mr.iid} approved: merge it to deploy` } : { tone: "quiet", icon: "git-pull-request", text: `!${mr.iid} waits for approval` };
  }
  const ready = prods.filter((p) => p.phase === "ready");
  if (ready.length && order && !order.ordered) {
    return order.state === "asked" || order.state === "investigating"
      ? { tone: "busy", icon: "bot", text: "Agent investigating the deploy order" }
      : { tone: "you", icon: "bot", text: "Deploy order not investigated: ask the agent" };
  }
  if (ready.length) return { tone: "you", icon: "rocket", text: `${ready.length} service${ready.length === 1 ? "" : "s"} to deploy: ${ready[0].unit} next` };
  if (prods.some((p) => p.phase === "checking")) return { tone: "busy", icon: "rocket", text: "Checking what prod runs" };
  if (prods.length && prods.every((p) => ["verified", "inprod", "unconfirmed"].includes(p.phase))) {
    return prods.some((p) => p.phase === "unconfirmed") ? { tone: "ok", icon: "shield-check", text: "Deployed; no regressions, change not confirmed" } : { tone: "ok", icon: "shield-check", text: "All deployed and verified" };
  }
  return { tone: "quiet", icon: "git-merge", text: `!${mr.iid} merged` };
}

// --- the prompt -----------------------------------------------------------------------

const fill = (template, values) => String(template ?? "").replace(/\{(\w+)\}/g, (all, k) => (k in values ? String(values[k]) : all));
const flat = (s) => String(s ?? "").replace(/\s+/g, " ").trim();

// The `[deploy]` line asking the session's agent to investigate the merge
// request's deploy order and record it. One line.
export function orderPrompt({ wf, mr, units, root }) {
  const record = `corgi deploy record --project ${root} --mr ${mr.iid} --step order`;
  const names = [...new Set(units.map((u) => u.unit))];
  return flat([
    `[deploy] Please investigate the prod deploy order of !${mr.iid} "${flat(mr.title)}" (${mrState(mr)}, head ${short(mr.diffHeadSha)}).`,
    `Its change touches ${names.length ? names.join(", ") : "no service"} (the workflow's check of what it changes; correct it if you find it wrong).`,
    "Work out which to deploy, in what order and why: dependencies between them (who writes what the others read, APIs and messages between them), database migrations and which service applies them, config or secrets a service needs before it starts, other open or just-merged merge requests and prod deploys in progress or due that could interfere, and anything a person must do by hand.",
    wf.orderHints.length ? `Hints for this project: ${wf.orderHints.join("; ")}.` : "",
    `Record it, every service to deploy, first to last: ${record} --state recorded --commit ${mr.diffHeadSha} --order <service>=<why it goes here> (one --order each) --manual "<a step a person takes, and when>" (one each, if any) --summary "<1-2 lines>".`,
    `While you work on it: ${record} --state investigating. The Deploy panel shows the order and starts no deploy until it is recorded.`,
  ].join(" "));
}

// The `[deploy]` line typed into the session's agent when its prod deploy
// starts: what was started, what to do, and how to record it. One line, as
// Corgi's own lines are.
export function promptFor({ wf, mr, unit, job, build, url, root }) {
  const values = { service: unit.service, unit: unit.unit, job, build, mr: mr.iid, branch: mr.sourceBranch };
  const stages = wf.jenkins.prod.stages.length ? wf.jenkins.prod.stages.join(" → ") : "its stages";
  const input = wf.jenkins.prod.input ? ` The user answers its "${wf.jenkins.prod.input}" step (Approve or Reject) in the Deploy panel.` : "";
  const record = `corgi deploy record --project ${root} --mr ${mr.iid}`;
  return flat([
    `[deploy] The prod deploy of ${unit.unit} started for !${mr.iid} "${flat(mr.title)}" (merged as ${short(changeCommit(mr))}): Jenkins ${wf.jenkins.prod.folder}/${job} #${build}, ${url}`,
    `1) Start the watchers for ${unit.unit} now${wf.watch.during ? `: ${fill(wf.watch.during, values)}` : "."}`,
    `Record them: ${record} --service ${unit.unit} --step watch --state watching --summary "<what you watch>".`,
    `2) Follow the build: ${stages}.${input}`,
    `3) When it is done, check ${unit.unit} for regressions and errors${wf.watch.after ? ` (${fill(wf.watch.after, values)})` : ""}, and confirm the intended change works if you can.`,
    `Record the verdict at once and when it changes: ${record} --service ${unit.unit} --step verify --state verifying|ok|unconfirmed|regressions --summary "<1-2 lines: what you checked and found>"; ok means no regressions and the change seen working, unconfirmed no regressions but the change not seen.`,
    `Stop the watchers when done (--step watch --state stopped).`,
    `A dev test is recorded the same way: --step dev-test --state testing|passed|failed --commit <sha> --summary "<1-2 lines>" (no --service).`,
    wf.prompt ? fill(wf.prompt, values) : "",
  ].join(" "));
}
