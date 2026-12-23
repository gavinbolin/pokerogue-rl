// PokéRogue-style play UI for the pokerogue-rl sim server. Plain JS, no build step.
// Every choice on screen maps 1:1 to one legal action from the server (POST /api {cmd:"step", index}),
// so human runs are logged exactly like agent runs. Art comes from the pinned pokerogue-assets checkout.
"use strict";

const $ = s => document.querySelector(s);
const esc = s => String(s ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const A = p => `/assets/images/${p}`;
const W = 320;
const H = 180;
const TIER_COLORS = ["#f8f8f8", "#4998f8", "#f8d038", "#f85858", "#e070f8", "#40e0d0"];
const STAGE = ["Atk", "Def", "SpA", "SpD", "Spe", "Acc", "Eva"];
const CAT = ["physical", "special", "status"];

// ------------------------------------------------------------------ state

let resp = null; // last server response (decision or end)
let shown = null; // {obs, visual} currently drawn on the field (lags behind resp while text plays)
let screenStack = []; // menu screens (top = active)
let msgQueue = [];
let msgActive = null; // {text, shownAt}
let pendingApply = null; // response to apply once text is done
let busy = false;
let decisionShownAt = 0;
let autoTimer = null;
const opts = { auto: localStorage.getItem("prl.auto") === "1", speed: Number(localStorage.getItem("prl.speed") || 450) };

// ------------------------------------------------------------------ assets

const atlasCache = new Map();
function loadImage(url) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = reject;
    img.src = url;
  });
}
/** TexturePacker atlas -> {img, frames: Map(name -> {x,y,w,h, ox,oy, sw,sh}), names[]} */
function loadAtlas(base) {
  if (!atlasCache.has(base)) {
    atlasCache.set(
      base,
      (async () => {
        const [json, img] = await Promise.all([fetch(`${base}.json`).then(r => (r.ok ? r.json() : Promise.reject(new Error(base)))), loadImage(`${base}.png`)]);
        const frames = new Map();
        const list = json.textures ? json.textures[0].frames : Object.entries(json.frames).map(([filename, f]) => ({ filename, ...f }));
        for (const f of list) {
          frames.set(f.filename, { x: f.frame.x, y: f.frame.y, w: f.frame.w, h: f.frame.h, ox: f.spriteSourceSize?.x ?? 0, oy: f.spriteSourceSize?.y ?? 0, sw: f.sourceSize?.w ?? f.frame.w, sh: f.sourceSize?.h ?? f.frame.h });
        }
        return { img, frames, names: [...frames.keys()].sort() };
      })(),
    );
  }
  return atlasCache.get(base);
}
const frameCss = {}; // small static atlases: css background positions
async function cssAtlas(name) {
  if (!frameCss[name]) {
    const a = await loadAtlas(A(name));
    frameCss[name] = a.frames;
  }
  return frameCss[name];
}
const typeCss = t => {
  const f = frameCss.types?.get(String(t).toLowerCase());
  return f ? `background-position:-${f.x}px -${f.y}px` : "display:none";
};
const statusCss = s => {
  const f = s && frameCss.statuses?.get(String(s).toLowerCase() === "toxic" ? "poison" : String(s).toLowerCase());
  return f ? `background-position:-${f.x}px -${f.y}px;width:${f.w}px` : "display:none";
};
const catCss = c => {
  const f = frameCss.categories?.get(CAT[c] ?? "status");
  return f ? `background-position:-${f.x}px -${f.y}px` : "display:none";
};
const itemImg = (icon, cls = "itemico") => (icon ? `<img class="${cls}" src="${A(`items/${icon}.png`)}" onerror="this.style.display='none'" alt="">` : "");

/** Animated battle sprite drawn into a canvas (bottom-centre anchored at x,y). */
class MonSprite {
  constructor(key) {
    this.key = key;
    this.el = document.createElement("canvas");
    this.el.className = "mon";
    this.ctx = this.el.getContext("2d");
    this.atlas = null;
    this.i = 0;
    this.x = 0;
    this.y = 0;
  }
  async load(sprite, fallback) {
    if (this.sprite === sprite) {
      return;
    }
    this.sprite = sprite;
    let atlas = null;
    for (const p of [sprite, fallback]) {
      try {
        atlas = await loadAtlas(A(`pokemon/${p}`));
        break;
      } catch {
        /* try next */
      }
    }
    if (this.sprite !== sprite) {
      return;
    }
    this.atlas = atlas;
    this.i = 0;
    if (atlas) {
      let w = 0;
      let h = 0;
      for (const f of atlas.frames.values()) {
        w = Math.max(w, f.sw);
        h = Math.max(h, f.sh);
      }
      this.el.width = w;
      this.el.height = h;
      this.place(this.x, this.y);
      this.draw();
    }
  }
  place(x, y) {
    this.x = x;
    this.y = y;
    this.el.style.left = `${Math.round(x - this.el.width / 2)}px`;
    this.el.style.top = `${Math.round(y - this.el.height)}px`;
  }
  draw() {
    const a = this.atlas;
    if (!a) {
      return;
    }
    const f = a.frames.get(a.names[this.i % a.names.length]);
    this.ctx.clearRect(0, 0, this.el.width, this.el.height);
    const dx = Math.floor((this.el.width - f.sw) / 2) + f.ox;
    const dy = this.el.height - f.sh + f.oy;
    this.ctx.drawImage(a.img, f.x, f.y, f.w, f.h, dx, dy, f.w, f.h);
  }
  tick() {
    if (this.atlas && this.atlas.names.length > 1) {
      this.i = (this.i + 1) % this.atlas.names.length;
      this.draw();
    }
  }
}
const sprites = new Map(); // "p0", "p1", "e0", "e1"
setInterval(() => sprites.forEach(s => s.tick()), 1000 / 12);

async function iconCanvas(icon, scale = 1) {
  const c = document.createElement("canvas");
  c.width = 40;
  c.height = 30;
  c.style.width = `${40 * scale}px`;
  c.style.height = `${30 * scale}px`;
  try {
    const a = await loadAtlas(A(icon.atlas));
    const f = a.frames.get(icon.frame) || a.frames.get(icon.frame.replace(/-.*$/, ""));
    if (f) {
      c.getContext("2d").drawImage(a.img, f.x, f.y, f.w, f.h, f.ox, f.oy, f.w, f.h);
    }
  } catch {
    /* no icon */
  }
  return c;
}

// ------------------------------------------------------------------ api

async function api(cmd, args = {}) {
  const res = await fetch("/api", { method: "POST", body: JSON.stringify({ cmd, ...args }) });
  const out = await res.json();
  if (!out.ok) {
    throw new Error(out.error || "request failed");
  }
  return out;
}
function status(html) {
  $("#status").innerHTML = html;
}
async function send(cmd, args) {
  if (busy) {
    return null;
  }
  busy = true;
  status("…");
  try {
    const out = await api(cmd, args);
    receive(out);
    return out;
  } catch (e) {
    chain = [];
    status(`<span class="err">${esc(e.message)}</span>`);
    return null;
  } finally {
    busy = false;
  }
}

function choose(index, extra = {}) {
  const d = resp?.decision;
  if (!d || busy || index == null || index < 0 || index >= d.actions.length) {
    return;
  }
  screenStack = [];
  renderUi();
  send("step", { index, expect: d.actions[index].id, thinkMs: Math.round(performance.now() - decisionShownAt), ...extra });
}

// ------------------------------------------------------------------ message playback

function receive(out) {
  resp = out;
  $("#title").classList.add("hidden");
  $("#runinfo").textContent = out.runId ? `${out.runId} · seed ${out.seed} · ${out.logFile ?? "not logged"}` : "";
  const msgs = (out.messages || []).filter(Boolean);
  if (msgs.length && isScreenText(out, msgs[msgs.length - 1])) {
    msgs.pop();
  }
  if (!shown || !msgs.length) {
    msgQueue = [];
    msgActive = null;
    applyState(out);
    showDecision();
    return;
  }
  pendingApply = out;
  msgQueue = msgs.slice();
  nextMessage();
}

/** The question of a yes/no menu, or the hovered reward's description: live shows these with the menu, no key press between. */
function isScreenText(out, text) {
  const kind = out.decision?.kind;
  if (["option", "learn_move", "catch_full"].includes(kind)) {
    return /\?$/.test(text.trim());
  }
  const flat = s => String(s ?? "").replace(/\s+/g, " ").trim();
  const L = out.visual?.live;
  const descs = [...(L?.rewards ?? []), ...(L?.shop ?? [])].map(c => c.desc).concat((out.decision?.actions ?? []).map(a => a.data?.desc));
  return kind === "reward" && descs.some(x => x && flat(x) === flat(text));
}

function nextMessage() {
  clearTimeout(autoTimer);
  if (!msgQueue.length) {
    msgActive = null;
    if (pendingApply) {
      applyState(pendingApply);
      pendingApply = null;
    }
    showDecision();
    return;
  }
  const text = msgQueue.shift();
  msgActive = { text, at: performance.now() };
  reactToMessage(text);
  screenStack = [];
  renderUi();
  if (opts.auto) {
    autoTimer = setTimeout(nextMessage, Math.max(opts.speed, text.length * (opts.speed / 40)));
  }
}

/** Light animation cues from battle text: attacker lunges, target flashes, fainted mon drops. */
function reactToMessage(text) {
  const obs = shown?.obs;
  if (!obs) {
    return;
  }
  const findKey = name => {
    if (!name) {
      return null;
    }
    const enemyFirst = /^(Wild|Foe|The opposing)\s/i.test(text);
    const clean = name.replace(/^(Wild|Foe|The opposing)\s+/i, "").trim();
    const e = obs.enemies.find(x => x.name === clean);
    const p = obs.party.find(x => x.name === clean && x.onField);
    if (enemyFirst && e) {
      return `e${e.fieldIndex}`;
    }
    if (p) {
      return `p${obs.party.indexOf(p)}`;
    }
    return e ? `e${e.fieldIndex}` : null;
  };
  const flash = (key, cls) => {
    const s = sprites.get(key);
    if (s) {
      s.el.classList.remove(cls);
      void s.el.offsetWidth;
      s.el.classList.add(cls);
    }
  };
  let m = text.match(/^(.+?) used (.+?)!/);
  if (m) {
    const key = findKey(m[1]);
    if (key) {
      flash(key, key.startsWith("p") ? "bump-l" : "bump-r");
      // after the attack line, show the new HP values (bars drain like the game)
      const target = pendingApply;
      setTimeout(() => target && target === pendingApply && applyHp(target), 250);
    }
    return;
  }
  m = text.match(/^(.+?) fainted!/);
  if (m) {
    const key = findKey(m[1]);
    if (key) {
      sprites.get(key)?.el.classList.add("faint");
      if (pendingApply) {
        applyHp(pendingApply);
      }
    }
  }
}

// ------------------------------------------------------------------ field (battle scene)

function applyState(out) {
  const obs = out.decision?.obs ?? shown?.obs ?? null;
  const visual = out.visual ?? shown?.visual ?? null;
  if (!obs) {
    return;
  }
  shown = { obs, visual };
  drawField();
}

/** Update only HP bars of mons that stay on the field (mid-text), keeping sprites as they are. */
function applyHp(out) {
  const obs = out.decision?.obs;
  if (!obs || !shown) {
    return;
  }
  for (const e of obs.enemies) {
    const bar = document.querySelector(`#info-e${e.fieldIndex} .bar`);
    const old = shown.obs.enemies.find(x => x.fieldIndex === e.fieldIndex);
    if (bar && old && old.name === e.name) {
      setBar(bar, e.hpFrac);
    }
  }
  obs.party.forEach((p, i) => {
    const old = shown.obs.party[i];
    const box = document.querySelector(`#info-p${i}`);
    if (box && old && old.id === p.id) {
      setBar(box.querySelector(".bar"), p.maxHp ? p.hp / p.maxHp : 0);
      const num = box.querySelector(".hpnum");
      if (num) {
        num.textContent = `${p.hp}/${p.maxHp}`;
      }
    }
  });
}

function setBar(bar, frac, width = 48) {
  if (!bar) {
    return;
  }
  const f = Math.max(0, Math.min(1, frac));
  bar.style.width = `${Math.ceil(f * width)}px`;
  bar.style.backgroundPositionY = f > 0.5 ? "0px" : f > 0.25 ? "-2px" : "-4px";
}

const POS = {
  player: { single: [[106, 148]], double: [[74, 140], [138, 148]] },
  enemy: { single: [[236, 84]], double: [[204, 76], [268, 84]] },
};

function drawField() {
  const { obs, visual } = shown;
  const arena = visual?.arena || String(obs.biome || "plains").toLowerCase();
  const setSrc = (el, src) => {
    if (el.dataset.src !== src) {
      el.dataset.src = src;
      el.src = src;
      el.onerror = () => {
        el.onerror = null;
        el.src = A(`arenas/plains${src.match(/_(bg|a|b)\.png$/)?.[0] ?? "_bg.png"}`);
      };
    }
  };
  setSrc($("#arenaBg"), A(`arenas/${arena}_bg.png`));
  setSrc($("#arenaA"), A(`arenas/${arena}_a.png`));
  setSrc($("#arenaB"), A(`arenas/${arena}_b.png`));

  const layout = obs.double ? "double" : "single";
  const want = new Map();
  const field = obs.party.map((p, i) => ({ p, i })).filter(x => x.p.onField && !x.p.fainted);
  field.forEach(({ p, i }, k) => want.set(`p${i}`, { mon: p, vis: visual?.party?.[i], pos: POS.player[layout][Math.min(k, POS.player[layout].length - 1)], player: true }));
  obs.enemies.forEach((e, k) => {
    if (e.hpFrac > 0) {
      const vis = visual?.enemies?.find(v => v.fieldIndex === e.fieldIndex) ?? visual?.enemies?.[k];
      want.set(`e${e.fieldIndex}`, { mon: e, vis, pos: POS.enemy[layout][Math.min(e.fieldIndex, POS.enemy[layout].length - 1)], player: false });
    }
  });
  for (const [key, s] of sprites) {
    const w = want.get(key);
    if (!w || (w.vis && w.vis.sprite !== s.sprite && s.sprite)) {
      if (!w || s.monId !== (w.mon.id ?? w.mon.name)) {
        s.el.remove();
        sprites.delete(key);
      }
    }
  }
  for (const [key, w] of want) {
    let s = sprites.get(key);
    if (!s) {
      s = new MonSprite(key);
      sprites.set(key, s);
      // enemies sit behind the player's sprites
      const holder = $("#sprites");
      if (w.player) {
        holder.appendChild(s.el);
      } else {
        holder.insertBefore(s.el, holder.firstChild);
      }
    }
    s.monId = w.mon.id ?? w.mon.name;
    s.el.classList.remove("faint", "target");
    s.place(w.pos[0], w.pos[1]);
    const sprite = w.vis?.sprite ?? (w.player ? `back/${w.mon.species}` : String(w.mon.species));
    s.load(sprite, w.vis?.fallback ?? sprite);
  }
  drawInfos(want, layout);
  const wx = [obs.weatherName, obs.terrainName].filter(Boolean).map(x => x.replace(/_/g, " ").toLowerCase()).join(" · ");
  $("#hud").innerHTML = `<div>${esc(titleCase(obs.biome))} - Wave ${obs.wave}</div><div>₽${obs.money.toLocaleString()}</div>${wx ? `<div class="smalltxt">${esc(wx)}</div>` : ""}`;
}

const titleCase = s => String(s ?? "").toLowerCase().replace(/_/g, " ").replace(/\b\w/g, c => c.toUpperCase());

function drawInfos(want, layout) {
  const parts = [];
  const enemies = [...want.entries()].filter(([k]) => k.startsWith("e"));
  const players = [...want.entries()].filter(([k]) => k.startsWith("p"));
  enemies.forEach(([key, w], k) => {
    const e = w.mon;
    const boss = e.boss;
    const top = layout === "double" ? 6 + k * 30 : 24;
    const left = 10;
    const width = boss ? 178 : 130;
    const segs = boss && e.bossSegments > 1 ? Array.from({ length: e.bossSegments - 1 }, (_, i) => `<div style="left:${16 + ((i + 1) * 48) / e.bossSegments}px;top:-1px;width:1px;height:4px;background:#404040"></div>`).join("") : "";
    parts.push(`<div class="info" id="info-${key}" style="left:${left}px;top:${top}px;width:${width}px;height:31px">
      <img class="px" src="${A(`ui/${boss ? "pbinfo_enemy_boss" : "pbinfo_enemy_mini"}.png`)}" style="left:0;top:0">
      <div class="txt dark" style="left:6px;top:3px">${esc(e.name)}${w.vis?.shiny || e.shiny ? ' <span style="color:#f8d030!important">★</span>' : ""}</div>
      <div class="txt dark smalltxt" style="left:88px;top:11px">Lv${e.level}</div>
      <div class="status" style="left:6px;top:15px;${statusCss(e.status)}"></div>
      <div style="left:59px;top:20px;width:48px;height:2px"><div class="bar" style="left:0;top:0"></div>${segs}</div>
      ${e.types.map((t, i) => `<div class="typeico" style="left:${width + 2}px;top:${i * 15}px;transform:scale(.5);transform-origin:0 0;${typeCss(t)}"></div>`).join("")}
      ${stageText(e.statStages, width + 20, 2)}
    </div>`);
  });
  players.forEach(([key, w], k) => {
    const p = w.mon;
    const vis = w.vis;
    const mini = layout === "double";
    const top = mini ? 68 + k * 30 : 87;
    parts.push(`<div class="info" id="info-${key}" style="left:180px;top:${top}px;width:130px;height:42px">
      <img class="px" src="${A(`ui/${mini ? "pbinfo_player_mini" : "pbinfo_player"}.png`)}" style="left:0;top:0">
      <div class="txt dark" style="left:15px;top:5px">${esc(p.nickname ?? p.name)}${vis?.shiny ? ' <span style="color:#f8d030!important">★</span>' : ""}</div>
      <div class="txt dark smalltxt" style="left:93px;top:12px">Lv${p.level}</div>
      <div class="status" style="left:15px;top:16px;${statusCss(p.status)}"></div>
      <div style="left:69px;top:20px;width:48px;height:2px"><div class="bar" style="left:0;top:0"></div></div>
      ${mini ? "" : `<div class="txt dark hpnum" style="right:13px;top:24px">${p.hp}/${p.maxHp}</div>`}
      ${mini ? "" : `<div style="left:32px;top:37px;width:85px;height:2px"><div class="exp" style="left:0;top:0;width:${Math.round((vis?.expFrac ?? 0) * 85)}px"></div></div>`}
      ${p.types.map((t, i) => `<div class="typeico" style="left:-18px;top:${i * 8 + 4}px;transform:scale(.5);transform-origin:0 0;${typeCss(t)}"></div>`).join("")}
      ${stageText(p.statStages, -2, 22, true)}
    </div>`);
  });
  // keep old bars so the width transition animates
  const old = new Map([...document.querySelectorAll("#infos .info")].map(el => [el.id, el.querySelector(".bar")?.style.width]));
  $("#infos").innerHTML = parts.join("");
  for (const [key, w] of [...enemies, ...players]) {
    const bar = document.querySelector(`#info-${key} .bar`);
    const frac = key.startsWith("e") ? w.mon.hpFrac : w.mon.maxHp ? w.mon.hp / w.mon.maxHp : 0;
    if (old.has(`info-${key}`)) {
      bar.style.width = old.get(`info-${key}`);
      void bar.offsetWidth;
    }
    setBar(bar, frac);
  }
}

function stageText(stages, left, top, alignRight = false) {
  const parts = (stages || []).map((v, i) => (v ? `${STAGE[i]}${v > 0 ? "+" : ""}${v}` : "")).filter(Boolean);
  if (!parts.length) {
    return "";
  }
  return `<div class="txt smalltxt stages" style="${alignRight ? `right:${130 - left}px` : `left:${left}px`};top:${top}px">${parts.join(" ")}</div>`;
}

// ------------------------------------------------------------------ menus

/** Index of the legal action with this id (or matching predicate), or -1. */
const findAction = (d, pred) => d.actions.findIndex(typeof pred === "function" ? pred : a => a.id === pred);
function msgBox(text, width = 296) {
  return `<div class="msgbox"></div><div class="txt msgtext" style="width:${width}px">${esc(text).replace(/\n/g, "<br>")}</div>`;
}
function cursorAt(x, y) {
  return `<div class="cursor" style="left:${x}px;top:${y}px"></div>`;
}
function win(x, y, w, h, inner = "") {
  return `<div class="win" style="left:${x}px;top:${y}px;width:${w}px;height:${h}px"></div>${inner}`;
}

/** Base screen: items [{label, enabled, act}] with grid navigation. */
class Screen {
  constructor() {
    this.cursor = 0;
    this.cols = 1;
    this.items = [];
    this.back = null;
  }
  enabledIdx() {
    return this.items.map((it, i) => (it.enabled === false ? -1 : i)).filter(i => i >= 0);
  }
  fixCursor() {
    const en = this.enabledIdx();
    if (en.length && !en.includes(this.cursor)) {
      this.cursor = en[0];
    }
  }
  nav(dx, dy) {
    const n = this.items.length;
    if (!n) {
      return;
    }
    let c = this.cursor;
    for (let k = 0; k < n; k++) {
      if (this.cols > 1) {
        c = dx ? c + dx : c + dy * this.cols;
        if (c < 0 || c >= n) {
          return;
        }
      } else {
        c = (c + (dy || dx) + n) % n;
      }
      if (this.items[c]?.enabled !== false) {
        this.cursor = c;
        return;
      }
      if (this.cols > 1) {
        return;
      }
    }
  }
  activate(i = this.cursor) {
    const it = this.items[i];
    if (it && it.enabled !== false) {
      this.cursor = i;
      it.act();
    }
  }
  pick(n) {
    const en = this.enabledIdx();
    if (n - 1 < en.length) {
      this.activate(en[n - 1]);
    }
  }
}

function push(screen) {
  screen.fixCursor();
  screenStack.push(screen);
  renderUi();
}
function pop() {
  if (screenStack.length > 1) {
    screenStack.pop();
    renderUi();
  }
}
const topScreen = () => screenStack[screenStack.length - 1];

// ---- the live game's own English text (ui/locale-en.js, generated from the pinned game by scripts/gen-ui-locale.mjs)

function T(key, vars = {}) {
  const [ns, k] = key.split(":");
  const s = window.LIVE_TEXT?.[ns]?.[k] ?? k;
  return s.replace(/\{\{(\w+)\}\}/g, (_, v) => String(vars[v] ?? "")).replace(/\$/g, " ");
}
/** What the live screen shows beyond the legal actions (sim/live.ts); empty with a server from before it. */
const live = () => resp?.visual?.live ?? {};
const partyOf = d => (shown?.obs ?? d.obs)?.party ?? [];
const nameOf = p => p?.nickname ?? p?.name ?? "";
const money = n => "₽" + Number(n).toLocaleString("en-US");

/** Cursor positions the live handlers keep between openings (command / fight / target per field position). */
const uiMem = { cmd: [0, 0], fight: [0, 0], target: [null, null] };
/** Party screen cursor, kept while the same party screen stays open across several decisions. */
let partyMem = { group: null, cursor: 0, last: 0, left: 0, right: 0 };
const partyGroup = d => (d?.kind !== "party" ? null : d.sub === "MODIFIER_TRANSFER" || d.sub === "DISCARD" ? "MANAGE" : d.sub);

/** Several steps for one press (item + quantity + ...): each entry is an action id, or decision -> id | null (stop / skip). */
let chain = [];
function chooseChain(ids) {
  chain = ids.slice();
  nextInChain();
}
function nextInChain() {
  const d = resp?.decision;
  while (d && chain.length) {
    const head = chain.shift();
    const id = typeof head === "function" ? head(d) : head;
    if (id == null) {
      continue;
    }
    const i = findAction(d, id);
    if (i < 0) {
      chain = [];
      return false;
    }
    choose(i);
    return true;
  }
  return false;
}

/** A text over the current screen; any confirm / cancel closes it, then runs `then`. */
class NoteScreen extends Screen {
  constructor(base, text, then = null) {
    super();
    this.base = base;
    this.text = text;
    this.then = then;
    this.items = [{ label: "", act: () => this.close() }];
    this.back = () => this.close();
  }
  nav() {}
  close() {
    pop();
    this.then?.();
  }
  render() {
    const adv = '<div class="advance"></div>';
    return this.base instanceof PartyScreen ? this.base.render(this.text) + adv : (this.base?.render() ?? "") + msgBox(this.text) + adv;
  }
}
const note = (base, text, then) => push(new NoteScreen(base, text, then));
const toRoot = () => {
  screenStack.length = 1;
  renderUi();
};

/**
 * The live option window (option select, confirm, party option menu): cursor starts on the first entry, Up / Down wrap, and
 * Cancel takes the last entry unless the screen blocks it. items: {label, act, desc?, color?, prefix?, turn?(dir)}.
 */
class OptionMenu extends Screen {
  /** o: base (screen drawn underneath), text (message), cancel: fn | null (blocked) | undefined (last entry), onMove */
  constructor(items, o = {}) {
    super();
    this.items = items;
    this.o = o;
    this.cursor = 0;
    this.back = o.cancel === null ? null : (o.cancel ?? (() => this.items[this.items.length - 1].act?.()));
  }
  nav(dx, dy) {
    const n = this.items.length;
    if (dy) {
      this.o.onMove?.(this.cursor);
      this.cursor = (this.cursor + dy + n) % n;
    } else if (dx) {
      this.items[this.cursor]?.turn?.(dx);
    }
  }
  render() {
    const max = 9;
    const n = this.items.length;
    const party = this.o.base instanceof PartyScreen && !this.o.confirm;
    const start = Math.max(0, Math.min(this.cursor - max + 1, n - max));
    const rows = this.items.slice(start, start + max);
    const label = it => (typeof it.label === "function" ? it.label() : it.label);
    const w = Math.min(230, Math.max(party ? 94 : 60, ...this.items.map(it => textWidth((it.prefix ? it.prefix + "  " : "") + label(it)) + 30)));
    const h = rows.length * 16 + 13;
    const x = 319 - w;
    const y = (party ? 179 : 131) - h;
    const text = this.o.text ?? "";
    const under = this.o.base ? this.o.base.render(this.o.base instanceof PartyScreen ? text : undefined, party ? 262 - Math.max(w - 56, 0) : undefined, true) : "";
    const cur = this.items[this.cursor];
    return (
      under +
      (this.o.base instanceof PartyScreen ? "" : msgBox(text)) +
      win(x, y, w, h) +
      rows
        .map((it, k) => '<div class="txt item" data-i="' + (start + k) + '" style="left:' + (x + 19) + "px;top:" + (y + 9 + k * 16) + "px;" + (it.color ? "color:" + it.color + "!important" : "") + '">' + (it.prefix ? '<span class="pre">' + esc(it.prefix) + "</span> " : "") + esc(label(it)) + (it.suffix ? it.suffix() : "") + "</div>")
        .join("") +
      cursorAt(x + 8, y + 10 + (this.cursor - start) * 16) +
      (start > 0 ? '<div class="txt smalltxt" style="left:' + (x + w - 14) + "px;top:" + (y + 3) + 'px">↑</div>' : "") +
      (start + max < n ? '<div class="txt smalltxt" style="left:' + (x + w - 14) + "px;top:" + (y + h - 11) + 'px">↓</div>' : "") +
      (cur?.desc ? win(1, 1, Math.max(120, x - 4), 62) + '<div class="txt smalltxt" style="left:9px;top:8px;width:' + (Math.max(120, x - 4) - 16) + 'px;white-space:normal;line-height:10px!important">' + esc(cur.desc) + "</div>" : "")
    );
  }
}
let measure = null;
function textWidth(s) {
  measure ??= document.createElement("canvas").getContext("2d");
  measure.font = "16px emerald, monospace";
  return Math.ceil(measure.measureText(s).width);
}
/** Yes / No (live ConfirmUiHandler): cursor on Yes, Cancel answers No. */
const yesNo = (base, text, yes, no) =>
  new OptionMenu([{ label: T("menu:yes"), act: yes }, { label: T("menu:no"), act: no }], { base, text, confirm: true });

// ---- command (Fight / Ball / Pokémon / Run)

class CommandScreen extends Screen {
  constructor(d) {
    super();
    this.d = d;
    const f = (this.f = d.context?.fieldIndex ?? 0);
    const has = pre => d.actions.some(a => a.id === pre || a.id.startsWith(pre + ":"));
    const run = findAction(d, "run");
    this.items = [
      { label: T("commandUiHandler:fight"), act: () => push(new FightScreen(d)) },
      { label: T("commandUiHandler:ball"), act: () => push(new BallScreen(d)) },
      { label: T("commandUiHandler:pokemon"), act: () => push(switchScreen(d)) },
      { label: T("commandUiHandler:run"), act: () => (run >= 0 ? choose(run) : note(this, live().run ?? T("battle:noEscapeForce"))) },
    ];
    // Tera button (live: left of the command window once you hold a Tera Orb; it opens the fight menu in Tera mode)
    this.teraIdx = -1;
    if (has("tera")) {
      this.teraIdx = 4;
      this.items.push({ label: "Tera", tera: true, act: () => push(new FightScreen(d, true)) });
    }
    // live: back to Fight on a wave's first turn and after the Pokémon menu, else where it was
    const c = d.turn <= 1 ? 0 : uiMem.cmd[f];
    this.cursor = c === 2 || !this.items[c] ? 0 : c;
    const back = findAction(d, "back"); // second mon of a double: back to the first mon's command
    this.back = back >= 0 ? () => choose(back) : null;
  }
  nav(dx, dy) {
    // CommandUiHandler: a 2x2 grid without wrapping; LEFT from Fight / Pokémon goes to Tera, RIGHT from Tera to Fight
    const c = this.cursor;
    if (c === 4) {
      this.cursor = dx > 0 ? 0 : 4;
    } else if (dy) {
      this.cursor = dy < 0 ? c % 2 : (c % 2) + 2;
    } else if (dx < 0) {
      this.cursor = c % 2 ? c - 1 : this.teraIdx >= 0 ? 4 : c;
    } else if (dx > 0) {
      this.cursor = c % 2 ? c : c + 1;
    }
    uiMem.cmd[this.f] = this.cursor;
  }
  activate(i = this.cursor) {
    uiMem.cmd[this.f] = i;
    super.activate(i);
  }
  render() {
    const pos = [[228, 141], [276, 141], [228, 157], [276, 157]];
    const tt = this.d.context?.teraType;
    return (
      msgBox(T("commandUiHandler:actionMessage", { pokemonName: this.d.context?.mon ?? "it" }), this.teraIdx >= 0 ? 170 : 196) +
      win(214, 132, 106, 48) +
      this.items
        .map((it, i) =>
          it.tera
            ? `<div class="tera-btn item ${this.cursor === i ? "sel" : ""}" data-i="${i}" style="left:186px;top:142px" title="Tera ${esc(titleCase(tt ?? ""))}"><span class="typeico" style="position:absolute;left:-2px;top:6px;${typeCss(tt ?? "")}"></span></div>`
            : `<div class="txt item" data-i="${i}" style="left:${pos[i][0]}px;top:${pos[i][1]}px">${esc(it.label)}</div>`,
        )
        .join("") +
      (this.cursor === 4 ? cursorAt(178, 149) : cursorAt(pos[this.cursor][0] - 8, pos[this.cursor][1] + 1))
    );
  }
}

const effColor = e => (e == null ? null : e === 0 ? "#888888" : e < 1 ? "#f89058" : e > 1 ? "#88f048" : null);
const effText = e => (e == null ? "" : T("fightUiHandler:effectivenessMultiplier", { effectiveness: e }));

class FightScreen extends Screen {
  /** tera: the fight menu opened from the Tera button (moves send tera:i) */
  constructor(d, tera = false) {
    super();
    this.d = d;
    this.tera = tera;
    this.back = true;
    this.f = d.context?.fieldIndex ?? 0;
    const moves = partyOf(d)[d.context?.slot ?? 0]?.moves ?? [];
    const struggle = findAction(d, tera ? "tera:struggle" : "struggle");
    this.items = [0, 1, 2, 3].map(i => {
      const idx = findAction(d, (tera ? "tera:" : "move:") + i);
      return {
        label: moves[i]?.name ?? "-",
        move: moves[i],
        actionId: "move:" + i,
        legal: idx >= 0 || struggle >= 0,
        // live: every move can be picked; an unusable one answers why (Struggle when none is usable)
        act: () => moves[i] && (idx >= 0 ? choose(idx) : struggle >= 0 ? choose(struggle) : live().moves?.[i] && note(this, live().moves[i])),
      };
    });
    this.cursor = d.turn <= 1 || !moves[uiMem.fight[this.f]] ? 0 : uiMem.fight[this.f];
  }
  nav(dx, dy) {
    const c = this.cursor;
    this.cursor = dy ? (dy < 0 ? c % 2 : (c % 2) + 2) : dx < 0 ? c - (c % 2) : dx > 0 ? c + 1 - (c % 2) : c;
    uiMem.fight[this.f] = this.cursor;
  }
  activate(i = this.cursor) {
    uiMem.fight[this.f] = i;
    super.activate(i);
  }
  render() {
    const pos = [[18, 141], [122, 141], [18, 157], [122, 157]];
    const eff = resp?.visual?.effectiveness ?? {};
    const cur = this.items[this.cursor];
    const m = cur?.move;
    const effs = (eff[cur?.actionId] ?? []).filter(x => x != null);
    const best = effs.length ? Math.max(...effs) : null;
    const row = (label, v, y) => `<div class="txt smalltxt" style="left:234px;top:${y}px">${esc(label)}</div><div class="txt smalltxt" style="right:8px;top:${y}px">${esc(v)}</div>`;
    const info = m
      ? `<div class="typeico" style="left:234px;top:137px;${typeCss(m.type)}"></div><div class="catico" style="left:270px;top:139px;${catCss(m.category)}"></div>${best != null ? `<div class="txt smalltxt" style="right:8px;top:140px;color:${effColor(best) ?? "#f8f8f8"}!important">${effText(best)}</div>` : ""}` +
        row(T("fightUiHandler:pp"), m.pp + "/" + m.ppMax, 151) + row(T("fightUiHandler:power"), m.power > 0 ? m.power : "---", 160) + row(T("fightUiHandler:accuracy"), m.accuracy > 0 ? m.accuracy : "---", 169)
      : "";
    return (
      `<div class="msgbox"></div>` +
      (this.tera ? `<div class="txt smalltxt" style="left:10px;top:132px;color:#f8a8f8!important">Tera ${esc(titleCase(this.d.context?.teraType ?? ""))}</div>` : "") +
      win(226, 132, 94, 48) +
      this.items
        .map((it, i) => {
          const es = (eff[it.actionId] ?? []).filter(x => x != null);
          const c = es.length ? effColor(Math.max(...es)) : null;
          return `<div class="txt item ${it.legal || !it.move ? "" : "disabled"}" data-i="${i}" style="left:${pos[i][0]}px;top:${pos[i][1]}px;${c ? `color:${c}!important` : ""}">${esc(it.label)}</div>`;
        })
        .join("") +
      cursorAt(pos[this.cursor][0] - 8, pos[this.cursor][1] + 1) +
      info
    );
  }
}

/** Every ball with its count, then Cancel; a ball you have none of does nothing, a refused throw says why. */
class BallScreen extends OptionMenu {
  constructor(d) {
    const L = live();
    const root = topScreen();
    const icons = ["pb", "gb", "ub", "rb", "mb"];
    const names = ["pokeBall", "greatBall", "ultraBall", "rogueBall", "masterBall"];
    const items = names.map((n, t) => {
      const idx = findAction(d, "ball:" + t);
      const count = L.balls?.[t] ?? d.actions[idx]?.data?.count ?? (d.obs?.balls?.[t] ?? 0);
      return {
        label: T("pokeball:" + n),
        count,
        icon: icons[t],
        act: () => {
          if (count <= 0) {
            return;
          }
          const why = L.ball ?? (t < 4 ? L.ballStrong : null);
          if (idx >= 0) {
            choose(idx);
          } else if (why) {
            toRoot();
            note(root, why);
          }
        },
      };
    });
    items.push({ label: T("commandUiHandler:ballCancel"), act: () => pop() });
    super(items, {});
    this.root = root;
  }
  render() {
    const h = this.items.length * 16 + 12;
    const y = 132 - h;
    return (
      this.root.render() +
      win(208, y, 112, h) +
      this.items
        .map((it, i) => (it.icon ? `<img class="px" src="${A(`items/${it.icon}.png`)}" style="left:220px;top:${y + 2 + i * 16}px;width:20px;height:20px" onerror="this.remove()">` : "") + `<div class="txt item" data-i="${i}" style="left:${it.icon ? 242 : 226}px;top:${y + 8 + i * 16}px">${esc(it.label)}</div>${it.count != null ? `<div class="txt" style="right:8px;top:${y + 8 + i * 16}px">×${it.count}</div>` : ""}`)
        .join("") +
      cursorAt(216, y + 9 + this.cursor * 16)
    );
  }
}

/** Target pick: the flashing sprite is the cursor. Up / Down change side, Left / Right move within it; Cancel reopens the command menu. */
class TargetScreen extends Screen {
  constructor(d) {
    super();
    this.d = d;
    this.items = d.actions.map((a, i) => ({ label: a.label, a, act: () => choose(i) })).filter(it => it.a.id.startsWith("target:"));
    const cancel = findAction(d, "cancel");
    this.back = cancel >= 0 ? () => choose(cancel) : null;
    this.f = Math.max(0, d.context?.fieldIndex ?? 0);
    const at = d.turn <= 1 ? -1 : this.at(uiMem.target[this.f]);
    this.cursor = at >= 0 ? at : 0;
  }
  bi(i = this.cursor) {
    return this.items[i]?.a.data?.battlerIndex;
  }
  at(b) {
    return this.items.findIndex(it => b != null && it.a.data?.battlerIndex === b);
  }
  nav(dx, dy) {
    const b = this.bi();
    if (b == null) {
      return; // all targets at once: only confirm / cancel
    }
    const first = pred => this.items.findIndex(it => pred(it.a.data.battlerIndex));
    const to = dy < 0 ? (b < 2 ? first(t => t >= 2) : -1) : dy > 0 ? (b >= 2 ? first(t => t < 2) : -1) : dx < 0 ? (b % 2 ? this.at(b - 1) : -1) : b % 2 ? -1 : this.at(b + 1);
    if (to >= 0) {
      this.cursor = to;
    }
  }
  activate(i = this.cursor) {
    uiMem.target[this.f] = this.bi(i) ?? uiMem.target[this.f];
    super.activate(i);
  }
  render() {
    sprites.forEach(s => s.el.classList.remove("target"));
    const b = this.bi();
    const keys = b == null ? null : [b >= 2 ? "e" + (b - 2) : "p" + b];
    sprites.forEach((s, k) => (!keys || keys.includes(k)) && s.el.classList.add("target"));
    return (
      `<div class="msgbox"></div>` +
      this.items.map((it, i) => `<div class="txt item" data-i="${i}" style="left:${22 + i * 74}px;top:149px">${esc(it.label)}</div>`).join("") +
      cursorAt(14 + this.cursor * 74, 150)
    );
  }
}

// ---- party screen (live PartyUiHandler): every slot opens its option menu; slot 6 = Cancel, 7 = the Transfer / Discard button

class PartyScreen extends Screen {
  /**
   * o: open(slot) -> what confirming a slot does; cancel: fn | null (not allowed here, as live); toggle: {discard, act};
   * text: message; slotText: string[] in place of the HP bars; picked: slot drawn as picked up; cursor: start slot
   */
  constructor(d, o = {}) {
    super();
    this.d = d;
    this.o = o;
    this.party = partyOf(d);
    this.back = o.cancel ?? null;
    this.manage = !!o.toggle || partyGroup(d) === "MANAGE";
    this.battlers = live().double ?? d.obs?.double ? 2 : 1;
    this.keep = !!partyGroup(d);
    this.m = this.keep ? partyMem : { cursor: 0, last: 0, left: 0, right: 0 };
    this.items = this.party.map((p, s) => ({ label: nameOf(p), act: () => o.open?.(s) }));
    this.items[6] = { label: T("partyUiHandler:cancelButton"), act: () => this.back?.() };
    if (o.toggle) {
      this.items[7] = { label: T(o.toggle.discard ? "partyUiHandler:discard" : "partyUiHandler:transfer"), act: o.toggle.act };
    }
    if (o.cursor != null) {
      this.m.cursor = o.cursor;
    }
    if (this.m.cursor < 6 && this.m.cursor >= this.party.length) {
      this.m.cursor = this.party.length - 1;
    }
    this.cursor = this.m.cursor;
  }
  fixCursor() {}
  setCur(c) {
    if (c !== this.cursor) {
      this.m.last = this.cursor;
      this.cursor = this.m.cursor = c;
    }
  }
  activate(i = this.cursor) {
    if (this.items[i]) {
      this.setCur(i);
      this.items[i].act();
    }
  }
  nav(dx, dy) {
    // PartyUiHandler.processPartyDirectionalInput
    const n = this.party.length;
    const bc = this.battlers;
    const dbl = bc === 2;
    const c = this.cursor;
    const m = this.m;
    if (m.last < bc) {
      m.left = m.last;
    } else if (m.last < 6) {
      m.right = m.last;
    }
    const btn = !!this.items[7];
    if (dy < 0) {
      if (btn && c === 1) {
        this.setCur(dbl ? 0 : 7);
      } else if (btn && c === 2) {
        this.setCur(dbl ? 7 : 1);
      } else if (btn && c === 6) {
        this.setCur(n <= bc ? 7 : n - 1);
      } else if (btn && c === 7) {
        this.setCur(dbl && n > 1 ? 1 : 0);
      } else {
        this.setCur(c ? (c < 6 ? c - 1 : n - 1) : 6);
      }
    } else if (dy > 0) {
      if (btn && c === 0) {
        this.setCur(dbl && n > 1 ? 1 : 7);
      } else if (btn && c === 1) {
        this.setCur(dbl ? 7 : n > 2 ? 2 : 6);
      } else if (btn && c === 7) {
        this.setCur(n > bc ? bc : 6);
      } else {
        this.setCur(c < 6 ? (c < n - 1 ? c + 1 : 6) : 0);
      }
    } else if (dx < 0) {
      if (c === 6) {
        this.setCur(btn ? 7 : Math.min(m.left, n - 1));
      } else if (c >= bc && c < 6) {
        this.setCur(m.left);
      }
    } else if (dx > 0) {
      if (c === 7 || n <= bc) {
        this.setCur(6);
      } else if (c < bc) {
        this.setCur(m.right >= bc && m.right < n ? m.right : bc);
      }
    }
  }
  render(text, msgW = 262, menuOpen = false) {
    const dbl = this.battlers === 2;
    const short = dbl && this.manage;
    const html = [`<div class="overlay party" style="background-image:url('${A(`ui/party_bg${short ? "_double_manage" : dbl ? "_double" : ""}.png`)}')"></div>`];
    const icons = [];
    this.party.forEach((p, s) => {
      const sel = this.cursor === s;
      const fnt = p.fainted || p.hp <= 0;
      const main = s < this.battlers;
      const [x, y] = main ? [9, 31.5 - (dbl ? (short ? 20 : 8) : 0) + (short ? 47 : 64) * s] : [143, (dbl ? -56 : -16) + (dbl ? 36 : 28) * s];
      const fh = main ? (short ? 41 : 49) : 24;
      const frame = fh * ((this.o.picked === s ? 4 : fnt ? 2 : 0) + (sel ? 1 : 0));
      const frac = p.maxHp ? p.hp / p.maxHp : 0;
      const hpFrame = frac > 0.5 ? 0 : frac > 0.25 ? -3 : -6;
      const vis = resp?.visual?.party?.[s] ?? shown?.visual?.party?.[s];
      // Able / Not able / Learned in place of the HP bar (transfer target, TM / evolution / form item screens), as live
      const st = this.o.slotText ? (this.o.slotText[s] ?? "") : null;
      const up = short && main ? -8 : 0;
      const at = main ? { nx: 24, ny: 10 + up, lx: 32, ly: 22 + up, hx: 8, hy: 31 + up, tx: 32, ty: 32 + up } : { nx: 21, ny: 2, lx: 29, ly: 13, hx: 72, hy: 6, tx: 94, ty: 6 };
      html.push(`<div class="${main ? "pslot-main" : "pslot"}${short && main ? " short" : ""} item" data-i="${s}" style="left:${x}px;top:${y}px;background-position:0 -${frame}px">
          <div id="picon-${s}" style="left:${main ? -12 : -14}px;top:${main ? -10 : -4}px"></div>
          <div class="txt" style="left:${at.nx}px;top:${at.ny}px;max-width:${main ? 80 : 54}px;overflow:hidden">${esc(nameOf(p))}</div>
          <div class="txt smalltxt" style="left:${at.lx - 8}px;top:${at.ly}px">Lv${p.level}${p.status ? ` ${esc(p.status)}` : ""}${p.fused ? " ◆" : ""}</div>
          ${st != null ? `<div class="txt slottext" style="left:${at.tx}px;top:${at.ty}px">${esc(st)}</div>` : `<div class="php" style="left:${at.hx}px;top:${at.hy}px"><div class="fill" style="width:${Math.ceil(frac * 80)}px;background-position-y:${hpFrame}px"></div></div>
          <div class="txt smalltxt" style="right:${main ? 5 : 6}px;top:${at.hy + 8}px">${p.hp}/${p.maxHp}</div>`}</div>`);
      if (vis?.icon) {
        icons.push([s, vis.icon]);
      }
    });
    if (this.items[7]) {
      const sel = this.cursor === 7;
      html.push(`<div class="ptoggle item" data-i="7" style="left:${dbl ? 26 : 22}px;top:${dbl ? 109 : 94}px;background-image:url('${A(`ui/party_${this.o.toggle.discard ? "discard" : "transfer"}.png`)}');background-position:0 -${sel ? 25 : 0}px"><div class="txt" style="left:29px;top:6px">${esc(this.items[7].label)}</div></div>`);
    }
    html.push(`<div class="pcancel item ${this.back ? "" : "disabled"}" data-i="6" style="left:265px;top:156px;background-position:0 -${this.cursor === 6 ? 16 : 0}px"><div class="txt" style="left:16px;top:1px">${esc(this.items[6].label)}</div></div>`);
    const t = text ?? (this.cursor === 6 ? null : this.cursor === 7 ? T("partyUiHandler:changeMode") : (this.o.text ?? T("partyUiHandler:choosePokemon")));
    if (t != null) {
      const lines = t.includes("\n") || textWidth(t) > msgW - 18;
      const h = lines ? 42 : 30;
      html.push(win(1, 179 - h, msgW, h) + `<div class="txt ptext" style="left:10px;top:${179 - h + 8}px;width:${msgW - 16}px">${esc(t).replace(/\n/g, "<br>")}</div>`);
    }
    void menuOpen;
    queueMicrotask(async () => {
      for (const [s, icon] of icons) {
        const holder = document.getElementById("picon-" + s);
        if (holder && !holder.firstChild) {
          const c = await iconCanvas(icon);
          if (!holder.firstChild) {
            holder.appendChild(c);
          }
        }
      }
    });
    return html.join("");
  }
}

/** Live addCommonOptions: Summary, Pokédex, Rename, Pause / Unpause Evolution (the last two when this run has them). */
function commonOptions(d, base, s, pre = "") {
  const mon = base.party[s];
  const out = [
    { label: T("partyUiHandler:summary"), act: () => push(new SummaryScreen(mon, base)) },
    { label: T("partyUiHandler:pokedex"), act: () => push(new DexScreen(mon)) },
  ];
  const ren = findAction(d, pre ? "check_rename" : "rename:" + s);
  if (ren >= 0) {
    out.push({ label: T("partyUiHandler:rename"), act: () => choose(ren) });
  }
  const evo = findAction(d, pre ? "check_evo" : "pause_evo:" + s);
  if (evo >= 0) {
    const paused = d.actions[evo].data?.paused;
    out.push({
      label: T(paused ? "partyUiHandler:unpauseEvolution" : "partyUiHandler:pauseEvolution"),
      act: () => {
        pop();
        note(base, T(paused ? "partyUiHandler:unpausedEvolutions" : "partyUiHandler:pausedEvolutions", { pokemonName: nameOf(mon) }), () => choose(evo));
      },
    });
  }
  return out;
}
const cancelOption = (act = () => pop()) => ({ label: T("partyUiHandler:cancel"), act });
const DO_WHAT = () => T("partyUiHandler:doWhatWithThisPokemon");

/** Open a mon's option menu over the party screen; Cancel is its last entry. */
const openMenu = (base, items, text = DO_WHAT(), extra = {}) => push(new OptionMenu([...items, cancelOption()], { base, text, ...extra }));

/** Refuse a pick the way live does: the options close and the text shows over the party screen. */
const refuse = (base, text) => {
  pop();
  if (text) {
    note(base, text);
  }
};

/** The command menu's Pokémon button (PartyUiMode.SWITCH): bench mons have Send Out [+ Pass Baton] first. */
function switchScreen(d) {
  const root = topScreen();
  const base = new PartyScreen(d, {
    cancel: () => pop(),
    open: s => {
      const items = [];
      if (s >= base.battlers) {
        const send = (id, label) => {
          const i = findAction(d, id);
          items.push({
            label,
            act: () => {
              const L = live();
              if (i >= 0) {
                choose(i);
              } else if (L.refuse?.[s]) {
                refuse(base, L.refuse[s]);
              } else if (L.switchTrap) {
                toRoot();
                note(root, L.switchTrap);
              } else {
                refuse(base, T("partyUiHandler:cannotSwitch"));
              }
            },
          });
        };
        send("switch:" + s, T("partyUiHandler:sendOut"));
        if (d.context?.baton) {
          send("baton:" + s, T("partyUiHandler:passBaton"));
        }
      }
      openMenu(base, [...items, ...commonOptions(d, base, s)]);
    },
  });
  return base;
}

/** The screen's own option by party mode, with its live label. */
const MODE_OPTION = { FAINT_SWITCH: "sendOut", POST_BATTLE_SWITCH: "sendOut", TM_MODIFIER: "teach", REVIVAL_BLESSING: "revive", RELEASE: "release", SELECT: "select" };
const GOODBYE = ["goodbye", "byebye", "farewell", "soLong", "thisIsWhereWePart", "illMissYou", "illNeverForgetYou", "untilWeMeetAgain", "sayonara", "smellYaLater"];
/** PartyUiHandler.getReleaseMessage's weights; shown only here, so it uses no game RNG. */
const goodbye = name => {
  const r = Math.random() * 128;
  return T("partyUiHandler:" + GOODBYE[[20, 40, 60, 80, 100, 108, 116, 124, 127, 128].findIndex(x => r < x)], { pokemonName: name });
};

/** Every party screen that picks a mon for something: faint / post-battle switch, items, TMs, moves, release, revive. */
function pickScreen(d) {
  const cancel = findAction(d, "cancel");
  const L = live();
  const noEffect = T("partyUiHandler:anyEffect");
  const base = new PartyScreen(d, {
    cancel: cancel >= 0 ? () => choose(cancel) : null,
    slotText: d.context?.slotText,
    open: s => {
      const mon = base.party[s];
      if (d.sub === "MOVE_MODIFIER") {
        const items = (mon.moves ?? []).map((m, k) => {
          const i = findAction(d, "slot:" + s + "/move:" + k);
          return { label: m.name + (L.showPp ? " " + m.pp + "/" + m.ppMax : ""), act: () => (i >= 0 ? choose(i) : refuse(base, L.refuse?.[s] ?? L.moveRefuse?.[s]?.[k] ?? noEffect)) };
        });
        openMenu(base, items, T("partyUiHandler:selectAMove"));
        return;
      }
      if (d.sub === "REMEMBER_MOVE_MODIFIER") {
        const acts = d.actions.filter(a => a.id.startsWith("slot:" + s + "/relearn:"));
        const list = L.relearn?.[s] ?? acts.map(a => ({ name: a.label.replace(/^.*?: /, "") }));
        const items = list.map((m, k) => {
          const i = findAction(d, "slot:" + s + "/relearn:" + k);
          return { label: m.name, prefix: m.level > 0 ? String(m.level) : "", desc: m.info, act: () => (i >= 0 ? choose(i) : refuse(base, L.refuse?.[s] ?? noEffect)) };
        });
        openMenu(base, items);
        return;
      }
      const items = [];
      const sw = d.sub === "FAINT_SWITCH" || d.sub === "POST_BATTLE_SWITCH";
      if (!sw || s >= base.battlers) {
        const i = findAction(d, "slot:" + s);
        const baton = d.actions.some(a => a.data?.baton);
        items.push({
          label: T("partyUiHandler:" + (sw && baton ? "passBaton" : (MODE_OPTION[d.sub] ?? "apply"))),
          act: () => {
            if (i < 0) {
              refuse(base, L.refuse?.[s] ?? (sw ? T("partyUiHandler:noEnergy", { pokemonName: nameOf(mon) }) : noEffect));
            } else if (d.sub === "RELEASE") {
              pop();
              note(base, goodbye(nameOf(mon)), () => choose(i));
            } else {
              choose(i);
            }
          },
        });
      }
      openMenu(base, [...items, ...commonOptions(d, base, s)]);
    },
  });
  return base;
}

/** A reward / shop item nobody can use: live still opens its party screen, refuses every mon, and Cancel goes back. */
function uselessItemScreen(d, card) {
  const base = new PartyScreen(d, {
    cancel: () => pop(),
    open: s => openMenu(base, [{ label: T("partyUiHandler:" + (card.option ?? "apply")), act: () => refuse(base, card.refuse?.[s] ?? T("partyUiHandler:anyEffect")) }, ...commonOptions(d, base, s)]),
  });
  return base;
}

/** DNA Splicers: Apply on the first mon, Splice on the partner; Unsplice on a fused one. */
function spliceScreen(d) {
  const from = d.context.from;
  const first = d.context.stage === "from";
  const cancel = findAction(d, first ? "cancel" : "back");
  const base = new PartyScreen(d, {
    cancel: cancel >= 0 ? () => choose(cancel) : null,
    picked: first ? undefined : from,
    open: s => {
      const items = [];
      if (first || s !== from) {
        const i = findAction(d, first ? "splice_from:" + s : "splice:" + from + "+" + s);
        items.push({ label: T(first ? "partyUiHandler:apply" : "partyUiHandler:splice"), act: () => (i >= 0 ? choose(i) : refuse(base, live().refuse?.[s] ?? T("partyUiHandler:anyEffect"))) });
      }
      items.push(...commonOptions(d, base, s));
      const un = findAction(d, "unsplice:" + s);
      if (un >= 0) {
        items.push({ label: T("partyUiHandler:unsplice"), act: () => choose(un) });
      }
      openMenu(base, items, first ? T("partyUiHandler:selectAnotherPokemonToSplice") : DO_WHAT());
    },
  });
  return base;
}

/** "Do you really want to ...?" Yes / No over the party screen, for a confirm the sim is already asking. */
function partyConfirm(d, yes, no, text, after = null) {
  const base = new PartyScreen(d, { cursor: d.context?.slot ?? undefined });
  const y = findAction(d, yes);
  return yesNo(base, text ?? d.prompt, () => (after ? note(base, after, () => choose(y)) : choose(y)), () => choose(findAction(d, no)));
}

/** Check Team (party CHECK mode): mon -> option menu -> swap target / Yes-No confirm. */
function checkScreen(d) {
  const { stage, slot } = d.context;
  const party = partyOf(d);
  const mon = party[slot];
  if (stage === "rename") {
    return new RenameScreen(d);
  }
  if (stage === "mon") {
    const cancel = findAction(d, "cancel");
    return new PartyScreen(d, { cancel: () => choose(cancel), open: s => choose(findAction(d, "check_mon:" + s)) });
  }
  const back = findAction(d, "back");
  if (stage === "swap") {
    const drop = () => chooseChain(["back", "back"]); // live: back to picking a mon, not to the first one's menu
    const base = new PartyScreen(d, {
      cancel: drop,
      picked: slot,
      open: s => {
        const i = findAction(d, "check_swap:" + s);
        if (s === slot) {
          drop();
        } else if (i >= 0) {
          choose(i);
        } else {
          note(base, T("partyUiHandler:cannotSwitch"));
        }
      },
    });
    return base;
  }
  if (stage === "options") {
    const base = new PartyScreen(d, { cursor: slot });
    // live order: Summary, Swap, Pokédex, Rename, Pause Evolution, Unsplice, Release, form items, Cancel
    const items = commonOptions(d, base, slot, "check");
    if (party.length >= 2) {
      const i = findAction(d, "check_swap");
      items.splice(1, 0, { label: T("partyUiHandler:switch"), act: () => (i >= 0 ? choose(i) : note(base, T("partyUiHandler:cannotSwitch"), () => choose(back))) });
    }
    const un = findAction(d, "check_unsplice");
    if (un >= 0) {
      items.push({ label: T("partyUiHandler:unsplice"), act: () => choose(un) });
    }
    const rel = findAction(d, "check_release");
    const onField = slot < base.battlers && !mon.fainted;
    items.push({
      label: T("partyUiHandler:release"),
      // the sim never releases your last able mon (live lets you, and the run cannot go on)
      act: () => (rel >= 0 ? choose(rel) : note(base, onField ? T("partyUiHandler:releaseInBattle") : "The sim keeps your last able Pokémon.", () => choose(back))),
    });
    d.actions.forEach((a, i) => a.id.startsWith("check_form:") && items.push({ label: a.label, a, act: () => choose(i) }));
    items.push(cancelOption(() => choose(back)));
    const menu = new OptionMenu(items, { base, text: DO_WHAT() });
    // after a form item toggle live keeps this menu open with the cursor on that option
    menu.cursor = Math.max(0, d.context.cursor ? items.findIndex(it => it.a?.id === d.context.cursor) : 0);
    return menu;
  }
  if (stage === "release") {
    return partyConfirm(d, "check_release_yes", "check_release_no", T("partyUiHandler:releaseConfirmation", { pokemonName: nameOf(mon) }), goodbye(nameOf(mon)));
  }
  return partyConfirm(d, "check_unsplice_yes", "check_unsplice_no");
}

/**
 * Manage Items (Transfer / Discard): one menu per mon with "Item (quantity)", Left / Right change the quantity, All, Cancel.
 * The sim asks item and quantity as separate steps, so confirming sends them together.
 */
function manageScreen(d) {
  const c = d.context;
  const discard = d.sub === "DISCARD";
  const pre = discard ? "discard_" : "xfer_";
  const party = partyOf(d);
  const heldOf = s => live().held?.[s] ?? (s === c.from ? c.items : d.actions[findAction(d, pre + "from:" + s)]?.data?.items) ?? [];
  const text = T(discard ? "partyUiHandler:partyDiscard" : "partyUiHandler:partyTransfer");
  const untilFrom = [1, 2, 3].map(() => x => (partyGroup(x) === "MANAGE" && x.context?.stage !== "from" ? "back" : null));
  const itemMenu = (base, s, inside) => {
    const held = heldOf(s);
    const qty = held.map(h => h.count);
    const close = () => (inside ? chooseChain(untilFrom) : pop());
    const go = k => {
      const item = k === "all" ? null : held[k];
      const steps = [...(inside ? [] : [pre + "from:" + s]), pre + "item:" + k, ...(item && item.count > 1 ? [pre + "qty:" + qty[k]] : [])];
      if (!discard) {
        chooseChain(steps);
        return;
      }
      if (!inside) {
        pop();
      }
      push(yesNo(base, T("partyUiHandler:discardConfirmation"), () => chooseChain([...steps, "discard_yes"]), () => (inside ? chooseChain(untilFrom) : pop())));
    };
    const items = held.map((h, k) => ({
      label: h.name,
      suffix: () => (h.count > 1 ? ` <span style="position:static${h.full ? ";color:#f89890!important" : ""}">(${qty[k]})</span>` : ""),
      turn: dir => {
        if (h.count > 1) {
          qty[k] = ((qty[k] - 1 + dir + h.count) % h.count) + 1;
        }
      },
      act: () => go(k),
    }));
    if (held.length > 1) {
      items.push({ label: T("partyUiHandler:all") + " (" + held.length + ")", act: () => go("all") });
    }
    items.push(cancelOption(close));
    return new OptionMenu(items, {
      base,
      text: T(discard ? "partyUiHandler:changeQuantityDiscard" : "partyUiHandler:changeQuantity"),
      onMove: k => !discard && k < qty.length && (qty[k] = held[k].count), // live transfer mode resets it when you move on
    });
  };
  if (c.stage === "from") {
    const cancel = findAction(d, "cancel");
    const mode = findAction(d, "xfer_mode");
    const base = new PartyScreen(d, {
      text,
      cancel: () => choose(cancel),
      toggle: mode >= 0 ? { discard, act: () => choose(mode) } : null,
      open: s => push(itemMenu(base, s, false)),
    });
    return base;
  }
  if (c.stage === "item") {
    return itemMenu(new PartyScreen(d, { text, cursor: c.from, toggle: { discard } }), c.from, true);
  }
  if (c.stage === "qty") {
    // only reached when a run is resumed between the two steps
    return new OptionMenu([...d.actions.map((a, i) => ({ label: a.id === "back" ? T("partyUiHandler:cancel") : a.label, act: () => choose(i) }))], { base: new PartyScreen(d, { text, cursor: c.from, toggle: { discard } }), text: d.prompt });
  }
  if (c.stage === "confirm") {
    return partyConfirm(d, "discard_yes", "discard_no", T("partyUiHandler:discardConfirmation"));
  }
  // transfer target: Able / Not able on the slots; Transfer on a mon that cannot take it just ends the pick, as live
  const base = new PartyScreen(d, {
    text,
    toggle: { discard: false, act: () => {} },
    picked: c.from,
    slotText: c.slotText,
    cancel: () => chooseChain(untilFrom),
    open: s => {
      const i = findAction(d, "xfer_to:" + s);
      openMenu(base, [{ label: T("partyUiHandler:transfer"), act: () => (i >= 0 ? choose(i) : chooseChain(untilFrom)) }, ...commonOptions(d, base, s)]);
    },
  });
  void party;
  return base;
}

// ---- generic option window over nothing in particular ("all legal actions", Pokédex lists)

class ListScreen extends Screen {
  constructor(d, actionIdxs, title, back = false, labelFn = a => a.label, header = "") {
    super();
    this.d = d;
    this.title = title;
    this.header = header;
    this.back = back ? true : null;
    this.items = actionIdxs.map(i => ({ label: labelFn(d.actions[i]), a: d.actions[i], act: () => choose(i) }));
    if (back) {
      this.items.push({ label: "Cancel", act: () => pop() });
    }
  }
  render() {
    const rows = this.items.length;
    const maxRows = 9;
    const start = Math.max(0, Math.min(this.cursor - maxRows + 1, rows - maxRows));
    const vis = this.items.slice(start, start + maxRows);
    const width = Math.min(300, Math.max(110, ...this.items.map(it => it.label.length * 6 + 40)));
    const h = vis.length * 13 + 14 + (this.header ? 14 : 0);
    const x = 320 - width;
    const y = Math.max(0, 132 - h);
    const hy = this.header ? 14 : 0;
    return (
      (this.noMsg ? "" : msgBox(this.title, Math.min(296, x - 16 > 120 ? x - 16 : 296))) +
      win(x, y, width, h) +
      (this.header ? `<div class="txt smalltxt" style="left:${x + 10}px;top:${y + 8}px">${this.header}</div>` : "") +
      vis
        .map((it, k) => {
          const i = start + k;
          const move = it.a?.data?.moveId != null ? null : null;
          return `<div class="txt item" data-i="${i}" style="left:${x + 18}px;top:${y + 8 + hy + k * 13}px">${esc(it.label)}${move ?? ""}</div>`;
        })
        .join("") +
      cursorAt(x + 9, y + 9 + hy + (this.cursor - start) * 13) +
      (rows > maxRows ? `<div class="txt smalltxt" style="left:${x + width - 30}px;top:${y + h - 10}px">${this.cursor + 1}/${rows}</div>` : "")
    );
  }
}

const NATURES = ["Hardy", "Lonely", "Brave", "Adamant", "Naughty", "Bold", "Docile", "Relaxed", "Impish", "Lax", "Timid", "Hasty", "Serious", "Jolly", "Naive", "Modest", "Mild", "Quiet", "Bashful", "Rash", "Calm", "Gentle", "Sassy", "Careful", "Quirky"];

/**
 * Summary (live SummaryUiHandler, pages Profile / Stats / Moves; Left / Right turn the page, X / Z close). UI only: it reads
 * the shown observation, sends nothing to the sim and is not logged, so it has no action id and no RL slot.
 */
class SummaryScreen extends Screen {
  /** base: the party screen it was opened from (Up / Down then go through the party, as live) */
  constructor(mon, base = null) {
    super();
    this.mon = mon;
    this.base = base;
    this.page = 0;
    this.items = [{ label: "", act: () => pop() }];
    this.back = true;
  }
  nav(dx, dy) {
    if (dx) {
      this.page = Math.max(0, Math.min(2, this.page + dx));
    } else if (dy && this.base) {
      this.mon = this.base.party[this.base.party.indexOf(this.mon) + dy] ?? this.mon;
    }
  }
  render() {
    const p = this.mon;
    const title = ["Profile", "Stats", "Moves"][this.page];
    const rows = [];
    if (this.page === 0) {
      rows.push(`${p.nickname ?? p.name}${p.nickname ? ` (${p.name})` : ""}  Lv${p.level}${p.fused ? "  (spliced)" : ""}`);
      rows.push(`Type: ${(p.types ?? []).join(" / ")}${p.teraType ? `   Tera: ${p.teraType}` : ""}`);
      rows.push(`Ability: ${p.ability ?? ""}`);
      rows.push(`Nature: ${NATURES[p.nature] ?? "?"}`);
      rows.push(`HP ${p.hp}/${p.maxHp}${p.status ? `   ${p.status}` : ""}${p.evoPaused ? "   evolution paused" : ""}`);
      rows.push(`Held: ${(p.items ?? []).map(i => `${i.name}${i.count > 1 ? ` x${i.count}` : ""}`).join(", ") || "none"}`);
    } else if (this.page === 1) {
      ["HP", "Attack", "Defense", "Sp. Atk", "Sp. Def", "Speed"].forEach((n, i) => rows.push(`${n.padEnd(8)} ${p.stats?.[i] ?? "?"}`));
    } else {
      (p.moves ?? []).forEach(m => rows.push(`${m.name}  ${m.type ?? ""}  PP ${m.pp}/${m.ppMax}  Pow ${m.power > 0 ? m.power : "-"}  Acc ${m.accuracy > 0 ? m.accuracy : "-"}`));
    }
    return (
      `<div class="overlay party"></div>` +
      win(8, 8, 304, 150) +
      `<div class="txt" style="left:18px;top:14px">${esc(title)}</div><div class="txt smalltxt" style="left:220px;top:16px">◀ ${this.page + 1}/3 ▶</div>` +
      rows.map((r, k) => `<div class="txt smalltxt" style="left:18px;top:${34 + k * 14}px">${esc(r)}</div>`).join("") +
      msgBox(`${T("partyUiHandler:summary")}: ◀ ▶${this.base ? "  ▲ ▼" : ""}`)
    );
  }
}

/** Pokédex page menu (live PokedexPageUiHandler MenuOptions, with each option's description). */
const DEX_MENU = [
  ["Base Stats", "Show its base stats."],
  ["Abilities", "Show its unlocked abilities and passive."],
  ["Level Moves", "Show moves it can learn by leveling up."],
  ["Egg Moves", "Show its unlocked Egg moves."],
  ["TM Moves", "Show moves it can learn from a TM."],
  ["Biomes", "Show locations where it can be found."],
  ["Natures", "Show its unlocked natures."],
  ["Ribbons", "Show its ribbons."],
  ["Evolutions", "Show its evolutions and battle forms."],
];

/**
 * Pokédex page (live party option "Pokédex" -> PokedexPageUiHandler for the mon's species and form). UI only: species data
 * comes from the server's "dex" command (not the observation), nothing is sent to the sim as a step and nothing is logged.
 * Natures and Ribbons are account data (unlocked natures, ribbons) that the offline sim has no copy of.
 */
class DexScreen extends Screen {
  constructor(mon) {
    super();
    this.mon = mon;
    this.back = true;
    this.dex = null;
    this.err = null;
    this.note = null;
    this.items = DEX_MENU.map(([label, desc], i) => ({ label, desc, act: () => this.open(i) }));
    api("dex", { species: mon.species, monId: mon.id })
      .then(
        o => {
          this.dex = o.dex;
        },
        e => {
          this.err = e.message;
        },
      )
      .finally(() => {
        if (topScreen() === this) {
          renderUi();
        }
      });
  }
  nav(dx, dy) {
    this.note = null;
    super.nav(0, dy || dx);
  }
  open(i) {
    const x = this.dex;
    if (!x) {
      return;
    }
    const row = (label, info = "", enabled = true) => ({ label, info, enabled });
    let rows = [];
    let empty = "";
    if (i === 0) {
      rows = ["HP", "Attack", "Defense", "Sp. Atk", "Sp. Def", "Speed"].map((n, k) => row(`${n.padEnd(8)} ${x.baseStats[k]}`)).concat(row(`Total    ${x.baseTotal}`));
    } else if (i === 1) {
      rows = x.abilities.map(a => row(a.name, a.description));
      if (x.hidden) {
        rows.push(row("Hidden:", "", false), row(x.hidden.name, x.hidden.description));
      }
      if (x.passive) {
        rows.push(row("Passive:", "", false), row(x.passive.name, x.passive.description));
      }
    } else if (i === 2) {
      const how = l => (l === 0 ? "This move is learnt right after evolving." : l < 0 ? "This move can be recalled with a Memory Mushroom." : "This move is learnt by leveling up.");
      rows = x.levelMoves.map(m => row(`${(m.level > 0 ? String(m.level) : "").padStart(3, "\u2007")} ${m.name}`, `${m.info}. ${how(m.level)}`));
    } else if (i === 3) {
      rows = x.eggMoves.map(m => row(m.name, m.info));
      empty = "No Egg Moves are available for this Pokémon.";
    } else if (i === 4) {
      rows = x.tmMoves.map(m => row(m.name, m.info));
      empty = "This Pokémon can’t learn any TM.";
    } else if (i === 5) {
      rows = x.biomes.map(b => row(b));
      empty = "This Pokémon is not found in the wild.";
    } else if (i === 6 || i === 7) {
      this.note = `${DEX_MENU[i][0]} are account data (not in the offline sim).`;
      renderUi();
      return;
    } else {
      if (x.prevolutions.length) {
        rows.push(row("Prevolutions:", "", false), ...x.prevolutions.map(e => row(e.name, e.description)));
      }
      if (x.evolutions.length) {
        rows.push(row("Evolutions:", "", false), ...x.evolutions.map(e => row(e.name, e.description)));
      }
      if (x.forms.length) {
        rows.push(row("Forms:", "", false), ...x.forms.map(f => row(f)));
      }
      empty = "This Pokémon has no evolutions or battle forms.";
    }
    if (!rows.length) {
      this.note = empty; // live: showText + error sound, the page stays open
      renderUi();
      return;
    }
    push(new DexListScreen(DEX_MENU[i][0], rows, this));
  }
  header() {
    const x = this.dex;
    if (!x) {
      return [this.err ? `Pokédex: ${this.err}` : "Loading…"];
    }
    return [
      `No. ${x.dexNo}  ${x.name}${x.formName && x.formName !== x.name ? ` (${x.formName})` : ""}`,
      `${x.types.join(" / ")}${x.category ? `   ${x.category}` : ""}`,
      `Height: ${x.height} m   Weight: ${x.weight} kg`,
      `Growth Rate: ${titleCase(String(x.growthRate))}`,
    ];
  }
  body() {
    const mx = 206;
    return (
      `<div class="overlay party"></div>` +
      win(8, 6, 192, this.items.length * 12 + 10) +
      this.header()
        .map((r, k) => `<div class="txt smalltxt" style="left:16px;top:${13 + k * 14}px">${esc(r)}</div>`)
        .join("") +
      win(mx, 6, 106, this.items.length * 12 + 10) + // live menu lineSpacing 12
      this.items.map((m, k) => `<div class="txt item" data-i="${k}" style="left:${mx + 18}px;top:${11 + k * 12}px">${esc(m.label)}</div>`).join("") +
      cursorAt(mx + 9, 12 + this.cursor * 12)
    );
  }
  render() {
    return this.body() + dexMsg(this.note ?? this.items[this.cursor]?.desc ?? "");
  }
}

/** Message box; long texts (ability descriptions) in the small font so they fit its two lines. */
const dexMsg = t => (t.length > 80 ? `<div class="msgbox"></div><div class="txt msgtext smalltxt" style="width:296px">${esc(t)}</div>` : msgBox(t));

/** A Pokédex page option list (live option select over the page): hovered row's info in the message box, X closes. */
class DexListScreen extends ListScreen {
  constructor(title, rows, page) {
    super({ actions: [] }, [], title, false);
    this.page = page;
    this.back = true;
    this.items = rows.map(r => ({ ...r, act: () => {} }));
    this.items.push({ label: "Cancel", info: "", act: () => pop() });
    this.noMsg = true;
  }
  render() {
    const it = this.items[this.cursor];
    return this.page.body() + super.render() + dexMsg(it?.info || this.title); // the list opens over the page, as live
  }
}

/**
 * Learning a 5th move, as LearnMovePhase asks it: "Should a move be forgotten and replaced with X?" Yes -> the summary's move
 * list with the new move as its fifth row (that row or Cancel = don't learn), No -> don't learn; then "Stop trying to teach X?"
 * Yes = give up, No = ask again.
 */
function learnMoveScreen(d) {
  const c = d.context || {};
  const moveName = c.move ?? "";
  if (d.sub === "stop_teaching") {
    return yesNo(null, T("battle:learnMoveStopTeaching", { moveName }), () => choose(findAction(d, "stop")), () => choose(findAction(d, "retry")));
  }
  const mon = partyOf(d)[c.slot];
  const keep = findAction(d, "keep");
  const row = m => ({
    label: m.name,
    suffix: () => ' <span class="smalltxt" style="position:static">' + (m.pp != null ? m.pp + "/" + m.ppMax : "") + "</span>",
    desc: [titleCase(typeName(m.type ?? "")), titleCase(CAT[m.category] ?? ""), T("fightUiHandler:power") + " " + (m.power > 0 ? m.power : "---"), T("fightUiHandler:accuracy") + " " + (m.accuracy > 0 ? m.accuracy : "---")].filter(Boolean).join("   "),
  });
  const moveList = () => {
    const items = [0, 1, 2, 3].flatMap(k => {
      const i = findAction(d, "forget:" + k);
      return i < 0 ? [] : [{ ...row(mon?.moves?.[k] ?? { name: d.actions[i].label.replace(/^Forget /, "") }), act: () => choose(i) }];
    });
    items.push({ ...row({ name: moveName, type: c.type, category: c.category, power: c.power, accuracy: c.accuracy }), color: "#f8b050", act: () => choose(keep) });
    return new OptionMenu(items, { text: T("battle:learnMoveForgetQuestion") });
  };
  return d.kind === "forget_move" || keep < 0 ? moveList() : yesNo(null, T("battle:learnMoveReplaceQuestion", { moveName }), () => push(moveList()), () => choose(keep));
}

/** Rename Pokémon (RenameFormUiHandler): Nickname input prefilled with the shown name, Rename / Cancel. */
class RenameScreen extends Screen {
  constructor(d) {
    super();
    this.d = d;
    this.value = d.context?.name ?? "";
    this.ok = findAction(d, a => a.id === "check_rename_ok" || a.id === "rename_ok");
    this.no = findAction(d, a => a.id === "check_rename_cancel" || a.id === "rename_cancel");
    this.items = [
      { label: "Rename", act: () => choose(this.ok, { text: this.value }) },
      { label: "Cancel", act: () => choose(this.no) },
    ];
    this.cols = 2;
    this.back = () => choose(this.no);
  }
  render() {
    const [x, y, w, h] = [80, 40, 160, 76];
    const btn = (k, bx) => `<div class="txt item" data-i="${k}" style="left:${bx}px;top:${y + 58}px">${this.items[k].label}</div>`;
    return (
      win(x, y, w, h) +
      `<div class="txt" style="left:${x + 10}px;top:${y + 8}px">Rename Pokémon</div>` +
      `<div class="txt smalltxt" style="left:${x + 10}px;top:${y + 26}px">Nickname</div>` +
      `<input id="rename-in" maxlength="20" value="${esc(this.value)}" style="position:absolute;left:${x + 52}px;top:${y + 22}px;width:${w - 62}px;height:12px;font:16px emerald,monospace;line-height:12px;padding:0 2px;border:1px solid #6b5a73;background:#f8f8f8;color:#404040">` +
      btn(0, x + 28) + btn(1, x + 98) +
      cursorAt((this.cursor ? x + 98 : x + 28) - 9, y + 59)
    );
  }
  afterRender() {
    const el = document.getElementById("rename-in");
    if (!el) {
      return;
    }
    el.oninput = () => (this.value = el.value);
    el.onkeydown = ev => {
      if (ev.key === "Enter") {
        ev.preventDefault();
        this.activate(0);
      } else if (ev.key === "Escape") {
        ev.preventDefault();
        this.back();
      } else if (ev.key === "ArrowDown" || ev.key === "Tab") {
        ev.preventDefault();
        el.blur();
      }
    };
    if (!this.focused) {
      this.focused = true;
      el.focus();
      el.select();
    }
  }
}
const TYPES = ["NORMAL", "FIGHTING", "FLYING", "POISON", "GROUND", "ROCK", "BUG", "GHOST", "STEEL", "FIRE", "WATER", "GRASS", "ELECTRIC", "PSYCHIC", "ICE", "DRAGON", "DARK", "FAIRY", "STELLAR"];
const typeName = t => (typeof t === "number" ? (TYPES[t] ?? "UNKNOWN") : String(t));

// ---- reward screen (live ModifierSelectUiHandler)

/**
 * Rows, bottom to top: 0 = Reroll / Manage Items / Check Team / Lock Rarities, 1 = the rewards, 2+ = the shop (two rows: 3 is
 * the first). Every reward and shop item is listed, usable or not. Cancel asks to skip the reward.
 */
class RewardScreen extends Screen {
  constructor(d) {
    super();
    this.d = d;
    const L = live();
    const icons = resp?.visual?.actionIcons ?? {};
    const card = a => ({ id: a.id, name: a.label.replace(/^Buy /, ""), desc: a.data?.desc ?? "", icon: icons[a.id], tier: a.data?.tier, cost: a.data?.cost, usable: true });
    const legal = pre => d.actions.filter(a => a.id.startsWith(pre)).map(card);
    const mk = c => ({ ...c, label: c.name, act: () => this.take(c) });
    const rewards = (L.rewards ?? legal("reward:")).map(mk);
    const shop = (L.shop ?? legal("shop:")).map(mk);
    const lim = L.shopRow ?? 7;
    const shopRows = shop.length ? [shop.slice(0, lim), shop.slice(lim)].filter(r => r.length) : [];
    const act = id => findAction(d, id);
    this.reroll = L.reroll?.cost ?? d.actions[act("reroll")]?.data?.cost ?? -1;
    this.manage = L.manage ?? act("transfer") >= 0;
    this.lock = L.lock ?? (act("lock_rarities") >= 0 ? !!d.context?.lockRarities : null);
    const button = (key, id, desc) => ({ label: T("modifierSelectUiHandler:" + key), desc: T("modifierSelectUiHandler:" + desc), button: true, act: () => choose(act(id)) });
    this.buttons = [button("reroll", "reroll", "rerollDesc"), button("manageItems", "transfer", "manageItemsDesc"), button("checkTeam", "check_team", "checkTeamDesc"), button("lockRarities", "lock_rarities", "lockRaritiesDesc")];
    // no rewards at all: a Continue button in their place
    this.cont = rewards.length ? null : { label: T("modifierSelectUiHandler:continueNextWaveButton"), desc: T("modifierSelectUiHandler:continueNextWaveDescription"), act: () => choose(act("skip")) };
    this.rows = [this.buttons, rewards, ...shopRows.slice().reverse()];
    this.shopRows = shopRows;
    this.items = [...this.buttons, ...rewards, ...(this.cont ? [this.cont] : []), ...shopRows.flat()];
    // the live handler stays open under the party screens, so its cursor survives a cancelled pick or a purchase
    const at = L.cursor;
    this.row = at && at.row >= 0 && at.row < this.rows.length ? at.row : 1;
    this.col = at && at.col >= 0 && (this.rows[this.row][at.col] || !at.col) ? at.col : 0;
    this.back = () => this.askSkip();
    this.sync();
  }
  sync() {
    this.cursor = this.items.indexOf(this.row === 1 && this.cont ? this.cont : this.rows[this.row][this.col]);
  }
  take(c) {
    if (c.cost != null && c.cost > (this.d.obs?.money ?? Infinity)) {
      return; // live: error sound, nothing opens
    }
    const i = findAction(this.d, c.id);
    if (i >= 0) {
      choose(i);
    } else {
      push(uselessItemScreen(this.d, c));
    }
  }
  askSkip() {
    push(yesNo(this, T("battle:skipItemQuestion"), () => choose(findAction(this.d, "skip")), () => pop()));
  }
  count(r) {
    return r === 0 ? 3 : this.rows[r].length;
  }
  setRow(r) {
    const last = this.row;
    if (r === last) {
      return;
    }
    let c = Math.round((this.col / Math.max(this.count(last) - 1, 1)) * (this.count(r) - 1));
    const locks = this.lock != null;
    if (r === 1 && this.cont) {
      c = 0;
    }
    if (r === 0) {
      c = this.cont ? 1 : c;
      c = c === 1 && !this.manage ? 2 : c;
      c = last > 1 && c === 0 && locks ? 3 : c;
    }
    if (r === this.rows.length - 1 && last === 0 && this.col === 3) {
      c = 0;
    }
    this.row = r;
    this.col = Math.max(0, c);
  }
  nav(dx, dy) {
    // ModifierSelectUiHandler.processInput
    const top = this.rows.length - 1;
    const locks = this.lock != null;
    if (dy < 0) {
      if (this.row === 0 && this.col === 3) {
        this.col = 0;
      } else {
        this.setRow(this.row < top ? this.row + 1 : 0);
      }
    } else if (dy > 0) {
      if (this.row) {
        this.setRow(this.row - 1);
      } else if (locks && this.col === 0) {
        this.col = 3;
      } else {
        this.setRow(top);
      }
    } else if (this.row === 0) {
      const c = this.col;
      this.col = dx < 0 ? (c === 0 ? 2 : c === 1 ? (locks ? 3 : 0) : c === 2 ? (this.manage ? 1 : 0) : 2) : c === 1 ? 2 : c === 2 ? 0 : this.manage ? 1 : 2;
    } else if (this.row === 1 && this.cont) {
      if (dx > 0) {
        this.setRow(0);
      }
    } else if (dx) {
      const n = this.rows[this.row].length;
      this.col = (this.col + dx + n) % n;
    }
    this.sync();
  }
  activate(i = this.cursor) {
    const it = this.items[i];
    if (!it) {
      return;
    }
    const r = it === this.cont ? 1 : this.rows.findIndex(x => x.includes(it));
    this.row = r;
    this.col = Math.max(0, this.rows[r].indexOf(it));
    this.cursor = i;
    it.act();
  }
  render() {
    const html = [`<div class="overlay" style="background:#0009"></div>`];
    const have = this.d.obs?.money ?? Infinity;
    const two = this.shopRows.length > 1;
    const cards = (row, y, shop) => {
      const slice = 320 / (row.length + 2);
      row.forEach((it, k) => {
        const i = this.items.indexOf(it);
        const sel = i === this.cursor;
        const size = shop ? 24 : 32;
        const x = Math.round(slice * (k + 1.5));
        const color = shop ? "#f8f8f8" : (TIER_COLORS[it.tier] ?? "#f8f8f8");
        html.push(`<div class="rcard item ${sel ? "sel" : ""}" data-i="${i}" style="left:${x - Math.floor(slice / 2)}px;top:${y}px;width:${Math.floor(slice)}px;height:${shop ? 28 : 44}px">
          ${it.icon ? `<img class="px" src="${A(`items/${it.icon}.png`)}" style="left:${Math.floor(slice / 2) - size / 2}px;top:${shop ? -6 : 0}px;width:${size}px;height:${size}px" onerror="this.remove()">` : ""}
          <div class="txt nm" style="top:${shop ? 14 : 32}px;color:${color}!important"><span style="position:static">${esc(it.label)}</span></div>
          ${shop && it.cost != null ? `<div class="txt nm" style="top:21px;color:${it.cost <= have ? "#e8e8a8" : "#f89890"}!important"><span style="position:static;color:inherit!important">${money(it.cost)}</span></div>` : ""}
        </div>`);
        if (sel) {
          html.push(cursorAt(x - size / 2 - 8, y + (shop ? 1 : 11)));
        }
      });
    };
    this.shopRows.forEach((r, k) => cards(r, 10 + k * 31, true));
    if (this.cont) {
      html.push(`<div class="txt item" data-i="${this.items.indexOf(this.cont)}" style="left:136px;top:84px">${esc(this.cont.label)}</div>` + (this.row === 1 ? cursorAt(126, 85) : ""));
    } else {
      cards(this.rows[1], two ? 70 : 58, false);
    }
    const b = this.buttons;
    const locks = this.lock != null;
    const btn = (k, side, x, y, extra = "", style = "") => {
      const w = textWidth(b[k].label);
      const left = side === "l" ? x : x - w;
      html.push(`<div class="txt item" data-i="${k}" style="left:${left}px;top:${y}px;${style}">${esc(b[k].label)}${extra}</div>`);
      if (this.row === 0 && this.col === k) {
        html.push(cursorAt(left - 8, y + 1));
      }
      return left;
    };
    const rc = this.reroll;
    btn(0, "l", 12, locks ? 106 : 118, rc >= 0 ? ` <span style="position:static;color:${rc <= have ? "#e8e8a8" : "#f89890"}!important">${money(rc)}</span>` : "", rc < 0 ? "opacity:.5" : "");
    if (locks) {
      btn(3, "l", 12, 118, "", this.lock ? "color:#40c8f8!important" : "");
    }
    const left = btn(2, "r", 312, 118);
    if (this.manage) {
      btn(1, "r", left - 18, 118);
    }
    const cur = this.items[this.cursor];
    const named = cur && !cur.button && cur !== this.cont;
    const cost = named && cur.cost != null ? `   <span style="position:static;color:${cur.cost <= have ? "#e8e8a8" : "#f89890"}!important">${money(cur.cost)}</span>` : "";
    html.push(`<div class="msgbox"></div>${named ? `<div class="txt" style="left:12px;top:138px;color:#f8d030!important">${esc(cur.label)}${cost}</div>` : ""}<div class="txt msgtext" style="width:296px;line-height:12px!important;top:${named ? 151 : 141}px">${esc(cur?.desc ?? "")}</div>`);
    if (this.d.obs) {
      html.push(`<div class="txt" style="right:4px;top:0;color:#e8e8a8!important">${money(this.d.obs.money)}</div>`);
    }
    return html.join("");
  }
}

// ---- end of run

class EndScreen extends Screen {
  constructor(end) {
    super();
    this.end = end;
    this.items = [{ label: "New run", act: () => openNew() }];
  }
  render() {
    const e = this.end;
    return `<div class="overlay center"><div class="title-box txt">
      <div class="big">${e.cause === "wipe" ? "Game Over" : esc(e.cause)}</div>
      <div>Reached wave ${e.wave} · cleared ${e.wavesCleared}</div>
      <div>${e.decisions} decisions</div>
      <div class="item" data-i="0">▶ New run ${inputMode === "pad" ? '<span class="pad a">A</span>' : "(Z)"}</div></div></div>`;
  }
}

// ------------------------------------------------------------------ decision -> screen

function rootScreen(d) {
  const all = d.actions.map((_, i) => i);
  switch (d.kind) {
    case "command":
      return new CommandScreen(d);
    case "target":
      return new TargetScreen(d);
    case "party":
      if (d.sub === "CHECK" && d.context?.stage) {
        return checkScreen(d);
      }
      if (d.context?.stage === "rename") {
        return new RenameScreen(d); // rename box over a battle switch / item-target / transfer / release screen
      }
      if ((d.sub === "DISCARD" || d.sub === "MODIFIER_TRANSFER") && d.context?.stage) {
        return manageScreen(d);
      }
      if (d.sub === "SPLICE") {
        if (d.context?.stage === "unsplice") {
          return partyConfirm(d, "unsplice_yes", "unsplice_no"); // back to the same splice screen and pick
        }
        return d.context?.stage ? spliceScreen(d) : new ListScreen(d, all, T("partyUiHandler:choosePokemon"));
      }
      return pickScreen(d);
    case "catch_full": {
      const open = findAction(d, "release_open");
      if (open < 0) {
        return new ListScreen(d, all, T("battle:partyFull", { pokemonName: d.context?.caught ?? "" }));
      }
      // live menu: Summary, Pokédex, Yes (pick one to release), No
      const mon = live().caught?.species != null ? live().caught : null;
      const info = mon ? [{ label: T("partyUiHandler:summary"), act: () => push(new SummaryScreen(mon)) }, { label: T("partyUiHandler:pokedex"), act: () => push(new DexScreen(mon)) }] : [];
      return new OptionMenu([...info, { label: T("menu:yes"), act: () => choose(open) }, { label: T("menu:no"), act: () => choose(findAction(d, "keep_party")) }], { text: T("battle:partyFull", { pokemonName: d.context?.caught ?? "" }) });
    }
    case "reward":
      return new RewardScreen(d);
    case "learn_move":
    case "forget_move":
      return learnMoveScreen(d);
    default:
      // option / confirm menus (switch prompt, biome choice, ...): Cancel takes the last entry (No) unless live blocks it
      return new OptionMenu(d.actions.map((a, i) => ({ label: a.label, act: () => choose(i) })), { text: d.prompt ?? titleCase(d.sub ?? d.kind), cancel: live().noCancel || d.kind === "biome" ? null : undefined });
  }
}

function showDecision() {
  clearTimeout(autoTimer);
  if (resp?.end) {
    screenStack = [new EndScreen(resp.end)];
    renderUi();
    status(`run over · ${esc(resp.end.cause)}`);
    return;
  }
  const d = resp?.decision;
  if (!d) {
    screenStack = [];
    renderUi();
    return;
  }
  if (chain.length) {
    // part of one press that the sim takes as several steps: send the next one instead of showing a screen
    setTimeout(() => nextInChain() || showDecision(), 0);
    return;
  }
  const group = partyGroup(d);
  if (group !== partyMem.group) {
    partyMem = { group, cursor: 0, last: 0, left: 0, right: 0 };
  }
  const root = rootScreen(d);
  root.fixCursor();
  screenStack = [root];
  decisionShownAt = performance.now();
  renderUi();
  status(`step ${d.step} · ${esc(d.kind)}${d.sub ? `/${esc(d.sub)}` : ""} · ${d.actions.length} legal${resp.simMs != null ? ` · sim ${resp.simMs} ms` : ""}`);
}

function renderUi() {
  const ui = $("#ui");
  if (msgActive) {
    sprites.forEach(s => s.el.classList.remove("target"));
    ui.innerHTML = `${msgBox(msgActive.text)}${opts.auto ? "" : '<div class="advance" style="left:auto"></div>'}`;
    return;
  }
  const s = topScreen();
  if (!s) {
    ui.innerHTML = resp?.decision ? "" : "";
    return;
  }
  if (!(s instanceof TargetScreen)) {
    sprites.forEach(x => x.el.classList.remove("target"));
  }
  ui.innerHTML = s.render();
  s.afterRender?.();
}

function openAllActions() {
  const d = resp?.decision;
  if (!d || msgActive) {
    return;
  }
  if (topScreen() instanceof ListScreen && topScreen().title === "All legal actions") {
    pop();
    return;
  }
  push(new ListScreen(d, d.actions.map((_, i) => i), "All legal actions", true, a => a.label));
}

// ------------------------------------------------------------------ input

// Shared by keyboard and gamepad: every gamepad button ends up in one of these, so both send the same steps.
function uiNav(dx, dy) {
  const s = topScreen();
  if (msgActive || !s || busy) {
    return;
  }
  s.nav(dx, dy);
  renderUi();
}
function uiConfirm() {
  if (msgActive) {
    nextMessage();
    return;
  }
  const s = topScreen();
  if (s && !busy) {
    s.activate();
  }
}
function uiCancel() {
  if (msgActive) {
    nextMessage();
    return;
  }
  const s = topScreen();
  if (!s || busy) {
    return;
  }
  if (typeof s.back === "function") {
    s.back();
  } else if (s.back) {
    pop();
  }
}
function uiMenu() {
  if (!msgActive) {
    openAllActions(); // Tab: list all legal actions
  }
}

document.addEventListener("keydown", ev => {
  if (document.querySelector("dialog[open]") || ev.ctrlKey || ev.metaKey || ev.altKey || ev.target instanceof HTMLInputElement || ev.target instanceof HTMLSelectElement) {
    return;
  }
  setInputMode("key");
  const k = ev.key;
  const lower = k.toLowerCase();
  if (lower === "a" && !ev.repeat) {
    setAuto(!opts.auto);
    return;
  }
  if (lower === "n" && (!resp?.decision || resp?.end)) {
    openNew();
    return;
  }
  if (lower === "r" && !ev.repeat) {
    openRuns();
    return;
  }
  if (msgActive) {
    if (["z", "x", "enter", " ", "escape", "backspace"].includes(lower)) {
      ev.preventDefault();
      uiConfirm();
    }
    return;
  }
  const s = topScreen();
  if (k === "Tab") {
    ev.preventDefault();
    uiMenu();
    return;
  }
  if (!s || busy) {
    if (lower === "n") {
      openNew();
    }
    return;
  }
  const map = { arrowleft: [-1, 0], arrowright: [1, 0], arrowup: [0, -1], arrowdown: [0, 1] };
  if (map[lower]) {
    ev.preventDefault();
    uiNav(...map[lower]);
  } else if (lower === "z" || lower === "enter" || lower === " ") {
    ev.preventDefault();
    uiConfirm();
  } else if (lower === "x" || lower === "escape" || lower === "backspace") {
    ev.preventDefault();
    uiCancel();
  } else if (/^[1-9]$/.test(k)) {
    s.pick(Number(k));
  }
});

// ------------------------------------------------------------------ gamepad (Gamepad API)
// Standard-mapping pads (Xbox / XInput, which Steam Link streams as, the Backbone, most others), laid out like
// live PokéRogue's default pad config (vendor/pokerogue/src/configs/inputs/pad-xbox360.ts):
//   D-pad / left stick  move the cursor            A (0)  confirm          B (1)  back / cancel
//   Start (9)           all legal actions (= Tab)  Select / Back (8)  auto text on / off (= keyboard A)
//   X, Y, LB, RB, LT, RT: live binds these to cycling (nature, Tera, form, shiny, gender, ability), which only
//   exists on starter select; the play UI has none of those, so they do nothing here.
// Every press calls the same uiNav / uiConfirm / uiCancel / uiMenu the keyboard uses, so the steps sent to the
// server (and the recording) are identical. UI only.

const PAD = { A: 0, B: 1, SELECT: 8, START: 9, UP: 12, DOWN: 13, LEFT: 14, RIGHT: 15 };
const PAD_DEADZONE = 0.5;
const PAD_REPEAT_DELAY = 350; // ms before a held direction starts repeating
const PAD_REPEAT_EVERY = 110; // ms between repeats
const padPrev = new Map(); // gamepad index -> Set of pressed button indices on the previous poll
let padDir = null; // direction key ("l" | "r" | "u" | "d") currently held
let padDirSince = 0;
let padDirLast = 0;
let padLoop = false;
let inputMode = "key"; // "key" or "pad": whichever was used last; decides the button hints

const padFieldBlocked = () =>
  !!document.querySelector("dialog[open]") || document.activeElement instanceof HTMLInputElement || document.activeElement instanceof HTMLSelectElement;

function setInputMode(mode) {
  if (mode === inputMode) {
    return;
  }
  inputMode = mode;
  document.body.classList.toggle("pad-mode", mode === "pad");
  updateFooterHints();
  if (topScreen() instanceof EndScreen) {
    renderUi();
  }
}

function updatePadIndicator() {
  const el = $("#padStatus");
  if (!el || !navigator.getGamepads) {
    return;
  }
  const list = [...navigator.getGamepads()].filter(Boolean);
  el.classList.toggle("hidden", !list.length);
  el.title = list.map(p => p.id).join("\n");
}

function updateFooterHints() {
  const f = $("footer");
  if (!f) {
    return;
  }
  const st = $("#status")?.outerHTML ?? '<span id="status"></span>';
  f.innerHTML =
    (inputMode === "pad"
      ? '<span><span class="pad dpad">✚</span> move</span><span><span class="pad a">A</span> confirm</span><span><span class="pad b">B</span> back</span>' +
        '<span><span class="pad start">Start</span> all legal actions</span><span><span class="pad sel">Select</span> auto text</span>'
      : "<span><kbd>←↑↓→</kbd> move</span><span><kbd>Z</kbd>/<kbd>Enter</kbd> confirm</span><span><kbd>X</kbd>/<kbd>Esc</kbd> back</span>" +
        "<span><kbd>1</kbd>–<kbd>9</kbd> pick</span><span><kbd>Tab</kbd> all legal actions</span>") + st;
  if (inputMode === "pad") {
    status($("#status")?.textContent ?? "");
  }
}

const padDown = (p, i) => !!p.buttons[i] && (p.buttons[i].pressed || p.buttons[i].value > 0.5);

function padDirection(p) {
  const ax = p.axes[0] ?? 0;
  const ay = p.axes[1] ?? 0;
  if (padDown(p, PAD.LEFT) || ax < -PAD_DEADZONE) {
    return [-1, 0, "l"];
  }
  if (padDown(p, PAD.RIGHT) || ax > PAD_DEADZONE) {
    return [1, 0, "r"];
  }
  if (padDown(p, PAD.UP) || ay < -PAD_DEADZONE) {
    return [0, -1, "u"];
  }
  if (padDown(p, PAD.DOWN) || ay > PAD_DEADZONE) {
    return [0, 1, "d"];
  }
  return null;
}

function padPoll(now) {
  const list = navigator.getGamepads ? navigator.getGamepads() : [];
  let dir = null;
  const seen = new Set();
  for (const p of list) {
    if (!p || !p.connected) {
      continue;
    }
    seen.add(p.index);
    const prev = padPrev.get(p.index) ?? new Set();
    const cur = new Set();
    for (let i = 0; i < p.buttons.length; i++) {
      if (padDown(p, i)) {
        cur.add(i);
      }
    }
    const pressedNow = [...cur].filter(i => !prev.has(i));
    const d = padDirection(p);
    if (d && !dir) {
      dir = d;
    }
    if (pressedNow.length || (d && padDir !== d[2])) {
      setInputMode("pad");
    }
    // a pad first seen while a button is held does not fire that button
    if (!padPrev.has(p.index)) {
      padPrev.set(p.index, cur);
      continue;
    }
    padPrev.set(p.index, cur);
    if (padFieldBlocked()) {
      continue;
    }
    for (const i of pressedNow) {
      if (i === PAD.A) {
        uiConfirm();
      } else if (i === PAD.B) {
        uiCancel();
      } else if (i === PAD.START) {
        uiMenu();
      } else if (i === PAD.SELECT) {
        setAuto(!opts.auto);
      }
    }
  }
  for (const k of [...padPrev.keys()]) {
    if (!seen.has(k)) {
      padPrev.delete(k);
    }
  }
  // held directions: move once, then auto-repeat after a delay
  if (!dir) {
    padDir = null;
  } else if (dir[2] !== padDir) {
    padDir = dir[2];
    padDirSince = now;
    padDirLast = now;
    if (!padFieldBlocked()) {
      uiNav(dir[0], dir[1]);
    }
  } else if (now - padDirSince >= PAD_REPEAT_DELAY && now - padDirLast >= PAD_REPEAT_EVERY) {
    padDirLast = now;
    if (!padFieldBlocked()) {
      uiNav(dir[0], dir[1]);
    }
  }
}

// setInterval, not requestAnimationFrame: polling keeps working when the window is in the background
// or streamed, where animation frames can be throttled or paused.
// test hook: lets automated checks (stubbed gamepads) poll once on demand
window.__padPollNow = t => padPoll(t ?? performance.now());
function padStartLoop() {
  if (!padLoop) {
    padLoop = true;
    setInterval(() => padPoll(performance.now()), 8);
  }
}

window.addEventListener("gamepadconnected", () => {
  updatePadIndicator();
  padStartLoop();
});
window.addEventListener("gamepaddisconnected", () => {
  updatePadIndicator();
});
// Pads connected before the page loaded only show up after a button press in some browsers; poll lightly.
if (navigator.getGamepads) {
  setInterval(() => {
    if ([...navigator.getGamepads()].some(Boolean)) {
      padStartLoop();
    }
    updatePadIndicator();
  }, 1000);
}

$("#screen").addEventListener("click", ev => {
  if (document.querySelector("dialog[open]")) {
    return;
  }
  if (msgActive) {
    nextMessage();
    return;
  }
  const el = ev.target.closest("[data-i]");
  const s = topScreen();
  if (el && s) {
    const i = Number(el.dataset.i);
    if (s instanceof RewardScreen) {
      const it = s.items[i];
      s.row = s.rows.findIndex(r => r.includes(it));
      s.col = s.rows[s.row].indexOf(it);
      s.sync();
      if (ev.detail === 1 && s.cursor !== i) {
        renderUi();
        return;
      }
    }
    s.activate(i);
  }
});
$("#screen").addEventListener("contextmenu", ev => {
  ev.preventDefault();
  const s = topScreen();
  if (s && !msgActive) {
    if (typeof s.back === "function") {
      s.back();
    } else if (s.back) {
      pop();
    }
  }
});

function setAuto(on) {
  opts.auto = on;
  localStorage.setItem("prl.auto", on ? "1" : "0");
  $("#optAuto").checked = on;
  if (on && msgActive) {
    autoTimer = setTimeout(nextMessage, opts.speed);
  }
  renderUi();
}
$("#optAuto").checked = opts.auto;
$("#optAuto").onchange = () => setAuto($("#optAuto").checked);
$("#optSpeed").value = String(opts.speed);
$("#optSpeed").onchange = () => {
  opts.speed = Number($("#optSpeed").value);
  localStorage.setItem("prl.speed", String(opts.speed));
};

// ------------------------------------------------------------------ scaling

function fit() {
  const stage = $("#stage");
  const k = Math.max(1, Math.min(stage.clientWidth / W, stage.clientHeight / H));
  $("#screen").style.transform = `translate(-50%, -50%) scale(${k})`;
}
window.addEventListener("resize", fit);

// ------------------------------------------------------------------ new run / runs / review dialogs

let starters = null;
let cap = 15;
let picked = [];

async function loadStarters() {
  if (!starters) {
    const out = await api("starters");
    starters = out.starters;
    cap = out.cap;
  }
}
async function openNew() {
  if (document.querySelector("dialog[open]")) {
    return;
  }
  await loadStarters();
  picked = [];
  $("#seed").value = "";
  $("#preview").textContent = "";
  renderPicked();
  $("#dlgNew").showModal();
  $("#seed").focus();
}
const teamMode = () => document.querySelector("input[name=teamMode]:checked").value;
function renderPicked() {
  const pts = picked.reduce((s, p) => s + p.cost, 0);
  $("#picked").innerHTML = picked.length ? picked.map((p, i) => `<span class="chip" data-i="${i}" title="remove">${esc(p.name)} (${p.cost}) ✕</span>`).join("") : `<span class="muted">Pick up to 6 starters</span>`;
  $("#points").textContent = `${pts}/${cap} pts`;
  $("#picked").querySelectorAll(".chip").forEach(c => {
    c.onclick = () => {
      picked.splice(Number(c.dataset.i), 1);
      renderPicked();
    };
  });
  const left = cap - pts;
  const q = $("#search").value.trim().toLowerCase();
  const list = (starters || []).filter(s => s.cost <= left && !picked.some(p => p.id === s.id) && (!q || s.name.toLowerCase().includes(q))).slice(0, 400);
  $("#starterList").innerHTML = picked.length >= 6 ? `<span class="muted">Party full</span>` : list.map(s => `<button type="button" data-id="${s.id}"><span>${esc(s.name)}</span><span class="muted">${s.cost}</span></button>`).join("");
  $("#starterList").querySelectorAll("button").forEach(b => {
    b.onclick = () => {
      const s = starters.find(x => x.id === Number(b.dataset.id));
      if (s && picked.length < 6) {
        picked.push(s);
        renderPicked();
      }
    };
  });
}
document.querySelectorAll("input[name=teamMode]").forEach(r => {
  r.onchange = () => {
    $("#randomBox").classList.toggle("hidden", teamMode() !== "random");
    $("#chooseBox").classList.toggle("hidden", teamMode() !== "choose");
  };
});
$("#search").oninput = renderPicked;
$("#btnPreview").onclick = async () => {
  const seed = $("#seed").value.trim();
  if (!seed) {
    $("#preview").textContent = "Enter a seed to preview its team (blank = random seed, team revealed on start).";
    return;
  }
  try {
    const out = await api("preview", { seed });
    $("#preview").textContent = `${out.team.names.map((n, i) => `${n} (${out.team.costs[i]})`).join(", ")} · ${out.team.points}/${out.team.cap} pts`;
  } catch (e) {
    $("#preview").textContent = e.message;
  }
};
$("#formNew").addEventListener("submit", async ev => {
  if (ev.submitter?.value !== "start") {
    return;
  }
  const args = { policy: "human", seed: $("#seed").value.trim() || undefined };
  if (teamMode() === "choose") {
    if (!picked.length) {
      ev.preventDefault();
      return;
    }
    args.team = picked.map(p => p.id);
  }
  resetView();
  status("booting run…");
  await send("reset", args);
});

function resetView() {
  shown = null;
  msgQueue = [];
  msgActive = null;
  pendingApply = null;
  screenStack = [];
  sprites.forEach(s => s.el.remove());
  sprites.clear();
  $("#infos").innerHTML = "";
}

async function openRuns() {
  if (document.querySelector("dialog[open]")) {
    return;
  }
  const out = await api("runs");
  $("#runList").innerHTML = out.runs.length
    ? `<table><tr><th>Started</th><th>Seed</th><th>Team</th><th>Wave</th><th>Decisions</th><th>Status</th><th></th></tr>${out.runs
        .map(
          r => `<tr><td>${esc(new Date(r.time).toLocaleString())}</td><td>${esc(r.seed)}</td><td>${esc(r.team.join(", "))}</td><td>${r.wave}</td><td>${r.decisions}</td>
        <td>${r.ended ? esc(r.ended) : r.active ? "playing" : r.sameGame === false ? `old game ${esc(String(r.gamePin ?? "?").slice(0, 7))}` : "paused"}</td>
        <td>${!r.ended && !r.active && r.sameGame !== false ? `<button data-resume="${esc(r.runId)}">Resume</button> ` : ""}<button data-review="${esc(r.runId)}">Review</button></td></tr>`,
        )
        .join("")}</table>`
    : `<p class="muted">No human runs yet.</p>`;
  $("#runList").querySelectorAll("[data-resume]").forEach(b => {
    b.onclick = async () => {
      $("#dlgRuns").close();
      resetView();
      status("replaying run to where it stopped…");
      const r = await send("resume", { runId: b.dataset.resume });
      if (r) {
        status(`resumed: replayed ${r.replayed} decisions in ${r.replayMs} ms`);
      }
    };
  });
  $("#runList").querySelectorAll("[data-review]").forEach(b => {
    b.onclick = () => review(b.dataset.review);
  });
  $("#dlgRuns").showModal();
}

async function review(runId) {
  const out = await api("review", { runId });
  $("#reviewTitle").textContent = `Review · ${runId}`;
  $("#reviewBody").innerHTML = `<table><tr><th>Step</th><th>Wave</th><th>Kind</th><th>Chosen</th><th>Options</th><th>Think</th></tr>${out.records
    .map(r => {
      if (r.t === "d") {
        return `<tr><td>${r.step}</td><td>${r.wave}</td><td>${esc(r.sub ? `${r.kind}/${r.sub}` : r.kind)}</td><td><b>${esc(r.label)}</b></td><td class="muted">${esc((r.options || []).join(" | "))}</td><td class="muted">${r.thinkMs != null ? `${(r.thinkMs / 1000).toFixed(1)}s` : ""}</td></tr>`;
      }
      if (r.t === "wave") {
        return `<tr><td></td><td colspan="5" class="muted">→ wave ${r.wave} (party HP ${Math.round((r.partyHpFrac ?? 0) * 100)}%, ${r.alive} alive)</td></tr>`;
      }
      if (r.t === "end" || r.t === "resume" || r.t === "rej") {
        return `<tr><td></td><td colspan="5" class="muted">${esc(r.t)} ${esc(r.cause ?? r.action ?? r.session ?? "")}</td></tr>`;
      }
      return "";
    })
    .join("")}</table>`;
  $("#dlgReview").showModal();
}

$("#btnNew").onclick = openNew;
$("#btnRuns").onclick = openRuns;
$("#btnRunsClose").onclick = () => $("#dlgRuns").close();
$("#btnReviewClose").onclick = () => $("#dlgReview").close();

// ------------------------------------------------------------------ boot

(async () => {
  fit();
  await Promise.all(["types", "statuses", "categories"].map(n => cssAtlas(n).catch(() => null)));
  try {
    const out = await api("state");
    if (out.decision || out.end) {
      receive({ ...out, messages: [] });
    }
  } catch {
    /* server not up */
  }
})();
