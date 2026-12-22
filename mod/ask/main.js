// Questions agents ask through the herdr-ask MCP server.
// It writes data/ask/pending/<id>.json and waits for data/ask/answers/<id>.json.
import { View, div } from "gpui-kit";
import { v_flex, h_flex, InputState, Input } from "gpui-base";
import * as fs from "fs/promises";
import {
  agents, appHome, checking, closeOverlay, layout, openOverlay, playSound, props,
  readTextFile, run, theme, watchFolder, writeTextFile,
} from "herdr";

const ROOT = `${appHome()}/data/ask`;
const PENDING = `${ROOT}/pending`;
const ANSWERS = `${ROOT}/answers`;

// An empty queue draws nothing, so `herdr-app check` gets a question to draw.
const SAMPLE = {
  id: "sample", question: "Merge the PR?", context: "All seven gates passed.", terminal: "t0", cwd: "/tmp/sample",
  options: [{ label: "Merge", description: "Starts the deploy" }, { label: "Wait" }], created_at: 0,
  notices: [{ label: "WhatsApp", ok: true, at: 0 }, { label: "Slack", ok: false, at: 0 }],
};

function find(node, id) {
  if (node?.id === id) return node;
  for (const child of node?.children ?? []) {
    const found = find(child, id);
    if (found) return found;
  }
  return null;
}
const clock = (ms) => {
  const d = new Date(ms);
  return [d.getHours(), d.getMinutes()].map((n) => String(n).padStart(2, "0")).join(":");
};
const sidebarWidth = () => find(layout(), "sidebar")?.size?.px ?? 250;

export default class Ask extends View {
  init(_props, cx) {
    this.queue = checking() ? [SAMPLE] : [];
    this.answered = new Set();
    this.heard = new Set();
    this.error = null;
    this.typed = "";
    this.input = InputState.new({ placeholder: "Or type your own answer" });
    this.input.on("change", (_e, cx) => { this.typed = this.input.value(); cx.notify(); });
    this.input.on("submit", (_e, cx) => this.send(cx));
    this.input.on("focus", (_e, cx) => { this.typing = true; cx.notify(); });
    this.input.on("blur", (_e, cx) => { this.typing = false; cx.notify(); });
    if (checking()) return;
    cx.spawn(async (cx) => {
      await fs.mkdir(PENDING, { recursive: true });
      await fs.mkdir(ANSWERS, { recursive: true });
      await this.load(cx);
      // If watching fails, the timer below still finds new questions.
      try { for (;;) { await watchFolder(ROOT); await this.load(cx); } } catch (e) { console.log("ask: watch stopped", String(e)); }
    });
    cx.timer.every(5000, (cx) => { cx.spawn((cx) => this.load(cx)); });
  }

  async load(cx) {
    let names;
    try { names = (await fs.readdir(PENDING)).filter((n) => n.endsWith(".json")); } catch { return; }
    const queue = [];
    for (const name of names) {
      const id = name.slice(0, -5);
      if (this.answered.has(id)) continue;
      try {
        if (await fs.exists(`${ANSWERS}/${name}`)) continue;
        const q = JSON.parse(await readTextFile(`${PENDING}/${name}`));
        if (q?.question) queue.push({ ...q, id });
      } catch { /* withdrawn while reading */ }
    }
    queue.sort((a, b) => a.created_at - b.created_at || a.id.localeCompare(b.id));
    const state = (list) => list.map((q) => `${q.id}:${q.notices?.length ?? 0}`).join();
    if (state(queue) === state(this.queue)) return;
    this.show(queue);
    cx.notify();
  }

  show(queue) {
    if (queue[0]?.id !== this.queue[0]?.id) {
      this.input.set_value("");
      this.typed = "";
      this.error = null;
    }
    this.queue = queue;
    const overlay = props()?.overlay;
    if (overlay) {
      if (!queue.length) closeOverlay(overlay);
      return;
    }
    const fresh = queue.filter((q) => !this.heard.has(q.id));
    for (const q of fresh) this.heard.add(q.id);
    if (fresh.length) playSound("blocked");
  }

  answer(q, result, cx) {
    if (this.answered.has(q.id)) return;
    this.answered.add(q.id);
    cx.spawn(async (cx) => {
      try {
        await writeTextFile(`${ANSWERS}/${q.id}.json`, JSON.stringify(result), null);
        this.show(this.queue.filter((x) => x.id !== q.id));
      } catch (e) {
        this.answered.delete(q.id);
        this.error = `Couldn't send: ${e?.message ?? e}`;
      }
      cx.notify();
    });
  }

  send(cx) {
    const text = this.input.value().trim();
    if (text && this.queue[0]) this.answer(this.queue[0], { status: "answered", text }, cx);
  }

  render() {
    const q = this.queue[0];
    if (!q) return div();
    const t = theme();
    const overlay = props()?.overlay;
    const width = sidebarWidth();

    if (!overlay && width < 160) {
      return div().id("ask-count").w(28).h(28).flex().items_center().justify_center().rounded(8)
        .text_size(13).font_semibold().text_color(t.blocked).cursor_pointer().hover((s) => s.bg(t.hover))
        .tooltip("Questions waiting for you")
        .on_click(() => openOverlay({ mod: "ask", kind: "dialog", width: 420 }))
        .child(String(this.queue.length));
    }

    const agent = agents().find((a) => a.address === q.terminal);
    const from = agent?.space_name ?? (q.cwd ?? "").split("/").pop() ?? "";
    const link = (id, label, action) => div().id(id).flex_none().px(6).py(3).rounded(5).text_size(11.5).text_color(t.muted)
      .cursor_pointer().hover((s) => s.bg(t.hover).text_color(t.foreground)).on_click(action).child(label);
    const ready = Boolean(this.typed.trim());

    return v_flex().id("ask").w(overlay ? 420 : width - 26).p(10).gap(8).text_color(t.foreground)
      .child(h_flex().gap(6).items_center()
        .child(div().size(7).rounded_full().flex_none().bg(t.blocked))
        .child(div().flex_1().min_w(0).truncate().text_size(11.5).text_color(t.muted).child(from))
        .when(this.queue.length > 1, (el) => el.child(div().flex_none().text_size(11).text_color(t.dim).child(`1 of ${this.queue.length}`))))
      .child(v_flex().id(`ask-body-${q.id}`).max_h(300).overflow_y_scrollbar().gap(6)
        .child(div().text_size(13).font_semibold().child(q.question))
        .when(Boolean(q.context), (el) => el.child(div().text_size(12).text_color(t.muted).child(q.context)))
        .children((q.options ?? []).map((o, i) => v_flex().id(`ask-${q.id}-${i}`).flex_none().px(9).py(6).gap(1).rounded(8)
          .border_1().border_color(t.border).bg(t.raised).cursor_pointer().hover((s) => s.bg(t.hover).border_color(t.accent))
          .on_click((_e, cx) => this.answer(q, { status: "answered", choice: o.label }, cx))
          .child(div().text_size(12.5).font_medium().child(o.label))
          .when(Boolean(o.description), (el) => el.child(div().text_size(11).text_color(t.muted).child(o.description))))))
      .child(h_flex().gap(6).items_center()
        // A floating block takes presses as drags, so this one stops here and focuses the input itself.
        .child(div().id("ask-input").flex_1().min_w(0).h(30).px(8).flex().items_center().rounded(8).border_1()
          .border_color(this.typing ? t.accent : t.input).bg(t.surface).cursor_text()
          .on_mouse_down("left", (_e, cx) => { cx.stop_propagation(); this.input.focus(); })
          .on_click((_e, cx) => { cx.stop_propagation(); if (!this.typing) this.input.focus(); })
          .on_key_down((e, cx) => { if (e.key === "escape") { this.input.blur(); cx.stop_propagation(); } })
          .child(Input.new(this.input).w_full().h_full().text_size(12).text_color(t.foreground)))
        .child(div().id("ask-send").flex_none().h(30).px(9).flex().items_center().rounded(8).text_size(12).font_medium()
          .bg(ready ? t.solid : t.raised).text_color(ready ? t.solid_foreground : t.dim)
          .when(ready, (el) => el.cursor_pointer().on_click((_e, cx) => this.send(cx)))
          .child("Send")))
      .children((q.notices ?? []).map((n) => div().text_size(11).text_color(n.ok ? t.dim : t.blocked)
        .child(n.ok ? `Sent to ${n.label} ${clock(n.at)}` : `Couldn't send to ${n.label}`)))
      .when(Boolean(this.error), (el) => el.child(div().text_size(11.5).text_color(t.blocked).child(this.error)))
      .child(h_flex().justify_between()
        .child(agent ? link("ask-go", "Go to chat", () => {
          run("agent.focus", { terminal: q.terminal });
          if (overlay) closeOverlay(overlay);
        }) : div())
        .child(link("ask-dismiss", "Dismiss", (_e, cx) => this.answer(q, { status: "dismissed" }, cx))));
  }
}
