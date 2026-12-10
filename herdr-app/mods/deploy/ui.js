// Shared drawing: tones, badges, the road's step dots, the stage track,
// buttons. Each state has a color and an icon, so a glance tells them apart.

import { div, svg } from "gpui-kit";
import { h_flex, v_flex } from "gpui-base";

// This mod's folder name: its icons go by it.
export const MOD = "deploy";
export const icon = (name) => `mods/${MOD}/icons/${name}.svg`;

// A tone's color: ok green, you (waits for the person) yellow, busy the
// working color, bad red, quiet dim.
export function toneColor(tone, t) {
  switch (tone) {
    case "ok": case "done": return t.ansi2;
    case "you": return t.ansi3;
    case "busy": case "running": return t.working;
    case "bad": case "failed": return t.ansi1;
    default: return t.dim;
  }
}

// Braille frames, stepped natively and only while shown.
const SPIN = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];
export function spinner(t, size = 14, color = t.working) {
  return div().w(size).h(size).flex_none().flex().items_center().justify_center()
    .text_size(size + 4).line_height(`${size}px`).text_color(color).frames(SPIN, 90).child(SPIN[0]);
}

// An icon in a color; `pulse` makes it breathe (something waits for the person).
export function glyph(name, color, size = 14, pulse = false) {
  return svg(icon(name)).size(size).flex_none().text_color(color)
    .when(pulse, (el) => el.loop("opacity", { from: 0.35, to: 1, period: 1400 }));
}

// A small capital badge: `solid` fills it with its color.
export function badge(id, label, color, t, { solid = false, name = null, tip = null, pulse = false } = {}) {
  return h_flex().id(id).h(18).px(6).gap(4).flex_none().items_center().rounded(5)
    .text_size(10).font_bold().border_1().border_color(color)
    .bg(solid ? color : t.background).text_color(solid ? t.background : color)
    .when(Boolean(name), (el) => el.child(svg(icon(name)).size(11).flex_none()))
    .when(Boolean(tip), (el) => el.tooltip(tip))
    .when(pulse, (el) => el.loop("opacity", { from: 0.55, to: 1, period: 1400 }))
    .child(label);
}

// The mark of a step of the road: a filled circle with its state's sign.
export function stepDot(state, t, size = 22) {
  const color = toneColor(state, t);
  const ring = div().size(size).flex_none().flex().items_center().justify_center().rounded(size / 2);
  switch (state) {
    case "done": return ring.bg(color).text_color(t.background).child(svg(icon("check")).size(size - 8));
    case "failed": return ring.bg(color).text_color(t.background).child(svg(icon("x")).size(size - 8));
    case "you": return ring.bg(color).text_color(t.background).loop("opacity", { from: 0.45, to: 1, period: 1400 }).child(svg(icon("hand")).size(size - 9));
    case "running": return ring.border_2().border_color(color).child(spinner(t, size - 8, color));
    default: return ring.border_2().border_color(t.border);
  }
}

// The four steps in a row, joined by lines colored as far as the road went.
export function road(steps, t) {
  const parts = [];
  steps.forEach((s, i) => {
    if (i) parts.push(div().flex_1().min_w(6).h(2).mt(10).rounded(1).bg(steps[i - 1].state === "done" ? t.ansi2 : t.border));
    parts.push(v_flex().id(`dp-road-${s.key}`).flex_none().gap(3).items_center()
      .tooltip(`${s.label}: ${STEP_WORD[s.state] ?? s.state}`)
      .child(stepDot(s.state, t))
      .child(div().text_size(10.5).font_medium().text_color(s.state === "todo" ? t.dim : toneColor(s.state, t)).child(s.label)));
  });
  return h_flex().flex_none().px(14).pt(10).pb(4).items_start().children(parts);
}
const STEP_WORD = { done: "done", failed: "failed", you: "waits for you", running: "under way", todo: "not yet" };

// A stage's color on the track.
export function stageColor(state, t) {
  switch (state) {
    case "success": return t.ansi2;
    case "failed": return t.ansi1;
    case "aborted": return t.muted;
    case "running": return t.working;
    case "paused": return t.ansi3;
    case "skipped": return t.dim;
    default: return t.border;
  }
}

// A build's stages as a segmented bar: one segment a stage, the running one
// and the one waiting at its input breathing.
export function stageBar(track, t) {
  return h_flex().flex_none().gap(3).h(6).children(track.map((s, i) => div().id(`dp-seg-${i}-${s.name}`).flex_1().h(6).rounded(3)
    .bg(stageColor(s.state, t)).tooltip(`${s.name}: ${STAGE_WORD[s.state] ?? s.state}`)
    .when(s.state === "running" || s.state === "paused", (el) => el.loop("opacity", { from: 0.4, to: 1, period: s.state === "paused" ? 1400 : 900 }))));
}
export const STAGE_WORD = { success: "done", failed: "failed", aborted: "aborted", running: "running", paused: "waiting for you", skipped: "skipped", pending: "not started", queued: "queued" };

// The stage names under the bar, each with its mark: a short list.
export function stageList(track, t) {
  return v_flex().flex_none().gap(2).children(track.map((s) => h_flex().gap(6).items_center().text_size(11)
    .child(s.state === "running" ? spinner(t, 11) : glyph(STAGE_ICON[s.state] ?? "circle", stageColor(s.state, t), 11, s.state === "paused"))
    .child(div().flex_1().min_w(0).truncate().text_color(s.state === "pending" ? t.dim : s.state === "paused" ? t.ansi3 : t.foreground)
      .when(s.state === "running" || s.state === "paused", (el) => el.font_medium()).child(s.name))));
}
const STAGE_ICON = { success: "success", failed: "failed", aborted: "aborted", paused: "paused", skipped: "skipped", pending: "circle", queued: "queued" };

const stop = (_e, cx) => cx.stop_propagation();

// A square icon button.
export function iconButton(id, name, tip, action, t, { size = 24, busy = false } = {}) {
  return div().id(id).size(size).flex_none().flex().items_center().justify_center().rounded(6).text_color(t.dim)
    .cursor_pointer().hover((s) => s.bg(t.hover).text_color(t.foreground)).tooltip(tip)
    .on_mouse_down("left", stop)
    .on_click((_e, cx) => { cx.stop_propagation(); action(cx); })
    .child(busy ? spinner(t, 13) : svg(icon(name)).size(14));
}

// A labeled button: tone "solid" (the main action), "plain", "danger" or "go"
// (a solid green, for Approve).
export function pill(id, label, t, { icon: name, tone = "plain", disabled = false, busy = false, tip, onClick, pulse = false } = {}) {
  const filled = (tone === "solid" || tone === "go") && !disabled;
  const fillColor = tone === "go" ? t.ansi2 : t.solid;
  const fg = disabled ? t.dim : tone === "go" ? t.background : filled ? t.solid_foreground : tone === "danger" ? t.ansi1 : t.foreground;
  return h_flex().id(id).h(26).px(10).gap(6).flex_none().items_center().rounded(7).text_size(12).font_medium()
    .border_1().border_color(filled ? fillColor : tone === "danger" && !disabled ? t.ansi1 : t.border).bg(filled ? fillColor : t.background).text_color(fg)
    .when(!disabled && !busy, (el) => el.cursor_pointer().hover((s) => s.opacity(0.85))
      .on_mouse_down("left", stop)
      .on_click((_e, cx) => { cx.stop_propagation(); onClick?.(cx); }))
    .when(Boolean(tip), (el) => el.tooltip(tip))
    .when(pulse && !disabled && !busy, (el) => el.loop("opacity", { from: 0.7, to: 1, period: 1400 }))
    .when(busy, (el) => el.child(spinner(t, 12, fg)))
    .when(!busy && Boolean(name), (el) => el.child(svg(icon(name)).size(12).flex_none()))
    .child(label);
}

// A card: a section of the panel, with a title row (an icon, the title, and
// what goes at its right).
export function card(id, title, name, t, { right = [], accent = null } = {}) {
  return v_flex().id(id).flex_none().mx(10).mt(10).rounded(9).border_1().border_color(accent ?? t.border).bg(t.surface).overflow_hidden()
    .child(h_flex().h(30).flex_none().px(10).gap(7).items_center().border_b(1).border_color(t.border)
      .child(glyph(name, accent ?? t.muted, 13))
      .child(div().flex_1().min_w(0).truncate().text_size(11).font_bold().text_color(t.muted).child(title.toUpperCase()))
      .children(right.filter(Boolean)));
}

// A line of text in a card.
export const line = (text, t, color) => div().px(10).py(6).text_size(12).text_color(color ?? t.dim).child(text);
