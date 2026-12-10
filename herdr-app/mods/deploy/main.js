// Deploy in the Herdr app: for the agent session in focus, the whole road
// from its merge request to a verified prod deploy, at a glance. Four steps
// (MR, Dev, Prod, Verified) with a line on top saying where it stands and
// whether something waits for you; then the merge request (state, approvals,
// pipeline), the dev deploy and test (does dev run the head; what the agent's
// test found), and each service the change needs redeployed to prod, in the
// workflow's order, with its own controls: Start deploy, then Approve and
// Reject while its Jenkins build waits at the input step. Start deploy also
// tells the session's agent (a `[deploy]` line typed into it), which starts
// its watchers, follows the build and records its verdict with `corgi
// deploy record`; what it records shows here.
//
// Everything project-specific comes from the project's workflow file
// (~/.config/corgi/deploy/<project>.json, README.md says what it holds):
// GitLab's project and how to run glab, the Jenkins folders, how a service
// maps to its jobs, how to find the services a change touches, the deploy
// order and what to watch. Jenkins is reached with the Jenkins mod's client
// and settings (jenkins/api.js is its api.js); GitLab is only read.

import { View, div, svg } from "gpui-kit";
import { v_flex, h_flex, ScrollHandle } from "gpui-base";
import { theme, focused, agents, panes, props as given, nextCommand, layout } from "herdr";
import {
  store, loadDeploySettings, readSession, readWorkflow, findMr, affected, readJob, readStages, readInputs,
  corgi, holds, known, jenkins, lineOf, mainState,
} from "./sources.js";
import * as M from "./model.js";
import { ago, span, explain, inputFields } from "./jenkins/util.js";
import { icon, toneColor, spinner, glyph, badge, road, stepDot, stageBar, stageList, iconButton, pill, card, line } from "./ui.js";

const SECOND = 1000;
// How often each thing is read while the panel shows (hidden: HIDDEN_EVERY at most).
const EVERY = {
  session: 15 * SECOND, link: 15 * SECOND, workflow: 30 * SECOND, mr: 30 * SECOND, record: 5 * SECOND,
  affected: 10 * 60 * SECOND, dev: 30 * SECOND, prod: 20 * SECOND, prodBusy: 4 * SECOND, stages: 4 * SECOND,
  inputs: 5 * SECOND, holds: 60 * SECOND,
};
const HIDDEN_EVERY = 3 * 60 * SECOND;
// How long ago, in words: "5m ago", or "just now".
const since = (ms, now = Date.now()) => { const a = ago(ms, now); return a === "now" ? "just now" : `${a} ago`; };
const readOnly = () => store.settings?.readOnly === true;
const BLOCK = "deploy-panel";

// Whether the layout shows this panel: its block is the stack's shown child
// and the panel's column is not hidden. True where it is not in a stack (a
// tab, an overlay).
function shows(tree = layout()) {
  let found = null, stack = null;
  const walk = (node, parent) => {
    if (!node || typeof node !== "object" || found) return;
    if (node.id === BLOCK) { found = node; stack = parent; return; }
    for (const child of node.children ?? []) walk(child, node);
  };
  walk(tree, null);
  if (!found) return true;
  if (found.hidden) return false;
  const column = (() => { let c = null; const w = (n) => { if (!n || c) return; if (n.id === "panel") c = n; for (const x of n.children ?? []) w(x); }; w(tree); return c; })();
  if (column?.hidden) return false;
  return !stack?.children || (stack.active ?? stack.children[0]?.id) === BLOCK;
}

export default class Deploy extends View {
  init(initial, cx) {
    let p = null;
    try { p = given(); } catch { /* no props where it is not a block */ }
    this.panel = Boolean((p ?? initial)?.panel);
    this.agent = null; // the agent followed: the focused one, kept while focus is elsewhere
    this.notice = null; // { tone: ok | error, text, retell? }
    this.confirm = null; // a Reject being asked about: { unit, place, number, input }
    this.busy = {}; // unit -> "start" | "approve" | "reject" | "tell"
    this.started = {}; // unit -> { build, at, key }: a Start not yet in the record, shown at once
    this.drawn = -1;
    this.lastDraw = 0;
    this.hidden = false;
    this.scroll = ScrollHandle.new(); // the body's place, kept across frames
    cx.spawn(async (cx) => {
      await loadDeploySettings();
      this.tick(cx, true);
      cx.notify();
    });
    cx.timer.every(SECOND, (cx) => this.tick(cx));
    cx.spawn(async (cx) => {
      for (;;) {
        let command;
        try { command = await nextCommand(); } catch { return; }
        if (command === "refresh") this.refresh(cx);
        cx.notify();
      }
    });
  }

  // --- what is read -------------------------------------------------------------------

  every(kind) {
    return this.hidden ? Math.max(EVERY[kind], HIDDEN_EVERY) : EVERY[kind];
  }

  // The agent the panel is for: the focused terminal when it is an agent's;
  // else the one it was for (focus on the panel itself, a shell, a mod).
  follow() {
    const t = focused()?.terminal ?? null;
    const list = agents();
    if (t && list.some((a) => a.address === t)) this.agent = t;
    if (this.agent && !list.some((a) => a.address === this.agent)) this.agent = null;
    return this.agent;
  }

  folderOf(address) {
    return panes().find((p) => p.terminal === address)?.cwd ?? null;
  }

  // Everything the panel shows, as far as it has been read, reading what is
  // due. Called by the timer and by render (which reads nothing: `quiet`).
  state(quiet = false) {
    const read = (key, kind, fn, opts) => (quiet ? store.peek(key) : store.read(key, this.every(kind), fn, opts));
    const s = { agent: this.agent };
    if (!s.agent) return s;
    s.cwd = this.folderOf(s.agent);
    if (!s.cwd) return s;
    s.sessionE = read(`session:${s.cwd}`, "session", () => readSession(s.cwd));
    s.session = s.sessionE?.data;
    if (!s.session?.top) return s;
    const { project, top, root } = s.session;
    s.workflowE = read(`workflow:${project}`, "workflow", () => readWorkflow(project));
    const w = s.workflowE?.data;
    if (!w?.ok) return s;
    s.wf = w.wf;
    s.linkE = read(`link:${project}:${top}`, "link", async () => JSON.parse(await corgi(["show", "--project", root, "--folder", top, "--json"]))?.mr ?? null);
    if (s.linkE?.data === undefined && !s.linkE?.error) return s;
    const linked = s.linkE?.data ?? null;
    const mrKey = `mr:${project}:${top}:${s.session.upstream ?? ""}:${s.session.branch ?? ""}:${linked ?? ""}`;
    s.mrE = read(mrKey, "mr", () => findMr(s.wf, s.session, linked));
    s.mr = s.mrE?.data ?? null;
    if (!s.mr) return s;
    const iid = s.mr.iid;
    s.recordE = read(`record:${project}:${iid}`, "record", async () => JSON.parse(await corgi(["show", "--project", root, "--mr", String(iid), "--json"])));
    s.record = s.recordE?.data ?? null;
    s.test = M.testState(s.mr, s.record);
    // Readiness: a merged merge request's target branch, read once a minute.
    const change = M.changeCommit(s.mr);
    if (s.mr.state === "merged") s.mainE = read(`main:${project}:${iid}:${change}`, "holds", () => mainState(s.wf, s.mr, change));
    s.ready = M.readiness(s.mr, s.test, s.mainE?.data, s.mainE?.error ?? null);
    const paths = (s.mr.diffStats ?? []).map((d) => d.path).filter(Boolean);
    s.affectedE = read(`affected:${project}:${iid}:${s.mr.diffHeadSha}:${top}`, "affected", () => affected(s.wf, top, paths, s.mr));
    const services = s.affectedE?.data;
    if (!services) return s;
    // The order is the agent's, per merge request; until it records one the
    // touched units are listed by name, and none can be started.
    s.order = M.orderOf(s.wf, M.unitsOf(s.wf, services), s.record, s.mr);
    s.units = s.order.units;
    s.rows = s.units.map((unit) => {
      const devPlace = M.placeOf(s.wf.jenkins.dev.folder, unit.job);
      const prodPlace = M.placeOf(s.wf.jenkins.prod.folder, unit.job);
      const devE = read(`dev:${devPlace.path}`, "dev", () => readJob(devPlace, 12));
      const steps = this.stepsOf(s.record, unit.unit, project, iid);
      const prodE = store.peek(`prod:${prodPlace.path}`);
      const busy = Boolean(steps.deploy && !prodE?.data?.builds?.some((b) => b.number === steps.deploy.build && !b.building)) || Boolean(prodE?.data?.builds?.[0]?.building);
      const prodRead = read(`prod:${prodPlace.path}`, busy ? "prodBusy" : "prod", () => readJob(prodPlace, 6));
      const job = prodRead?.data ?? null;
      const shown = (steps.deploy?.build && job?.builds?.find((b) => b.number === steps.deploy.build)) || (job?.builds?.[0]?.building ? job.builds[0] : null);
      let stagesE = null, inputsE = null;
      if (shown) {
        const key = `${prodPlace.path}/${shown.number}`;
        // A finished build's stages are read once more after it ends: the last read may be from while it ran.
        const seen = store.peek(`stages:${key}`)?.data;
        const current = seen && !["IN_PROGRESS", "PAUSED_PENDING_INPUT", "QUEUED"].includes(seen.status);
        stagesE = shown.building || !current ? read(`stages:${key}`, "stages", () => readStages(prodPlace, shown.number)) : store.peek(`stages:${key}`);
        if (shown.building && stagesE?.data && (stagesE.data.status === "PAUSED_PENDING_INPUT" || (stagesE.data.stages ?? []).some((x) => x.status === "PAUSED_PENDING_INPUT"))) {
          inputsE = read(`inputs:${key}`, "inputs", () => readInputs(prodPlace, shown.number));
        }
      }
      const goodSha = M.revisionOf(job?.lastSuccessfulBuild, s.wf.jenkins.repo);
      if (goodSha && change && s.mr.state === "merged" && known(goodSha, change) === null && !quiet) {
        store.read(`holds:${goodSha}..${change}`, EVERY.holds, () => holds(s.wf, goodSha, change));
      }
      const contains = (sha) => known(sha, change);
      const prod = M.prodState(s.wf, s.mr, unit.unit, job, stagesE?.data ?? null, contains, steps);
      return {
        unit, devPlace, prodPlace, devE, prodE: prodRead, stagesE, inputsE,
        // Not read yet, or failed: said so, never "not on dev".
        dev: devE?.data ? M.devState(s.wf, s.mr, devE.data.builds) : { state: devE?.error ? "error" : "reading", error: devE?.error ?? null, build: null, sha: null },
        prod: { ...prod, inputs: inputsE?.data ?? null },
      };
    });
    return s;
  }

  // A unit's steps as recorded, with a Start not recorded yet put in.
  stepsOf(record, unit, project, iid) {
    const steps = { ...(record?.services?.[unit] ?? {}) };
    const mine = this.started[unit];
    if (mine && mine.key === `${project}:${iid}` && (!steps.deploy || steps.deploy.build !== mine.build)) {
      steps.deploy = { state: "started", build: mine.build, at: Math.floor(mine.at / 1000), summary: "" };
    }
    return steps;
  }

  tick(cx, force = false) {
    const was = this.agent;
    this.follow();
    let hidden = this.hidden;
    try { hidden = !shows(); } catch { hidden = false; }
    const changed = was !== this.agent || hidden !== this.hidden;
    this.hidden = hidden;
    if (this.hidden && !force && Date.now() - this.lastDraw < HIDDEN_EVERY && !changed) return;
    this.state(false);
    if (force || changed || store.version !== this.drawn || Date.now() - this.lastDraw > 5000) {
      this.drawn = store.version;
      this.lastDraw = Date.now();
      cx.notify();
    }
  }

  refresh(cx) {
    store.forget("");
    this.tick(cx, true);
  }

  // --- acting ---------------------------------------------------------------------------

  // Start deploy: the prod job is built, the start recorded, and the
  // session's agent told what to do, once.
  start(s, row, cx) {
    const { unit, prodPlace } = row;
    if (this.busy[unit.unit] || readOnly() || !s.ready?.ready) return;
    const mr = s.mr, wf = s.wf, agent = s.agent, root = s.session.root, top = s.session.top, project = s.session.project;
    this.busy[unit.unit] = "start";
    this.notice = null;
    cx.spawn(async (cx) => {
      let number = null;
      try {
        const { client } = await jenkins();
        const job = await readJob(prodPlace, 1);
        number = job?.nextBuildNumber ?? ((job?.builds?.[0]?.number ?? 0) + 1);
        await client.trigger(prodPlace, null);
        this.started[unit.unit] = { build: number, at: Date.now(), key: `${project}:${mr.iid}` };
        store.read(`prod:${prodPlace.path}`, 0, () => readJob(prodPlace, 6), { force: true });
      } catch (e) {
        this.notice = { tone: "error", text: explain(e, `start ${prodPlace.label}`, (await jenkins().catch(() => null))?.user) };
        this.busy[unit.unit] = null;
        cx.notify();
        return;
      }
      cx.notify();
      try {
        await corgi(["record", "--project", root, "--mr", String(mr.iid), "--step", "deploy", "--service", unit.unit, "--state", "started", "--build", String(number), "--folder", top, "--summary", `Started from the Deploy panel: ${prodPlace.label} #${number}`]);
      } catch (e) {
        this.notice = { tone: "error", text: `Started ${prodPlace.label} #${number}, but could not record it: ${lineOf(e)}` };
      }
      const { client } = await jenkins();
      const text = M.promptFor({ wf, mr, unit, job: unit.job, build: number, url: client.page(prodPlace, number), root });
      await this.tell({ agent, text, unit: unit.unit, root, mr, number, label: prodPlace.label }, cx);
      store.read(`record:${project}:${mr.iid}`, 0, async () => JSON.parse(await corgi(["show", "--project", root, "--mr", String(mr.iid), "--json"])), { force: true });
      this.busy[unit.unit] = null;
      cx.notify();
    });
    cx.notify();
  }

  // Types the `[deploy]` line into the agent; a draft in its box (or a gone
  // agent) leaves a notice with Tell again.
  async tell(job, cx) {
    this.busy[job.unit] = "tell";
    cx.notify();
    const order = job.kind === "order";
    try {
      const out = JSON.parse(await corgi(["tell", "--terminal", job.agent, "--text", job.text, "--json"]));
      const note = out?.note ? `: ${out.note}` : ".";
      if (order) {
        await corgi(["record", "--project", job.root, "--mr", String(job.mr.iid), "--step", "order", "--state", "asked", "--commit", job.mr.diffHeadSha ?? "", "--folder", job.top, "--summary", `Asked ${job.agent} from the Deploy panel`]).catch(() => null);
        this.notice = { tone: "ok", text: `Asked the agent (${job.agent}) for !${job.mr.iid}'s deploy order${note}` };
      } else {
        await corgi(["record", "--project", job.root, "--mr", String(job.mr.iid), "--step", "deploy", "--service", job.unit, "--state", "told", "--build", String(job.number), "--summary", `Told ${job.agent}`]).catch(() => null);
        if (!this.notice) this.notice = { tone: "ok", text: `Started ${job.label} #${job.number} and told the agent (${job.agent})${note}` };
      }
    } catch (e) {
      this.notice = { tone: "error", text: order ? `The agent was not asked for the deploy order: ${lineOf(e)}` : `Started ${job.label} #${job.number}, but the agent was not told: ${lineOf(e)}`, retell: job };
    }
  }

  // Ask agent for deploy order: one `[deploy]` line asking the session's
  // agent to investigate this merge request's deploy order and record it.
  askOrder(s, cx) {
    if (this.busy.order || readOnly() || !s.order) return;
    const job = {
      kind: "order", unit: "order", agent: s.agent, root: s.session.root, top: s.session.top, mr: s.mr,
      text: M.orderPrompt({ wf: s.wf, mr: s.mr, units: s.units.filter((u) => !u.left), root: s.session.root }),
    };
    this.notice = null;
    cx.spawn(async (cx) => {
      await this.tell(job, cx);
      this.busy.order = null;
      store.read(`record:${s.session.project}:${s.mr.iid}`, 0, async () => JSON.parse(await corgi(["show", "--project", job.root, "--mr", String(s.mr.iid), "--json"])), { force: true });
      cx.notify();
    });
    cx.notify();
  }

  retell(cx) {
    const job = this.notice?.retell;
    if (!job || this.busy[job.unit]) return;
    this.notice = null;
    cx.spawn(async (cx) => {
      await this.tell(job, cx);
      this.busy[job.unit] = null;
      store.forget("record:");
      cx.notify();
    });
  }

  // Approve: the input step's proceed, as Jenkins' own Proceed. One that
  // asks for values is answered in Jenkins itself.
  approve(row, input, cx) {
    const { unit, prodPlace } = row, number = row.prod.build.number;
    if (this.busy[unit.unit] || readOnly()) return;
    if (inputFields(input).length) {
      jenkins().then(({ client }) => cx.open_url(`${client.page(prodPlace, number)}input/`)).catch(() => null);
      return;
    }
    this.busy[unit.unit] = "approve";
    this.notice = null;
    cx.spawn(async (cx) => {
      try {
        const { client } = await jenkins();
        await client.proceed(prodPlace, number, input, []);
        this.notice = { tone: "ok", text: `Approved ${unit.unit}: #${number} goes on to prod.` };
      } catch (e) {
        this.notice = { tone: "error", text: e?.kind === "missing" ? `#${number} of ${prodPlace.label} waits at no input any more: it was answered, or the build ended.` : explain(e, `approve #${number} of ${prodPlace.label}`, (await jenkins().catch(() => null))?.user) };
      }
      this.answered(row);
      this.busy[unit.unit] = null;
      cx.notify();
    });
    cx.notify();
  }

  askReject(row, input, cx) {
    this.confirm = { unit: row.unit.unit, place: row.prodPlace, number: row.prod.build.number, input, row };
    cx.notify();
  }

  // Reject, once asked: Jenkins ends the build as aborted at its input.
  reject(cx) {
    const asked = this.confirm;
    if (!asked || this.busy[asked.unit] || readOnly()) return;
    this.busy[asked.unit] = "reject";
    cx.spawn(async (cx) => {
      try {
        const { client } = await jenkins();
        await client.abortInput(asked.place, asked.number, asked.input);
        this.notice = { tone: "ok", text: `Rejected ${asked.unit}: Jenkins ends #${asked.number} as aborted; prod is left as it was.` };
      } catch (e) {
        this.notice = { tone: "error", text: e?.kind === "missing" ? `#${asked.number} waits at no input any more: it was answered, or the build ended.` : explain(e, `reject #${asked.number} of ${asked.place.label}`, (await jenkins().catch(() => null))?.user) };
      }
      this.answered(asked.row);
      this.confirm = null;
      this.busy[asked.unit] = null;
      cx.notify();
    });
    cx.notify();
  }

  // After an answer: what it changed is read at once.
  answered(row) {
    const key = `${row.prodPlace.path}/${row.prod.build.number}`;
    store.read(`stages:${key}`, 0, () => readStages(row.prodPlace, row.prod.build.number), { force: true });
    store.read(`inputs:${key}`, 0, () => readInputs(row.prodPlace, row.prod.build.number), { force: true });
    store.read(`prod:${row.prodPlace.path}`, 0, () => readJob(row.prodPlace, 6), { force: true });
  }

  open(url, cx) {
    try { cx.open_url(url); } catch { /* no browser */ }
  }

  // --- drawing ----------------------------------------------------------------------------

  header(t, s) {
    const where = s.session?.project ? `${s.session.project} · ${s.session.branch ?? s.session.top.split("/").pop()}` : "";
    const loading = [s.sessionE, s.mrE, s.recordE, s.affectedE].some((e) => e?.busy);
    return h_flex().h(42).flex_none().pl(12).pr(8).gap(8).items_center().border_b(1).border_color(t.border)
      .child(glyph("rocket", t.accent, 15))
      .child(div().flex_none().text_size(13).font_bold().child("Deploy"))
      .child(div().flex_1().min_w(0).truncate().text_size(11.5).text_color(t.dim).child(where))
      .when(readOnly(), (el) => el.child(badge("dp-readonly", "READ ONLY", t.dim, t, { tip: "deploy/settings.json says readOnly: nothing is started or answered from here" })))
      .child(iconButton("dp-refresh", "refresh", "Read everything again", (cx) => this.refresh(cx), t, { busy: loading }));
  }

  // The line a glance takes in, on its tone's color.
  banner(t, h) {
    const color = toneColor(h.tone, t);
    const strong = h.tone === "you" || h.tone === "bad";
    return h_flex().id("dp-headline").flex_none().mx(10).mt(10).px(12).py(10).gap(10).items_center().rounded(9)
      .bg(strong ? color : t.surface).border_1().border_color(color)
      .text_color(strong ? t.background : t.foreground)
      .child(h.tone === "busy" ? spinner(t, 16, color) : svg(icon(h.icon)).size(16).flex_none().text_color(strong ? t.background : color)
        .when(h.tone === "you", (el) => el.loop("opacity", { from: 0.4, to: 1, period: 1400 })))
      .child(div().flex_1().min_w(0).text_size(13).font_bold().child(h.text))
      .when(h.tone === "you", (el) => el.child(div().flex_none().px(6).py(1).rounded(4).bg(t.background).text_color(color).text_size(9.5).font_bold().child("YOUR TURN")));
  }

  cards(t) {
    const out = [];
    if (this.notice) {
      const color = this.notice.tone === "ok" ? t.ansi2 : t.blocked;
      out.push(h_flex().id("dp-notice").flex_none().mx(10).mt(10).p(8).gap(8).items_start().rounded(7).border_1().border_color(color).bg(t.surface).text_size(12)
        .child(glyph(this.notice.tone === "ok" ? "success" : "alert", color, 14))
        .child(v_flex().flex_1().min_w(0).gap(6)
          .child(div().text_color(this.notice.tone === "ok" ? t.foreground : t.blocked).child(this.notice.text))
          .when(Boolean(this.notice.retell), (el) => el.child(h_flex().child(pill("dp-retell", "Tell again", t, { icon: "bot", onClick: (cx) => this.retell(cx) })))))
        .child(iconButton("dp-dismiss", "x", "Dismiss", (cx) => { this.notice = null; cx.notify(); }, t, { size: 20 })));
    }
    if (this.confirm) {
      const { unit, number } = this.confirm;
      out.push(v_flex().id("dp-confirm").flex_none().mx(10).mt(10).p(10).gap(8).rounded(7).border_1().border_color(t.ansi1).bg(t.surface).text_size(12)
        .child(h_flex().gap(8).items_start()
          .child(glyph("alert", t.ansi1, 14))
          .child(div().flex_1().min_w(0).child(`Reject ${unit} #${number}? Jenkins ends the build as aborted at its input, and nothing goes to prod.`)))
        .child(h_flex().gap(6).justify_end()
          .child(pill("dp-reject-no", "Keep waiting", t, { onClick: (cx) => { this.confirm = null; cx.notify(); } }))
          .child(pill("dp-reject-yes", "Reject", t, { tone: "danger", icon: "stop", busy: this.busy[unit] === "reject", onClick: (cx) => this.reject(cx) }))));
    }
    return out;
  }

  // What a read came to, when it failed.
  failed(e, t) {
    return e?.error ? [line(e.error, t, t.blocked)] : [];
  }

  empty(t, name, title, body) {
    return v_flex().flex_none().mx(10).mt(16).p(16).gap(8).items_center().rounded(9).border_1().border_color(t.border).bg(t.surface)
      .child(glyph(name, t.dim, 26))
      .child(div().text_size(13).font_bold().text_color(t.muted).child(title))
      .child(div().text_size(12).text_color(t.dim).child(body));
  }

  // --- the merge request ---

  mrCard(t, s, now) {
    const mr = s.mr, st = M.mrState(mr);
    const color = { open: t.working, draft: t.dim, merged: t.ansi5, closed: t.ansi1 }[st] ?? t.dim;
    const word = { open: "OPEN", draft: "DRAFT", merged: "MERGED", closed: "CLOSED" }[st];
    const c = card("dp-mr", `Merge request !${mr.iid}`, st === "merged" ? "git-merge" : "git-pull-request", t, {
      right: [badge("dp-mr-state", word, color, t, { solid: st !== "draft", name: st === "merged" ? "git-merge" : null })],
    });
    const approvers = (mr.approvedBy?.nodes ?? []).map((a) => a.username || a.name);
    const p = M.pipelineState(mr);
    const pColor = { success: t.ansi2, failed: t.ansi1, running: t.working, canceled: t.muted, manual: t.ansi3 }[p] ?? t.dim;
    return c
      .child(div().id("dp-mr-title").px(10).pt(8).text_size(13).font_medium().cursor_pointer().hover((x) => x.text_color(t.accent))
        .tooltip(`Open !${mr.iid} in the browser`).on_click((_e, cx) => this.open(mr.webUrl, cx)).child(mr.title))
      .child(h_flex().px(10).pt(2).gap(6).items_center().text_size(11).text_color(t.dim)
        .child(glyph("git-branch", t.dim, 11))
        .child(div().min_w(0).truncate().child(`${mr.sourceBranch} → ${mr.targetBranch} · ${M.short(mr.diffHeadSha)}${mr.author ? ` · ${mr.author.username}` : ""}`)))
      .child(h_flex().px(10).py(8).gap(6).items_center().flex_wrap()
        .child(mr.approved
          ? badge("dp-approved", approvers.length ? `APPROVED · ${approvers.join(", ")}` : "APPROVED", t.ansi2, t, { solid: true, name: "user-check" })
          : badge("dp-approved", "NOT APPROVED", t.ansi3, t, { name: "user", tip: "No approval yet" }))
        .child(badge("dp-pipeline", p === "none" ? "NO PIPELINE" : `PIPELINE ${p === "success" ? "PASSED" : p.toUpperCase()}`, pColor, t, {
          name: p === "success" ? "success" : p === "failed" ? "failed" : "activity", pulse: p === "running",
        }))
        .when(st === "merged" && Boolean(mr.mergedAt), (el) => el.child(div().text_size(11).text_color(t.dim).child(`merged ${since(Date.parse(mr.mergedAt), now)}`))));
  }

  // --- dev ---

  devCard(t, s, now) {
    const test = s.test;
    const devs = (s.rows ?? []).map((r) => r.dev);
    const step = M.devStep(devs, test);
    const c = card("dp-dev", "Dev", "server", t, {
      accent: step === "failed" ? t.ansi1 : null,
      right: [badge("dp-dev-state", { done: "TESTED", failed: "TEST FAILED", running: "UNDER WAY", todo: "TO DO" }[step], toneColor(step === "todo" ? "quiet" : step, t), t, { solid: step === "done" || step === "failed" })],
    });
    const rows = (s.rows ?? []).map((r) => this.devRow(t, s, r, now));
    if (!s.rows) rows.push(...this.failed(s.affectedE, t), ...(s.affectedE?.error ? [] : [line("Finding the services it touches…", t)]));
    else if (!s.rows.length) rows.push(line("The change touches no service.", t));
    return c.children(rows).child(this.testPart(t, s, test, now));
  }

  devRow(t, s, r, now) {
    const d = r.dev, color = { current: t.ansi2, older: t.ansi3, running: t.working, failed: t.ansi1, replaced: t.ansi3, none: t.dim, error: t.blocked }[d.state] ?? t.dim;
    const what = {
      current: `runs ${M.short(d.sha)} · the head`,
      older: `runs ${M.short(d.sha)} · an older commit`,
      running: `deploying ${M.short(d.sha) || "the branch"}…`,
      failed: `the branch's build #${d.build?.number} failed`,
      replaced: `replaced by ${d.by ?? "another branch"} since`,
      none: "not deployed from this branch",
      reading: "reading the dev job…",
      error: d.error ?? "could not read the dev job",
    }[d.state];
    const word = { current: "CURRENT", older: "OLDER", running: "DEPLOYING", failed: "FAILED", replaced: "REPLACED", none: "NOT ON DEV", reading: "…", error: "UNKNOWN" }[d.state];
    return h_flex().id(`dp-dev-${r.unit.unit}`).px(10).py(5).gap(8).items_center().text_size(12)
      .child(d.state === "running" || d.state === "reading" ? spinner(t, 13, d.state === "reading" ? t.dim : t.working) : glyph(d.state === "current" ? "success" : d.state === "failed" ? "failed" : d.state === "none" ? "circle" : "alert", color, 13))
      .child(div().flex_none().font_medium().child(r.unit.unit))
      .child(div().flex_1().min_w(0).truncate().text_color(d.state === "error" ? t.blocked : t.dim).text_size(11).tooltip(what).child(d.build && d.state !== "none" ? `${what} · ${since(d.build.timestamp, now)}` : what))
      .child(badge(`dp-dev-${r.unit.unit}-b`, word, color, t, { solid: d.state === "current" }));
  }

  testPart(t, s, test, now) {
    const color = test.stale ? t.ansi3 : { passed: t.ansi2, failed: t.ansi1, testing: t.working }[test.state] ?? t.dim;
    const title = test.state === "none" ? "Not tested yet" : test.state === "testing" ? "Testing on dev…" : test.state === "passed" ? "Test passed" : "Test failed";
    const sub = test.state === "none" ? `The agent records it: corgi deploy record --mr ${s.mr.iid} --step dev-test --state passed --commit <sha> --summary "…"`
      : `${test.commit ? `tested ${M.short(test.commit)}` : "tested"}${test.stale ? " · NOT the head" : ""} · ${since(test.at, now)}`;
    return v_flex().id("dp-test").mx(10).mt(4).mb(10).p(8).gap(4).rounded(7).border_1().border_color(color)
      .bg(test.state === "passed" && !test.stale ? t.background : t.background)
      .child(h_flex().gap(8).items_center()
        .child(test.state === "testing" ? spinner(t, 14) : glyph(test.state === "passed" ? "success" : test.state === "failed" ? "failed" : test.state === "none" ? "flask" : "flask", color, 14))
        .child(div().flex_1().text_size(12.5).font_bold().text_color(color).child(title))
        .when(test.stale, (el) => el.child(badge("dp-test-stale", "STALE", t.ansi3, t, { tip: "The test ran on another commit than the merge request's head" }))))
      .when(Boolean(test.summary), (el) => el.children(String(test.summary).split("\n").slice(0, 2).map((l, i) => div().id(`dp-test-line-${i}`).pl(22).text_size(12).text_color(t.foreground).child(l))))
      .child(div().pl(22).text_size(10.5).text_color(t.dim).child(sub));
  }

  // --- prod ---

  prodCard(t, s, now) {
    const rows = s.rows ?? [];
    const merged = M.mrState(s.mr) === "merged";
    const todo = rows.filter((r) => !DEPLOYED.has(r.prod.phase)).length;
    const ordered = Boolean(s.order?.ordered);
    const c = card("dp-prod", rows.length ? `Prod · ${rows.length} service${rows.length === 1 ? "" : "s"} to deploy${ordered ? ", in the agent's order" : ""}` : "Prod", "rocket", t, {
      right: [rows.length ? badge("dp-prod-count", todo ? `${todo} TO GO` : "ALL DEPLOYED", todo ? (merged ? t.ansi3 : t.dim) : t.ansi2, t, { solid: !todo }) : null],
    });
    if (!s.rows) return c.children([...this.failed(s.affectedE, t), ...(s.affectedE?.error ? [] : [line("Finding the services it touches…", t)])]);
    if (!rows.length) return c.child(line("Nothing to deploy: the change touches no service.", t));
    if (todo) c.child(this.readyPart(t, s));
    c.child(this.orderPart(t, s, now));
    let place = 0;
    return c.children(rows.map((r, i) => this.unitRow(t, s, r, i, now, ordered && !r.unit.left ? ++place : null)));
  }

  // Whether a prod deploy may start: the four checks, each ticked green,
  // crossed red (it failed) or a grey ring (not yet); READY TO DEPLOY, big
  // and green, once all pass.
  readyPart(t, s) {
    const r = s.ready, bad = r.items.some((i) => i.state === "bad");
    const color = r.ready ? t.ansi2 : bad ? t.ansi1 : t.border;
    const head = r.ready
      ? h_flex().id("dp-ready").px(12).py(10).gap(10).items_center().bg(t.ansi2).text_color(t.background)
        .child(svg(icon("shield-check")).size(22).flex_none())
        .child(v_flex().flex_1().min_w(0)
          .child(div().text_size(16).font_bold().child("READY TO DEPLOY"))
          .child(div().text_size(11).child("On latest, CI green, approved, tested on dev")))
      : h_flex().id("dp-not-ready").px(10).py(8).gap(8).items_center().border_b(1).border_color(t.border)
        .child(glyph("lock", bad ? t.ansi1 : t.muted, 14))
        .child(div().flex_1().min_w(0).text_size(12.5).font_bold().text_color(bad ? t.ansi1 : t.foreground).child("Not ready to deploy"))
        .child(badge("dp-ready-count", `${r.items.filter((i) => i.state === "ok").length} OF ${r.items.length}`, bad ? t.ansi1 : t.dim, t));
    const items = r.items.map((i) => h_flex().id(`dp-check-${i.key}`).px(10).py(r.ready ? 3 : 5).gap(8).items_center()
      .child(stepDot(i.state === "ok" ? "done" : i.state === "bad" ? "failed" : "todo", t, 18))
      .child(div().flex_none().text_size(12).font_medium().text_color(i.state === "todo" ? t.muted : t.foreground).child(i.label))
      .child(div().flex_1().min_w(0).truncate().text_size(10.5).text_color(i.state === "bad" ? t.ansi1 : t.dim).tooltip(i.why).child(i.why)));
    return v_flex().id("dp-readiness").mx(10).mt(8).mb(2).pb(r.ready ? 6 : 4).rounded(8).border_1().border_color(color).bg(t.background).overflow_hidden()
      .child(head).children(items);
  }

  // The deploy order, advice from the agent: not investigated (a small
  // hint, with Ask agent for deploy order), asked, or the agent's, with
  // when, at which commit, its manual steps, and STALE once the merge
  // request moved since. It locks nothing.
  orderPart(t, s, now) {
    const o = s.order, busy = this.busy.order;
    const asked = o.state === "asked" || o.state === "investigating";
    const ask = (label, tone, pulse) => pill("dp-ask-order", label, t, {
      tone, icon: "bot", busy: Boolean(busy), disabled: !this.agent || readOnly(), pulse,
      tip: readOnly() ? "Read only (deploy/settings.json): nothing is asked from here" : "Type one [deploy] line into the session's agent asking it to investigate this merge request's deploy order and record it",
      onClick: (cx) => this.askOrder(s, cx),
    });
    if (!o.ordered) {
      return h_flex().id("dp-order").mx(10).mt(6).px(2).gap(6).items_center().flex_wrap().text_size(11).text_color(t.dim)
        .child(asked ? spinner(t, 11) : glyph("list-ordered", t.dim, 11))
        .child(div().id("dp-order-hint").child(asked ? `${o.state === "investigating" ? "The agent is investigating the order" : "Asked the agent for the order"} · ${since(o.at, now)}` : "Order not investigated: as the affected check lists them"))
        .child(ask(asked ? "Ask again" : "Ask agent for deploy order", "plain", false));
    }
    const color = o.stale ? t.ansi3 : t.ansi2;
    return v_flex().id("dp-order").mx(10).mt(8).mb(2).p(9).gap(5).rounded(8).border_1().border_color(color).bg(t.background)
      .child(h_flex().gap(8).items_center()
        .child(glyph("list-ordered", color, 14))
        .child(div().flex_1().min_w(0).text_size(12.5).font_bold().text_color(color).child("Order by the agent"))
        .when(o.stale, (el) => el.child(badge("dp-order-stale", "STALE", t.ansi3, t, { solid: true, tip: "The merge request moved since the order was investigated" })))
        .when(o.state === "asked" || o.state === "investigating", (el) => el.child(h_flex().gap(4).items_center().child(spinner(t, 11)).child(badge("dp-order-again", "RE-CHECKING", t.working, t)))))
      .child(div().id("dp-order-when").text_size(10.5).text_color(t.dim)
        .child(`investigated ${since(o.at, now)}${o.commit ? ` at ${M.short(o.commit)}` : ""}${o.stale ? ` · the merge request is at ${M.short(s.mr.diffHeadSha)} now` : ""}`))
      .when(Boolean(o.summary), (el) => el.children(String(o.summary).split("\n").slice(0, 2).map((l, k) => div().id(`dp-order-sum-${k}`).text_size(11.5).child(l))))
      .when(o.manual.length > 0, (el) => el.child(v_flex().id("dp-order-manual").mt(2).gap(3).children(o.manual.map((m, k) => h_flex().id(`dp-manual-${k}`).gap(6).items_start().text_size(11.5)
        .child(glyph("hand", t.ansi3, 12).mt(1)).child(div().flex_1().min_w(0).text_color(t.foreground).child(m))))))
      .when(o.named?.length > 0, (el) => el.child(div().id("dp-order-named").text_size(10.5).text_color(t.dim).child(`Also named by the agent, but not touched by the change: ${o.named.join(", ")}`)))
      .when(o.stale, (el) => el.child(h_flex().mt(3).child(ask("Ask again", "plain", false))));
  }

  unitRow(t, s, r, i, now, place = null) {
    const p = r.prod, u = r.unit, busy = this.busy[u.unit];
    // Not ready to deploy yet: it needs a deploy, quietly.
    const look = p.phase === "ready" && s.ready && !s.ready.ready ? PHASE.blocked : PHASE[p.phase] ?? PHASE.ready;
    const color = toneColor(look.tone, t);
    const row = v_flex().id(`dp-unit-${u.unit}`).px(10).py(9).gap(7).border_t(i ? 1 : 0).border_color(t.border)
      .when(p.phase === "waiting", (el) => el.bg(t.background));
    const head = h_flex().gap(8).items_center()
      .child(div().size(20).flex_none().flex().items_center().justify_center().rounded(10).text_size(11).font_bold()
        .bg(look.tone === "quiet" || place === null ? t.background : color).border_1().border_color(look.tone === "quiet" || place === null ? t.border : color)
        .text_color(look.tone === "quiet" || place === null ? t.dim : t.background).child(place === null ? "" : String(place)))
      .child(v_flex().flex_1().min_w(0)
        .child(h_flex().gap(6).items_center().child(div().min_w(0).truncate().text_size(13).font_bold().child(u.unit))
          .when(Boolean(u.left), (el) => el.child(badge(`dp-left-${u.unit}`, "NOT IN ORDER", t.dim, t, { tip: "The change touches it, but the agent's order leaves it out" }))))
        .child(div().text_size(10.5).text_color(u.orderWhy ? t.muted : t.dim).tooltip(`${u.why ? `touched: ${u.why}` : "touched by the change"}`)
          .child(u.orderWhy || u.why || u.job)))
      .child(p.phase === "running" || p.phase === "prod" || p.phase === "queued" || p.phase === "checking"
        ? h_flex().gap(4).items_center().child(spinner(t, 12, color)).child(badge(`dp-unit-${u.unit}-phase`, look.word, color, t))
        : badge(`dp-unit-${u.unit}-phase`, look.word, color, t, { solid: look.solid, name: look.icon, pulse: p.phase === "waiting" }));
    row.child(head);
    // The build's stages, while it runs or once it ran.
    if (p.build && p.track?.length) {
      const at = p.track.find((x) => x.state === "running" || x.state === "paused");
      row.child(v_flex().pl(28).gap(5)
        .child(stageBar(p.track, t))
        .child(h_flex().gap(6).items_center().text_size(11).text_color(t.dim)
          .child(div().id(`dp-build-${u.unit}`).flex_none().cursor_pointer().text_color(t.accent).hover((x) => x.opacity(0.8)).tooltip("Open the build in Jenkins")
            .on_click((_e, cx) => jenkins().then(({ client }) => this.open(client.page(r.prodPlace, p.build.number), cx)).catch(() => null))
            .child(`#${p.build.number}`))
          .child(div().flex_1().min_w(0).truncate().child(at ? `${at.name} · ${at.state === "paused" ? "waiting for you" : `${span(now - at.start)}`}` : p.build.building ? "starting…" : `took ${span(p.build.duration)}`))
          .when(!p.ours, (el) => el.child(badge(`dp-other-${u.unit}`, "NOT FROM HERE", t.dim, t, { tip: "Someone else started this build" }))))
        .when(p.phase === "running" || p.phase === "prod" || p.phase === "waiting", (el) => el.child(stageList(p.track, t))));
    } else if (p.phase === "queued") {
      row.child(h_flex().pl(28).gap(6).items_center().text_size(11).text_color(t.working).child(glyph("queued", t.working, 12)).child(div().child(`#${p.build?.number ?? r.prod.steps.deploy?.build ?? ""} queued in Jenkins…`)));
    }
    // What waits for the person: the input step's question and buttons.
    if (p.phase === "waiting") row.child(this.inputCard(t, r));
    // The controls.
    const controls = [];
    // Until the merge request is ready to deploy, Start deploy is locked, naming what is missing.
    const missing = s.ready && !s.ready.ready ? s.ready.missing : null;
    if (p.phase === "ready" || p.phase === "blocked" || p.phase === "failed" || p.phase === "aborted") {
      const again = p.phase === "failed" || p.phase === "aborted";
      const lock = Boolean(missing);
      const why = missing ? `not ready: ${missing.join(", ")}` : "";
      controls.push(pill(`dp-start-${u.unit}`, again ? "Deploy again" : "Start deploy", t, {
        tone: lock ? "plain" : "solid", icon: lock ? "lock" : "rocket", busy: busy === "start", disabled: lock || Boolean(busy) || !this.agent || readOnly(),
        pulse: p.phase === "ready" && !lock && i === s.rows.findIndex((x) => x.prod.phase === "ready"),
        tip: readOnly() ? "Read only (deploy/settings.json): nothing is started from here"
          : lock ? `Start deploy waits until it is ready to deploy: ${why}` : `Build ${r.prodPlace.label} and tell the agent to watch it`,
        onClick: (cx) => this.start(s, r, cx),
      }));
      if (lock) controls.push(h_flex().id(`dp-locked-${u.unit}`).gap(4).items_center().min_w(0).text_size(10.5).text_color(t.dim).child(glyph("lock", t.dim, 11)).child(div().min_w(0).truncate().child(why)));
    }
    if (controls.length) row.child(h_flex().pl(28).gap(6).items_center().children(controls)
      .when(!missing && p.phase === "ready" && i > 0 && s.rows.slice(0, i).some((x) => !DEPLOYED.has(x.prod.phase)), (el) => el.child(div().text_size(10.5).text_color(t.dim).child("after the ones above"))));
    // The agent: told, watching, its verdict.
    const agentPart = this.agentPart(t, r, now);
    if (agentPart) row.child(agentPart);
    if (p.phase === "inprod") row.child(h_flex().pl(28).gap(6).items_center().text_size(11).text_color(t.dim).child(glyph("success", t.ansi2, 11)).child(div().child(`prod runs ${M.short(p.goodSha)}, which has the change`)));
    row.children([...this.failed(r.prodE, t), ...(p.phase === "waiting" ? this.failed(r.inputsE, t) : [])].map((x) => x.pl(38)));
    return row;
  }

  inputCard(t, r) {
    const inputs = r.prod.inputs, u = r.unit, busy = this.busy[u.unit];
    if (!inputs) return h_flex().pl(28).gap(6).items_center().text_size(11.5).text_color(t.dim).child(spinner(t, 12)).child(div().child("Reading what it asks…"));
    if (!inputs.length) return h_flex().pl(28).text_size(11.5).text_color(t.dim).child("Its input was just answered.");
    const input = inputs[0];
    const fields = inputFields(input);
    const message = String(input.message ?? "").split(/\s*\n\s*/).filter(Boolean)[0] ?? "This build waits for your answer.";
    return v_flex().id(`dp-input-${u.unit}`).ml(28).p(9).gap(8).rounded(8).border_2().border_color(t.ansi3).bg(t.surface)
      .child(h_flex().gap(7).items_start()
        .child(glyph("hand", t.ansi3, 15, true))
        .child(v_flex().flex_1().min_w(0).gap(2)
          .child(div().text_size(12).font_bold().text_color(t.ansi3).child(`${r.prod.stage || "Input"}: your answer`))
          .child(div().text_size(11.5).text_color(t.foreground).child(message))))
      .child(h_flex().gap(6).justify_end()
        .child(pill(`dp-reject-${u.unit}`, "Reject…", t, { tone: "danger", icon: "stop", busy: busy === "reject", disabled: (Boolean(busy) && busy !== "reject") || readOnly(), tip: "Abort the build at this input: asks first", onClick: (cx) => this.askReject(r, input, cx) }))
        .child(pill(`dp-approve-${u.unit}`, fields.length ? "Approve in Jenkins…" : "Approve", t, {
          tone: "go", icon: "check", busy: busy === "approve", disabled: (Boolean(busy) && busy !== "approve") || readOnly(), pulse: !busy,
          tip: fields.length ? "This input asks for values: answer it in Jenkins" : `${input.proceedText || "Proceed"}: the build goes on to prod`,
          onClick: (cx) => this.approve(r, input, cx),
        })));
  }

  agentPart(t, r, now) {
    const steps = r.prod.steps ?? {}, p = r.prod;
    const rows = [];
    const told = steps.deploy?.state === "told", started = Boolean(steps.deploy);
    if (started && (p.ours || p.queued)) {
      rows.push(h_flex().gap(6).items_center().text_size(11)
        .child(this.busy[r.unit.unit] === "tell" ? spinner(t, 11) : glyph("bot", told ? t.ansi2 : t.dim, 11))
        .child(div().text_color(told ? t.foreground : t.dim).child(told ? `Agent told · ${since(steps.deploy.at * 1000, now)}` : this.busy[r.unit.unit] === "tell" ? "Telling the agent…" : "Agent not told yet")));
    }
    const w = steps.watch;
    if (w && (!p.build || w.at * 1000 >= (p.build.timestamp ?? 0) - 60000)) {
      const on = w.state === "watching";
      rows.push(h_flex().id(`dp-watch-${r.unit.unit}`).gap(6).items_start().text_size(11)
        .child(glyph("eye", on ? t.working : t.dim, 11, on).mt(1))
        .child(div().flex_1().min_w(0).text_color(on ? t.foreground : t.dim).child(`${on ? "Watching" : "Watchers stopped"}${w.summary ? `: ${w.summary.replace(/\n/g, " ")}` : ""}`)));
    }
    const v = steps.verify;
    const verdictPhase = ["verifying", "verified", "unconfirmed", "regressions"].includes(p.phase);
    if (verdictPhase || (p.phase === "inprod" && v)) {
      const st = p.phase === "inprod" ? ({ ok: "verified", unconfirmed: "unconfirmed", regressions: "regressions" }[v?.state] ?? "verifying") : p.phase;
      const color = { verifying: t.working, verified: t.ansi2, unconfirmed: t.ansi6 ?? t.ansi2, regressions: t.ansi1 }[st];
      const title = { verifying: v?.state === "verifying" ? "Agent verifying…" : "Done: waiting for the agent's check", verified: "Verified: no regressions, change works", unconfirmed: "No regressions; change not confirmed", regressions: "Regressions found" }[st];
      const lines = v && v.at * 1000 >= (p.build?.timestamp ?? 0) && v.summary ? v.summary.split("\n").slice(0, 2) : [];
      rows.push(v_flex().id(`dp-verify-${r.unit.unit}`).p(8).gap(3).rounded(7).border_1().border_color(color).bg(st === "verifying" ? t.background : t.background)
        .child(h_flex().gap(7).items_center()
          .child(st === "verifying" ? spinner(t, 13, color) : glyph(st === "verified" ? "shield-check" : st === "regressions" ? "shield-alert" : "shield-question", color, 14, st === "regressions"))
          .child(div().flex_1().text_size(12).font_bold().text_color(color).child(title))
          .when(Boolean(v?.at), (el) => el.child(div().flex_none().text_size(10.5).text_color(t.dim).child(`${since(v.at * 1000, now)}`))))
        .children(lines.map((l, k) => div().id(`dp-verify-${r.unit.unit}-${k}`).pl(21).text_size(11.5).child(l))));
    }
    return rows.length ? v_flex().pl(28).gap(5).children(rows) : null;
  }

  body(t, s, now) {
    const parts = [];
    if (!s.agent) return [this.empty(t, "bot", "No agent in focus", "Focus an agent's terminal: this panel follows it, and shows its merge request's way to prod.")];
    if (!s.cwd) return [this.empty(t, "bot", "No folder", "The focused agent's folder is not known yet.")];
    if (!s.session) return s.sessionE?.error ? this.failed(s.sessionE, t) : [line("Reading the agent's folder…", t)];
    if (!s.session.top) return [this.empty(t, "git-branch", "Not in a repository", `${s.cwd} is in no Git checkout, so it has no merge request.`)];
    const w = s.workflowE?.data;
    if (!w) return s.workflowE?.error ? this.failed(s.workflowE, t) : [line("Reading the project's workflow…", t)];
    if (!w.ok) {
      return [this.empty(t, "rocket", w.missing ? `No deploy workflow for ${s.session.project}` : "The workflow file has a problem", w.missing
        ? `Write one to show ${s.session.project}'s deploys: ${w.error.split(": ").slice(1).join(": ")} (the mod's README.md and examples/ have one).`
        : w.error)];
    }
    if (s.linkE?.error) parts.push(...this.failed(s.linkE, t));
    if (!s.mr) {
      if (s.mrE?.error) return [...parts, ...this.failed(s.mrE, t)];
      if (!s.mrE || s.mrE.data === undefined) return [...parts, line("Looking for its merge request…", t)];
      return [...parts, this.banner(t, M.headline(null, [], s.session.upstream ?? s.session.branch)),
        this.empty(t, "git-pull-request", "No merge request found", `None in ${s.wf.gitlab.project} for ${[s.session.upstream, s.session.branch].filter(Boolean).join(" or ") || "this branch"}, or holding ${M.short(s.session.head)}. If the agent opened one from another branch, it ties it here with: corgi deploy link --mr <n>`)];
    }
    const prods = (s.rows ?? []).map((r) => r.prod);
    const devs = (s.rows ?? []).map((r) => r.dev);
    parts.push(this.banner(t, M.headline(s.mr, prods, s.session.branch, s.test, s.ready)));
    parts.push(road(M.road(s.mr, M.devStep(devs, s.test), prods, s.ready), t));
    parts.push(...this.cards(t));
    if (s.recordE?.error) parts.push(...this.failed(s.recordE, t));
    parts.push(this.mrCard(t, s, now), this.devCard(t, s, now), this.prodCard(t, s, now));
    parts.push(div().h(12).flex_none());
    return parts;
  }

  render() {
    const t = theme(), now = Date.now();
    const s = this.state(true);
    return v_flex().id("deploy").size_full().min_h(0).overflow_hidden().bg(t.background)
      .when(this.panel, (el) => el.rounded(10).border_1().border_color(t.border)).text_color(t.foreground).text_size(13)
      .child(this.header(t, s))
      .child(v_flex().id("dp-body").flex_1().min_h(0).overflow_y_scrollbar().track_scroll(this.scroll).children(this.body(t, s, now)));
  }
}

// How each prod phase looks in a unit's row: its badge's word, tone and icon.
// The phases in which a service is deployed: prod runs the change.
const DEPLOYED = new Set(["inprod", "verifying", "verified", "unconfirmed", "regressions"]);

// Each row goes NEEDS DEPLOY → DEPLOYING (WAITS FOR YOU at the input) →
// DEPLOYED (with the agent's verdict after).
const PHASE = {
  blocked: { word: "NEEDS DEPLOY", tone: "quiet", icon: "rocket" },
  checking: { word: "CHECKING PROD", tone: "busy" },
  ready: { word: "NEEDS DEPLOY", tone: "you", icon: "rocket" },
  queued: { word: "DEPLOYING · QUEUED", tone: "busy" },
  running: { word: "DEPLOYING", tone: "busy" },
  waiting: { word: "DEPLOYING · WAITS FOR YOU", tone: "you", icon: "hand", solid: true },
  prod: { word: "DEPLOYING TO PROD", tone: "busy" },
  verifying: { word: "DEPLOYED · VERIFYING", tone: "ok", icon: "eye" },
  verified: { word: "DEPLOYED · VERIFIED", tone: "ok", icon: "shield-check", solid: true },
  unconfirmed: { word: "DEPLOYED · NO REGRESSIONS", tone: "ok", icon: "shield-question", solid: true },
  regressions: { word: "DEPLOYED · REGRESSIONS", tone: "bad", icon: "shield-alert", solid: true },
  failed: { word: "DEPLOY FAILED", tone: "bad", icon: "failed", solid: true },
  aborted: { word: "REJECTED", tone: "bad", icon: "aborted" },
  inprod: { word: "DEPLOYED", tone: "ok", icon: "success", solid: true },
};
