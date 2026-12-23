// Drives the play UI in a headless browser, once with the keyboard and once with a stubbed controller, through the screens that
// have to work like the live game: switch prompt, reward cancel, shop, skip question, Check Team, Manage Items, fight menu,
// target pick, learn-move prompt. Needs a running server; every run is unlogged (runs/human is never touched).
//   node scripts/ui-live-check.mjs --url http://127.0.0.1:18765/ --out runs/ui-live [--port 9351] [--only key|pad]
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";

const { values: v } = parseArgs({ options: { url: { type: "string", default: "http://127.0.0.1:18765/" }, out: { type: "string", default: "runs/ui-live" }, port: { type: "string", default: "9351" }, only: { type: "string" }, monkey: { type: "string" }, from: { type: "string", default: "0" } } });
if (v.port === "9222") {
  throw new Error("port 9222 is reserved");
}
fs.mkdirSync(v.out, { recursive: true });
const exe = ["C:/Program Files/Google/Chrome/Application/chrome.exe", "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe", "C:/Program Files/Microsoft/Edge/Application/msedge.exe", "/usr/bin/google-chrome", "/usr/bin/chromium"].find(f => fs.existsSync(f));
const profile = fs.mkdtempSync(path.join(os.tmpdir(), "ui-live-"));
const proc = spawn(exe, ["--headless=new", "--disable-gpu", "--no-sandbox", "--no-first-run", "--no-default-browser-check", "--remote-debugging-port=" + v.port, "--user-data-dir=" + profile, "--window-size=1280,860", "about:blank"], { stdio: "ignore" });
const sleep = ms => new Promise(r => setTimeout(r, ms));
let ws;
let seq = 0;
const waits = new Map();
const cdp = (method, params = {}) => new Promise((res, rej) => { const i = ++seq; waits.set(i, { res, rej }); ws.send(JSON.stringify({ id: i, method, params })); });
const ev = async expression => {
  const r = await cdp("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true });
  if (r.exceptionDetails) {
    throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text);
  }
  return r.result.value;
};
const api = async (cmd, a = {}) => {
  const r = await (await fetch(v.url + "api", { method: "POST", body: JSON.stringify({ cmd, ...a }) })).json();
  if (!r.ok) {
    throw new Error(cmd + ": " + r.error);
  }
  return r;
};

const STUB = "(() => { const P = window.__pad = { on: false, b: new Array(17).fill(0) };" +
  "navigator.getGamepads = () => P.on ? [{ id: 'Xbox 360 Controller (XInput STANDARD GAMEPAD)', index: 0, connected: true, mapping: 'standard', timestamp: performance.now(), axes: [0,0,0,0], buttons: P.b.map(x => ({ pressed: x > .5, touched: x > 0, value: x })) }] : [null];" +
  "window.__errs = []; window.addEventListener('error', e => window.__errs.push(String(e.message))); window.__steps = []; const of = window.fetch; window.fetch = async (u, o) => { try { const b = JSON.parse(o?.body ?? '{}'); if (b.cmd === 'step') window.__steps.push(b.expect); } catch {} return of(u, o); }; })();";
const KEY = { up: ["ArrowUp", 38], down: ["ArrowDown", 40], left: ["ArrowLeft", 37], right: ["ArrowRight", 39], a: ["z", 90], b: ["Escape", 27] };
const BTN = { up: 12, down: 13, left: 14, right: 15, a: 0, b: 1 };
let device = "key";
const settled = () => ev("new Promise(async r => { for (let i = 0; i < 400; i++) { if (!busy && !chain.length && (screenStack.length || msgActive || !resp?.decision)) return r(1); await new Promise(x => setTimeout(x, 25)); } r(0); })");
async function press(...keys) {
  for (const k of keys) {
    if (device === "key") {
      const [key, code] = KEY[k];
      await cdp("Input.dispatchKeyEvent", { type: "rawKeyDown", key, windowsVirtualKeyCode: code });
      await cdp("Input.dispatchKeyEvent", { type: "keyUp", key, windowsVirtualKeyCode: code });
    } else {
      await ev("window.__pad.b[" + BTN[k] + "] = 1; window.__padPollNow()");
      await sleep(20);
      await ev("window.__pad.b[" + BTN[k] + "] = 0; window.__padPollNow()");
    }
    await sleep(40);
    await settled();
  }
}
/** What is on screen: decision, top screen, cursor, entries, message text, steps sent since the last call. */
const look = async () =>
  JSON.parse(
    await ev("(() => { const s = topScreen(); const lab = i => i && (typeof i.label === 'function' ? i.label() : i.label) + (i.suffix ? i.suffix().replace(/<[^>]*>/g, '') : ''); const d = resp?.decision; const o = { kind: d?.kind, sub: d?.sub, stage: d?.context?.stage, wave: d?.wave, money: d?.obs?.money, items: JSON.stringify(d?.obs?.party?.map(p => [p.name, p.hp, p.items])), top: s?.constructor?.name, cur: s?.cursor, at: lab(s?.items?.[s?.cursor]), entries: s ? Array.from(s.items ?? [], lab) : [], row: s?.row, col: s?.col, msg: msgActive?.text ?? null, text: Array.from(document.querySelectorAll('#ui .ptext, #ui .msgtext')).at(-1)?.innerText ?? '', all: document.querySelector('#ui').innerText, steps: window.__steps.splice(0), errs: window.__errs.splice(0) }; return JSON.stringify(o); })()"),
  );
const clearMsgs = async () => {
  for (let i = 0; i < 80 && (await ev("!!msgActive")); i++) {
    await press("a");
  }
};
const shot = async name => {
  await sleep(350);
  const { data } = await cdp("Page.captureScreenshot", { format: "png" });
  fs.writeFileSync(path.join(v.out, device + "-" + name + ".png"), Buffer.from(data, "base64"));
};
async function open() {
  await cdp("Page.navigate", { url: v.url });
  for (let i = 0; i < 100; i++) {
    await sleep(60);
    if (await ev("typeof topScreen === 'function' && !!topScreen()").catch(() => false)) {
      break;
    }
  }
  if (device === "pad") {
    await ev("window.__pad.on = true; window.dispatchEvent(new Event('gamepadconnected')); window.__padPollNow()");
  }
  await look();
}
let bad = 0;
const ok = (c, what, extra = "") => {
  bad += c ? 0 : 1;
  console.log((c ? "ok   " : "BAD  ") + device + "  " + what + (c ? "" : "  " + JSON.stringify(extra).slice(0, 500)));
};
const reset = (seed, more = {}) => api("reset", { seed, policy: "check", log: false, visual: true, style: "switch", ...more });
/** Step a run by API until pred(decision): fight with the first move, first legal reward or skip, first entry elsewhere. */
async function until(r, pred, max = 500) {
  for (let n = 0; n < max && r.decision; n++) {
    const d = r.decision;
    if (pred(d, r)) {
      return r;
    }
    const f = p => d.actions.findIndex(a => a.id.startsWith(p));
    const i = d.kind === "command" ? Math.max(0, f("move:")) : d.kind === "reward" ? f("skip") : d.kind === "option" ? d.actions.length - 1 : d.kind === "learn_move" ? 0 : 0;
    r = await api("step", { index: i });
  }
  return null;
}
async function find(seeds, pred, more) {
  for (const s of seeds) {
    const r = await until(await reset(s, more), pred);
    if (r) {
      return r;
    }
  }
  throw new Error("no such decision found");
}
const seeds = Array.from({ length: 14 }, (_, i) => "ui" + i);

async function run() {
  let s;
  // ---- switch prompt
  await find(seeds, d => d.kind === "option" && d.sub === "CheckSwitchPhase");
  await open();
  s = await look();
  ok(s.entries.join() === "Yes,No" && s.at === "Yes" && /^Will you switch/.test(s.text), "switch prompt: Yes / No, cursor on Yes, live question", s);
  await shot("01-switch-prompt");
  await press("down", "down", "up");
  s = await look();
  ok(s.at === "No", "switch prompt: Up / Down wrap", s);
  await press("down");
  await press("b");
  s = await look();
  ok(s.steps.join() === "opt:1" && s.sub !== "POST_BATTLE_SWITCH", "switch prompt: Cancel answers No", s);
  await find(seeds, d => d.kind === "option" && d.sub === "CheckSwitchPhase");
  await open();
  await press("a");
  await clearMsgs();
  s = await look();
  ok(s.top === "PartyScreen" && s.steps[0] === "opt:0", "switch prompt: Yes opens the party screen", s);
  await press("a");
  s = await look();
  ok(s.entries.slice(0, 2).join() === "Summary,Pokédex" && s.entries.at(-1) === "Cancel", "active mon's menu: no Send Out", s);
  await press("b", "down", "a");
  s = await look();
  ok(s.entries.slice(0, 3).join() === "Send Out,Summary,Pokédex" && s.text === "Do what with this Pokémon?", "bench mon's menu: Send Out first", s);
  await shot("02-switch-party-menu");
  await press("b", "b");
  await clearMsgs();
  s = await look();
  ok(s.steps.join() === "cancel" && s.sub !== "POST_BATTLE_SWITCH", "party screen: Cancel keeps the current mon", s);

  // ---- rewards
  const target = c => c.option && c.usable;
  await find(seeds, (d, r) => d.kind === "reward" && r.visual.live.rewards.some(target) && r.visual.live.shop.length > 0 && r.visual.live.rewards.length === 3);
  await open();
  s = await look();
  ok(s.top === "RewardScreen" && s.row === 1 && s.col === 0 && !/Skip/.test(s.all), "reward screen: cursor on the first reward, no Skip button", s);
  await shot("03-reward");
  const before = s;
  const cards = await ev("live().rewards.map(c => c.usable && !!c.option)");
  for (let k = 0; k < cards.length; k++) {
    if (!cards[k]) {
      await press("right");
      continue;
    }
    await press("a");
    s = await look();
    ok(s.top === "PartyScreen" && s.steps[0] === "reward:" + k, "reward " + k + ": opens the party screen", s);
    await press("a");
    s = await look();
    ok(/^(Apply|Teach)$/.test(s.entries[0]) || s.text === "Select a move.", "reward " + k + ": live option menu", s);
    await shot("04-reward-target-" + k);
    await press("b", "b");
    s = await look();
    ok(s.kind === "reward" && s.steps.join() === "cancel" && s.items === before.items && s.money === before.money && s.row === 1 && s.col === k, "reward " + k + ": Cancel returns to the rewards, nothing used, cursor kept", s);
    await press("right");
  }
  s = await look();
  ok(s.row === 1 && s.col === 0, "rewards: Right wraps", s);
  await press("up");
  s = await look();
  ok(s.row === 2 && s.entries.includes("Potion"), "Up goes to the shop", s);
  await shot("05-shop");
  const poor = await ev("(() => { const s = topScreen(); const k = s.rows[2].findIndex(c => c.cost > s.d.obs.money); return k; })()");
  if (poor >= 0) {
    for (let k = 0; k < poor; k++) {
      await press("right");
    }
    await press("a");
    s = await look();
    ok(s.top === "RewardScreen" && !s.steps.length, "shop: an item you cannot afford is listed and refused", s);
    for (let k = 0; k < poor; k++) {
      await press("left");
    }
  }
  await press("a");
  s = await look();
  ok(s.top === "PartyScreen", "shop: Potion opens the party screen even when nobody needs it", s);
  await press("right", "a", "a");
  s = await look();
  ok(s.top === "NoteScreen" && s.text === "It won’t have any effect." && s.items === before.items, "shop: using it on a healthy mon is refused with the live text", s);
  await shot("06-shop-target");
  await press("a", "b");
  s = await look();
  ok(s.top === "RewardScreen" && s.money === before.money && s.row === 2, "shop: Cancel returns, nothing bought", s);
  await press("down", "down");
  s = await look();
  ok(s.row === 0 && s.at === "Reroll", "Down twice: Reroll", s);
  await press("left");
  s = await look();
  ok(s.at === "Check Team" && s.text === "Check your team or use a form changing item.", "Left from Reroll: Check Team with the live text", s);
  await press("b");
  s = await look();
  ok(s.entries.join() === "Yes,No" && s.text === "Are you sure you want to skip taking an item?", "Cancel asks to skip", s);
  await shot("07-skip-question");
  await press("b");
  s = await look();
  ok(s.top === "RewardScreen" && !s.steps.length && s.at === "Check Team", "skip question: Cancel answers No", s);

  // ---- Check Team
  await press("a");
  s = await look();
  ok(s.sub === "CHECK" && s.top === "PartyScreen" && s.text === "Choose a Pokémon.", "Check Team opens", s);
  await shot("08-check-team");
  await press("a");
  s = await look();
  ok(s.entries.slice(0, 4).join() === "Summary,Swap,Pokédex,Rename" && s.entries.includes("Release") && s.entries.at(-1) === "Cancel", "Check Team menu in live order", s);
  await shot("09-check-team-menu");
  await press("a");
  s = await look();
  ok(s.top === "SummaryScreen", "Summary opens", s);
  await press("right", "right", "right", "down", "b");
  const rel = (await look()).entries.indexOf("Release");
  await press(...Array(rel).fill("down"), "a");
  s = await look();
  ok(s.text === "You can’t release a Pokémon that’s in battle!", "Release on the active mon: live refusal", s);
  await press("a");
  await press("down", "a", "down", "a");
  s = await look();
  ok(s.stage === "swap" && s.top === "PartyScreen", "Swap: pick the partner", s);
  await shot("10-check-team-swap");
  await press("b");
  s = await look();
  ok(s.stage === "mon" && s.steps.slice(-2).join() === "back,back" && s.top === "PartyScreen", "Swap: Cancel drops it", s);
  await press("a", "down", "a", "down", "a");
  s = await look();
  ok(s.steps.some(x => /^check_swap:/.test(x)) && s.stage === "mon" && s.cur === 2, "Swap done, cursor on the partner", s);
  await press("a");
  await press(...Array((await look()).entries.indexOf("Release")).fill("down"), "a");
  s = await look();
  ok(/^Do you really want to release/.test(s.text) && s.entries.join() === "Yes,No", "Release asks", s);
  await press("b");
  s = await look();
  ok(s.steps.at(-1) === "check_release_no" && s.stage === "mon", "Release: Cancel answers No", s);
  await press("b");
  s = await look();
  ok(s.kind === "reward" && s.steps.join() === "cancel" && s.at === "Check Team", "Check Team: Cancel returns to the rewards", s);
  await press("right", "right");

  // ---- Manage Items
  await until(await reset("mi1"), d => d.kind === "reward");
  await api("debug_give", { items: [{ name: "LEFTOVERS", slot: 0, count: 3 }, { name: "SHELL_BELL", slot: 0 }, { name: "LEFTOVERS", slot: 2, count: 4 }] });
  await open();
  await press("down", "left", "left");
  s = await look();
  ok(s.at === "Manage Items" && s.text === "Manage Pokémon held items (Transfer/Discard).", "Manage Items button and text", s);
  await shot("11-buttons");
  await press("a");
  s = await look();
  ok(s.text === "Choose a Pokémon. (Transfer)" && s.entries[7] === "Transfer" && s.entries[6] === "Cancel", "Manage Items: Transfer mode, button shows the current mode", s);
  await press("a");
  s = await look();
  ok(s.entries.join() === "Leftovers (3),Shell Bell,All (2),Cancel" && /change the quantity/.test(s.text), "item menu: quantities, All, Cancel", s);
  await press("right");
  s = await look();
  ok(s.at === "Leftovers (1)", "Right wraps the quantity to 1", s);
  await press("right", "down", "up");
  s = await look();
  ok(s.at === "Leftovers (3)", "moving on resets it", s);
  await press("left");
  await shot("12-item-menu");
  await press("a");
  s = await look();
  ok(s.stage === "to" && s.steps.join() === "xfer_from:0,xfer_item:0,xfer_qty:2", "picking sends item and quantity together", s);
  await press("b");
  s = await look();
  ok(s.stage === "from" && s.steps.join() === "back", "target pick: Cancel drops the item", s);
  await press("a", "a", "right");
  await shot("13-transfer-target");
  await press("a");
  s = await look();
  ok(s.entries.slice(0, 3).join() === "Transfer,Summary,Pokédex", "target menu", s);
  await press("a");
  s = await look();
  const it = JSON.parse(s.items);
  ok(s.stage === "from" && it[1][2].some(x => x.name === "Leftovers" && x.count === 3), "transfer done", s);
  await press("left", "down");
  s = await look();
  ok(s.cur === 7 && s.text === "Change item management mode.", "Down from the active mon: the mode button", s);
  await press("a");
  s = await look();
  ok(s.sub === "DISCARD" && s.entries[7] === "Discard", "mode button switches to Discard", s);
  await shot("14-discard");
  await press("up", "a", "a");
  s = await look();
  ok(s.text === "Are you sure you want to discard these items?" && !s.steps.some(x => x.startsWith("discard_")), "discard asks first", s);
  await press("b");
  s = await look();
  ok(s.stage === "from" && !s.steps.length && JSON.parse(s.items)[0][2].some(x => x.name === "Shell Bell"), "discard: Cancel answers No", s);
  await press("a", "a", "a");
  s = await look();
  ok(s.steps.join() === "discard_from:0,discard_item:0,discard_yes" && !JSON.parse(s.items)[0][2].some(x => x.name === "Shell Bell"), "discard: Yes throws it away", s);
  await press("b");
  s = await look();
  ok(s.kind === "reward", "Manage Items: Cancel returns to the rewards", s);
  await press("b", "a");
  s = await look();
  ok(s.steps.join() === "skip", "skip question: Yes skips", s);

  // ---- fight menu, ball, Pokémon
  await reset("fm1", { style: "set" });
  await open();
  await clearMsgs();
  s = await look();
  ok(s.top === "CommandScreen" && s.at === "Fight" && /^What will/.test(s.text), "command menu", s);
  await press("b");
  ok((await look()).top === "CommandScreen", "first mon's command menu: Cancel does nothing");
  await press("a", "b", "right", "a");
  s = await look();
  ok(s.entries.length === 6 && s.entries[1] === "Great Ball" && s.entries[5] === "Cancel", "ball menu: all five balls and Cancel", s);
  await shot("15-ball");
  await press("b", "left", "down", "a");
  s = await look();
  ok(s.top === "PartyScreen", "Pokémon opens the party", s);
  await press("up", "a");
  s = await look();
  ok(s.top === "CommandScreen", "its Cancel button closes it", s);

  // ---- double battle: target pick and the second mon
  await find(seeds, d => d.kind === "target" && d.actions.filter(a => a.id.startsWith("target:")).length > 1);
  await open();
  s = await look();
  await shot("16-target");
  ok(s.top === "TargetScreen", "target pick", s);
  await press("b");
  s = await look();
  ok(s.kind === "command" && s.steps.join() === "cancel", "target pick: Cancel reopens the command menu", s);
  const two = await find(seeds, d => d.kind === "command" && d.context.fieldIndex === 1);
  void two;
  await open();
  await shot("17-double-second");
  await press("b");
  s = await look();
  ok(s.kind === "command" && s.steps.join() === "back", "second mon: Cancel goes back to the first", s);
  await press("down", "a");
  await shot("18-double-party");
  await press("b");

  // ---- learn a move
  await find(seeds, d => d.kind === "learn_move" && !d.sub);
  await open();
  s = await look();
  ok(/^Should a move be forgotten and/.test(s.text) && s.entries.join() === "Yes,No", "learn move: live question", s);
  await press("a");
  s = await look();
  ok(s.entries.length === 5 && s.text === "Which move should be forgotten?", "learn move: four moves and the new one", s);
  await shot("19-learn-move");
  await press("b");
  s = await look();
  ok(s.steps.join() === "keep" && /^Stop trying to teach/.test(s.text), "learn move: Cancel asks to stop", s);
  await press("b");
  await clearMsgs(); // live tells you again that it knows four moves
  s = await look();
  ok(s.steps.join() === "retry" && /^Should a move/.test(s.text), "stop question: Cancel answers No", s);
  s = await look();
  ok(!s.errs.length, "no script errors", s.errs);
}

/**
 * Random presses (confirm, cancel, directions) over many runs, by UI only: nothing may throw, every screen must still react and
 * every decision must be answerable. Prints how often each decision kind and screen came up.
 */
async function monkey(n) {
  const seen = {};
  const KEYS = ["z", "z", "z", "Escape", "ArrowUp", "ArrowDown", "ArrowDown", "ArrowLeft", "ArrowRight"];
  for (let k = Number(v.from); k < n; k++) {
    await reset("mk" + k, { style: k % 3 ? "set" : "switch" });
    if (k % 2) {
      await api("debug_give", { items: [{ name: "LEFTOVERS", slot: 0, count: 3 }, { name: "SHELL_BELL", slot: 1 }, { name: "BATON", slot: 2 }, { name: "FORM_CHANGE_ITEM", slot: 0, type: "SABLENITE" }, ] });
      if (k % 4 === 1) {
        await api("debug_give", { items: [{ name: "FUSE", slot: 0, into: 3 }] }).catch(() => {}); // not every pair can fuse
      }
    }
    await open();
    const out = JSON.parse(
      await ev(
        "new Promise(async done => { let x = " + (k * 7919 + 13) + "; const rnd = m => (x = (x * 1103515245 + 12345) & 0x7fffffff, (x >> 8) % m); const K = " + JSON.stringify(KEYS) + "; const seen = {}; let since = 0, last = '', stuck = null, dead = 0;" +
          "for (let i = 0; i < 4000 && resp?.decision; i++) {" +
          " for (let w = 0; w < 400 && (busy || chain.length || (!screenStack.length && !msgActive)); w++) await new Promise(r => setTimeout(r, 5));" +
          " const d = resp.decision; if (!d) break; const top = topScreen(); const nm = d.kind + '/' + (d.sub ?? '') + '/' + (d.context?.stage ?? '') + ' ' + (msgActive ? 'message' : top?.constructor.name); seen[nm] = (seen[nm] ?? 0) + 1;" +
          " const sig = d.step + '|' + window.__steps.length; since = sig === last ? since + 1 : 0; last = sig; if (since > 2000) { stuck = nm + ' :: ' + document.querySelector('#ui').innerText.slice(0, 300) + ' :: ' + d.actions.map(a => a.id).slice(0, 8); break; }" +
          " const key = K[rnd(K.length)]; (document.activeElement?.tagName === 'INPUT' ? document.activeElement : document).dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true })); document.dispatchEvent(new KeyboardEvent('keyup', { key, bubbles: true }));" +
          " if (/undefined|NaN|\\[object|[a-z]+:[a-zA-Z]+\\.|\\{\\{/.test(document.querySelector('#ui').innerText)) { stuck = 'bad text ' + nm + ' :: ' + document.querySelector('#ui').innerText.slice(0, 400); break; }" +
          " await new Promise(r => setTimeout(r, 0)); }" +
          "done(JSON.stringify({ seen, stuck, errs: window.__errs.splice(0), wave: resp?.decision?.wave, steps: window.__steps.length })); })",
      ),
    );
    for (const [a, b] of Object.entries(out.seen)) {
      seen[a] = (seen[a] ?? 0) + b;
    }
    ok(!out.stuck && !out.errs.length, "run mk" + k + ": " + out.steps + " steps by keys, wave " + out.wave, [out.stuck, out.errs]);
  }
  console.log(JSON.stringify(seen, null, 1));
}

for (let i = 0; i < 60; i++) {
  await sleep(200);
  const list = await fetch("http://127.0.0.1:" + v.port + "/json").then(r => r.json()).catch(() => null);
  const page = list?.find(t => t.type === "page");
  if (page) {
    ws = new WebSocket(page.webSocketDebuggerUrl);
    await new Promise(r => (ws.onopen = r));
    break;
  }
}
ws.onmessage = m => {
  const r = JSON.parse(m.data);
  const w = waits.get(r.id);
  if (w) {
    waits.delete(r.id);
    r.error ? w.rej(new Error(r.error.message)) : w.res(r.result);
  }
};
await cdp("Page.enable");
await cdp("Page.addScriptToEvaluateOnNewDocument", { source: STUB });
try {
  for (device of v.monkey ? [] : v.only ? [v.only] : ["key", "pad"]) {
    await run();
  }
  if (v.monkey) {
    await monkey(Number(v.monkey));
  }
} catch (e) {
  bad++;
  console.log("BAD  " + device + "  " + e.stack);
  await shot("error").catch(() => {});
}
console.log(bad ? "FAIL " + bad : "PASS");
ws.close();
proc.kill();
await sleep(500);
fs.rmSync(profile, { recursive: true, force: true, maxRetries: 5 });
process.exit(bad ? 1 : 0);
