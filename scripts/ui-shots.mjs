/**
 * Screenshots of the play UI with a throwaway headless Edge/Chrome (own temp profile, own debug port),
 * driving it with keystrokes like a player would. Needs a running server (`npm run play`).
 *   node scripts/ui-shots.mjs [--url http://127.0.0.1:8765/] [--out runs/ui-shots] [--port 9339] [--seed 2024]
 * Sections 1-8 (pass 1-4 screens) reset with style "set" so their shots stay as before; section 9 uses the live default (switch).
 * Sections 1-9 use the pass-5 feature list (P5_FEATURES), section 10 (pass 6) the pass-6 list (P6_FEATURES);
 * section 11 (pass 7) the pass-7 list (P7_FEATURES); sections 12 (pass 8) and 13 (pass 9, Pokédex page) use every feature.
 * Drives the API to set up states (reset, steps), reloads the page, and presses keys for menus.
 * Leaves no browser running and deletes its temp profile.
 */
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const { values: v } = parseArgs({
  options: {
    url: { type: "string", default: "http://127.0.0.1:8765/" },
    out: { type: "string", default: "runs/ui-shots" },
    port: { type: "string", default: "9339" },
    seed: { type: "string", default: "2024" },
    browser: { type: "string" },
  },
});
if (v.port === "9222") {
  throw new Error("port 9222 is reserved; pick another");
}
const out = path.resolve(root, v.out);
fs.mkdirSync(out, { recursive: true });
const browsers = [v.browser, "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe", "C:/Program Files/Microsoft/Edge/Application/msedge.exe", "/usr/bin/chromium", "/usr/bin/google-chrome"].filter(Boolean);
const exe = browsers.find(b => fs.existsSync(b));
if (!exe) {
  throw new Error("no headless browser found");
}
const profile = path.join(out, `.profile-${process.pid}`);
const proc = spawn(exe, ["--headless=new", "--disable-gpu", "--no-first-run", "--no-default-browser-check", `--remote-debugging-port=${v.port}`, `--user-data-dir=${profile}`, "--window-size=1600,1000", "about:blank"], { stdio: "ignore" });

const api = async (cmd, a = {}) => {
  const r = await (await fetch(`${v.url}api`, { method: "POST", body: JSON.stringify({ cmd, ...a }) })).json();
  if (!r.ok) {
    throw new Error(`${cmd}: ${r.error}`);
  }
  return r;
};
const sleep = ms => new Promise(r => setTimeout(r, ms));

let ws;
let id = 0;
const pending = new Map();
const cdp = (method, params = {}) =>
  new Promise((resolve, reject) => {
    const i = ++id;
    pending.set(i, { resolve, reject });
    ws.send(JSON.stringify({ id: i, method, params }));
  });

try {
  let targets;
  for (let k = 0; k < 50; k++) {
    try {
      targets = await (await fetch(`http://127.0.0.1:${v.port}/json/list`)).json();
      if (targets.some(t => t.type === "page")) {
        break;
      }
    } catch {
      /* not up yet */
    }
    await sleep(200);
  }
  const page = targets.find(t => t.type === "page");
  ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise(r => ws.addEventListener("open", r));
  ws.addEventListener("message", ev => {
    const m = JSON.parse(ev.data);
    if (m.method === "Runtime.exceptionThrown") {
      console.log("[page error]", m.params.exceptionDetails?.exception?.description ?? m.params.exceptionDetails?.text);
    } else if (m.method === "Runtime.consoleAPICalled" && ["error", "warning"].includes(m.params.type)) {
      console.log(`[page ${m.params.type}]`, m.params.args.map(a => a.value ?? a.description).join(" "));
    }
    if (m.id && pending.has(m.id)) {
      const p = pending.get(m.id);
      pending.delete(m.id);
      m.error ? p.reject(new Error(m.error.message)) : p.resolve(m.result);
    }
  });
  await cdp("Page.enable");
  await cdp("Runtime.enable");
  await cdp("Emulation.setDeviceMetricsOverride", { width: 1600, height: 1000, deviceScaleFactor: 1, mobile: false });
  const load = async () => {
    await cdp("Page.navigate", { url: v.url });
    await sleep(2500);
  };
  const shot = async name => {
    const { data } = await cdp("Page.captureScreenshot", { format: "png" });
    const file = path.join(out, `${name}.png`);
    fs.writeFileSync(file, Buffer.from(data, "base64"));
    console.log(file);
  };
  const KEYS = { ArrowRight: 39, ArrowLeft: 37, ArrowUp: 38, ArrowDown: 40, Enter: 13, Escape: 27, z: 90, x: 88 };
  const key = async k => {
    const code = KEYS[k] ?? k.toUpperCase().charCodeAt(0);
    await cdp("Input.dispatchKeyEvent", { type: "keyDown", key: k, windowsVirtualKeyCode: code });
    await cdp("Input.dispatchKeyEvent", { type: "keyUp", key: k, windowsVirtualKeyCode: code });
    await sleep(250);
  };
  const stepUntil = async (r, pred, choose, max = 400) => {
    for (let n = 0; n < max && r.decision && !pred(r.decision); n++) {
      r = await api("step", { index: choose(r.decision) });
    }
    return r;
  };
  // sections 1-9 (passes 1-5) run with the pass-5 feature list so their play (and shots) stay as before; pass 6
  // actions (rename_more, pause_evo) would change the random-ish picks.
  const P5_FEATURES = ["learn_confirm", "item_transfer", "tera", "lock_rarities", "item_discard", "real_capture", "check_team", "rename", "pass_baton", "rename_party"];
  // section 10 (pass 6) keeps its own list so release_steps / splice_steps (pass 7) do not change its screens
  const P6_FEATURES = [...P5_FEATURES, "rename_more", "pause_evo"];
  // section 11 (pass 7) keeps its list so splice_unsplice (pass 8) does not change its screens
  const P7_FEATURES = [...P6_FEATURES, "release_steps", "splice_steps"];
  const pickCmd = d => (d.kind === "command" ? Math.max(0, d.actions.findIndex(a => a.id.startsWith("move:"))) : d.kind === "reward" ? d.actions.findIndex(a => a.id === "skip") : d.kind === "catch_full" ? d.actions.length - 1 : 0);

  // 1. battle + fight menu
  let r = await api("reset", { seed: v.seed, policy: "human", features: P5_FEATURES, style: "set", out: "runs/ui-shots/log" });
  r = await stepUntil(r, d => d.kind === "command" && d.wave >= 2, pickCmd);
  await load();
  await shot("1-battle-command");
  await key("z"); // Fight
  await shot("2-fight-menu");
  await key("Escape");
  await key("ArrowDown"); // Pokémon
  await key("z");
  await shot("3-party-switch");
  await key("x");
  // 2. reward screen
  r = await stepUntil(r, d => d.kind === "reward" && d.actions.length >= 3, pickCmd);
  await load();
  await shot("4-reward");
  // 3. battle text playback: take a fight action through the UI and capture mid-text
  r = await stepUntil(r, d => d.kind === "command", pickCmd);
  await load();
  await key("z");
  await key("z");
  await sleep(150);
  await shot("5-battle-text");
  // 4. other screens if they come up (best effort): doubles, catch with a full party, learn move, item target
  const wanted = new Map([
    ["double-battle", d => d.kind === "command" && d.obs?.double],
    ["catch-full", d => d.kind === "catch_full"],
    ["learn-move", d => d.kind === "learn_move"],
    ["party-item", d => d.kind === "party" && /MODIFIER/.test(d.sub ?? "")],
  ]);
  r = await api("state");
  for (let n = 0; n < 1500 && r.decision && wanted.size; n++) {
    const hit = [...wanted].find(([, f]) => f(r.decision));
    if (hit) {
      wanted.delete(hit[0]);
      await load();
      await shot(`6-${hit[0]}`);
    }
    // random-ish play from here (catching when possible) to reach more screens
    const d = r.decision;
    const ball = d.actions.findIndex(a => a.id.startsWith("ball:"));
    const i = d.kind === "command" && ball >= 0 && n % 3 === 0 ? ball : d.kind === "learn_move" ? 0 : (n * 7919) % d.actions.length;
    r = await api("step", { index: i });
  }
  if (r.end) {
    await load();
    await shot("7-game-over");
  }
  await api("abandon");

  // 5. live-UI features: declining a new move ("Stop trying to teach?") and Manage Items (transfer).
  // Plays throwaway runs (random-ish, moves preferred) until both have come up.
  const todo = new Set(["learn", "transfer"]);
  const find = id => r.decision.actions.findIndex(a => a.id === id || a.id.startsWith(id));
  // reward screen: Down from the cards into the bottom-right list, then Down to the wanted button
  const toBottom = async id => {
    const acts = r.decision.actions;
    const bottom = acts.filter(a => !/^(reward|shop):/.test(a.id));
    const n = (acts.some(a => a.id.startsWith("reward:")) ? 1 : 0) + (acts.some(a => a.id.startsWith("shop:")) ? 1 : 0) + Math.max(0, bottom.findIndex(a => a.id === id));
    for (let k = 0; k < n; k++) {
      await key("ArrowDown");
    }
  };
  const refresh = async () => {
    await sleep(600);
    r = await api("state");
  };
  for (let run = 0; run < 25 && todo.size; run++) {
    r = await api("reset", { seed: `${v.seed}-f${run}`, policy: "human", features: P5_FEATURES, style: "set", out: "runs/ui-shots/log" });
    for (let n = 0; n < 2500 && r.decision && todo.size; n++) {
      const d = r.decision;
      if (todo.has("learn") && d.kind === "learn_move" && !d.sub && find("keep") >= 0) {
        todo.delete("learn");
        await load();
        await shot("8-learn-move-confirm"); // "Should a move be forgotten?" Yes / No
        await key("z"); // Yes
        await shot("8-learn-move-forget-list"); // move list + Don't learn
        await key("x"); // back out = don't learn
        await refresh();
        if (r.decision?.sub === "stop_teaching") {
          await load();
          await shot("8-learn-stop-teaching"); // "Stop trying to teach X?"
        }
        continue;
      }
      if (todo.has("transfer") && d.kind === "reward" && find("transfer") >= 0) {
        todo.delete("transfer");
        await load();
        await toBottom("transfer"); // to Manage Items in the bottom-right window
        await shot("9-reward-manage-items");
        r = await api("step", { index: find("transfer") });
        await load();
        await shot("9-transfer-from");
        for (const [stage, pre] of [["from", "xfer_from:"], ["item", "xfer_item:"], ["qty", "xfer_qty:"]]) {
          if (r.decision?.context?.stage === stage && find(pre) >= 0) {
            r = await api("step", { index: find(pre) });
            if (r.decision?.context?.stage !== "from") {
              await load();
              await shot(`9-transfer-${r.decision.context.stage}`);
            }
          }
        }
        if (r.decision?.context?.stage === "to" && find("xfer_to:") >= 0) {
          r = await api("step", { index: find("xfer_to:") });
          await load();
          await shot("9-transfer-done"); // back on the transfer screen, item moved
        }
        continue;
      }
      const moves = d.actions.map((a, i) => (a.id.startsWith("move:") ? i : -1)).filter(i => i >= 0);
      const i = d.kind === "command" && moves.length && n % 4 ? moves[n % moves.length] : d.kind === "learn_move" && !d.sub ? find("keep") : (n * 7919) % d.actions.length;
      r = await api("step", { index: Math.max(0, i) });
    }
    if (r.decision) {
      await api("abandon");
    }
  }
  if (todo.size) {
    console.log(`(not reached: ${[...todo].join(", ")})`);
  }

  // 6. Tera, Lock Rarities and Discard. Tera Orb / Lock Capsule are rare drops, so this uses an
  // unlogged run (log: false) and the debug_give test helper, which the server refuses on logged runs.
  r = await api("reset", { seed: `${v.seed}-p2`, policy: "human", features: P5_FEATURES, style: "set", log: false });
  r = await stepUntil(r, d => d.kind === "command", pickCmd);
  r = await api("debug_give", {
    items: [
      { name: "TERA_ORB" },
      { name: "LOCK_CAPSULE" },
      { name: "QUICK_CLAW", slot: 0, count: 2 },
      { name: "LEFTOVERS", slot: 0 },
    ],
  });
  if (find("tera:") >= 0) {
    await load();
    await key("ArrowLeft"); // Fight -> Tera button
    await shot("10-command-tera");
    await key("z");
    await shot("10-tera-fight"); // moves, "Terastallize -> <type>"
    await key("z");
    await sleep(400);
    await shot("10-tera-text");
    await refresh();
    console.log(`tera: terasUsed=${r.decision?.obs?.terasUsed}`);
  } else {
    console.log("(no tera action offered)");
  }
  r = await stepUntil(r, d => d.kind === "reward", pickCmd);
  if (r.decision && find("lock_rarities") >= 0) {
    const before = r.decision.actions[find("reroll")]?.data?.cost;
    await load();
    await toBottom("lock_rarities");
    await shot("11-reward-lock-rarities");
    r = await api("step", { index: find("lock_rarities") });
    await load();
    await toBottom("lock_rarities");
    await shot("11-reward-locked"); // Unlock Rarities, reroll re-priced by the locked tiers
    console.log(`lock: reroll cost ${before} -> ${r.decision.actions[find("reroll")]?.data?.cost}`);
    r = await api("step", { index: find("transfer") });
    await load();
    await shot("12-transfer-from-discard-button");
    r = await api("step", { index: find("xfer_mode") });
    await load();
    await shot("12-discard-from");
    const withClaw = r.decision.actions.findIndex(a => a.id.startsWith("discard_from:") && a.data?.items?.some(it => it.typeId === "QUICK_CLAW"));
    r = await api("step", { index: withClaw >= 0 ? withClaw : find("discard_from:") });
    await load();
    await shot("12-discard-item");
    const qc = r.decision.actions.findIndex(a => a.id.startsWith("discard_item:") && a.data?.typeId === "QUICK_CLAW");
    r = await api("step", { index: qc >= 0 ? qc : find("discard_item:") });
    if (r.decision.context?.stage === "qty") {
      await load();
      await shot("12-discard-qty");
      r = await api("step", { index: find("discard_qty:1") });
    }
    await load();
    await shot("12-discard-confirm"); // "Are you sure you want to discard these items?"
    r = await api("step", { index: find("discard_yes") });
    await load();
    await shot("12-discard-done");
  } else {
    console.log("(lock rarities not offered)");
  }
  if (r.decision) {
    await api("abandon");
  }

  // 7. Check Team from the reward screen: Mega stone toggle, pause evolution, unsplice, swap, release confirm.
  // Unlogged run with a fixed team (Sableye, Bulbasaur, Charmander, Squirtle) and debug_give (Sablenite on
  // Sableye, Squirtle spliced into Charmander). As live, the item starts active: Sableye goes Mega after that reward.
  r = await api("reset", { seed: `${v.seed}-p3`, policy: "human", features: P5_FEATURES, style: "set", log: false, team: [302, 1, 4, 7] });
  r = await stepUntil(r, d => d.kind === "reward", pickCmd);
  if (r.decision) {
    r = await api("debug_give", { items: [{ name: "FORM_CHANGE_ITEM", slot: 0, type: "SABLENITE" }, { name: "FUSE", slot: 2, into: 3 }] });
    r = await api("step", { index: find("skip") });
    r = await stepUntil(r, d => d.kind === "reward", pickCmd);
  }
  if (r.decision && find("check_team") >= 0) {
    await load();
    await toBottom("check_team");
    await shot("13-reward-check-team");
    const go = async (id, name) => {
      const i = find(id);
      if (i < 0) {
        console.log(`(check team: no ${id}; have ${r.decision?.actions.map(a => a.id).join(",")})`);
        return false;
      }
      r = await api("step", { index: i });
      if (name) {
        await load();
        await shot(name);
      }
      return true;
    };
    await go("check_team", "13-check-team");
    await go("check_mon:0", "13-check-options-mega"); // Swap / Deactivate Sablenite / Cancel
    // as live (pass 10) a toggle leaves this option menu open, cursor on the item, label as shown before the toggle
    await go("check_form:0", "13-check-mega-reverted"); // modal form change back; still "Deactivate Sablenite"
    await go("check_form:0", "13-check-mega-again"); // Mega Sableye again, same menu
    await go("back");
    await go("check_mon:2", "13-check-options-fused"); // Swap / Pause Evolution / Unsplice / Release / Cancel
    await go("check_evo");
    await go("check_mon:2");
    await go("check_unsplice", "13-check-unsplice-confirm");
    await go("check_unsplice_yes", "13-check-unspliced");
    await go("check_mon:2");
    await go("check_swap", "13-check-swap-target");
    await go("check_swap:0", "13-check-swapped");
    await go("check_mon:2");
    await go("check_release", "13-check-release-confirm");
    await go("check_release_no");
    await go("cancel", "13-check-done"); // back on the reward screen
  } else {
    console.log("(check team not offered)");
  }
  if (r.decision) {
    await api("abandon");
  }

  // 8. Rename (Check Team) and the party switch options (Send Out / Pass Baton). Unlogged fixed-team run
  // (Bulbasaur, Charmander, Squirtle). The nickname is typed into the Play UI's input like the live modal.
  r = await api("reset", { seed: `${v.seed}-p4`, policy: "human", features: P5_FEATURES, style: "set", log: false, team: [1, 4, 7] });
  r = await stepUntil(r, d => d.kind === "command", pickCmd);
  if (r.decision) {
    await load();
    await key("ArrowDown"); // Pokémon
    await key("z");
    await key("z"); // first benched mon -> option menu
    await shot("14-switch-send-out"); // Send Out / Cancel
    await key("x");
    await key("x");
    r = await api("debug_give", { items: [{ name: "BATON", slot: 0 }] });
    await load();
    await key("ArrowDown");
    await key("z");
    await key("z");
    await shot("14-switch-pass-baton"); // Send Out / Pass Baton / Cancel (Baton held)
    await key("x");
    await key("x");
    r = await api("debug_give", { items: [{ name: "MOVE", slot: 0, type: "BATON_PASS", into: 0 }] });
    r = await api("step", { index: find("move:0") });
    r = await stepUntil(r, d => d.kind === "party" || d.kind === "reward", d => (d.kind === "target" ? 0 : pickCmd(d)), 10);
    if (r.decision?.kind === "party") {
      await load();
      await key("z");
      await shot("14-faint-switch-pass-baton"); // Baton Pass move: the option is Pass Baton
      await key("x");
    } else {
      console.log("(baton pass switch not reached)");
    }
  }
  r = await stepUntil(r, d => d.kind === "reward", pickCmd);
  if (r.decision && find("check_team") >= 0) {
    r = await api("step", { index: find("check_team") });
    r = await api("step", { index: find("check_mon:0") });
    await load();
    await shot("14-check-options-rename"); // Swap / Rename / Pause Evolution / Release / Cancel
    r = await api("step", { index: find("check_rename") });
    await load();
    await shot("14-rename-input"); // Rename Pokémon, Nickname prefilled
    await cdp("Input.insertText", { text: "Bulby" });
    await sleep(200);
    await shot("14-rename-typed");
    await key("Enter");
    await sleep(800);
    r = await api("state");
    await load();
    await shot("14-renamed-team"); // team list shows Bulby
    r = await api("step", { index: find("cancel") });
    r = await stepUntil(r, d => d.kind === "command", pickCmd);
    await load();
    await shot("14-renamed-in-battle");
  } else {
    console.log("(rename: check team not offered)");
  }
  if (r.decision) {
    await api("abandon");
  }

  // 9. Pass 5: Rename from the battle switch screen, Able / Not able on the transfer targets, TM labels, and the
  // live SWITCH battle style prompt. Unlogged fixed-team runs.
  r = await api("reset", { seed: `${v.seed}-p5`, policy: "human", features: P5_FEATURES, log: false, team: [1, 4, 7] });
  r = await stepUntil(r, d => d.kind === "command", pickCmd);
  if (r.decision) {
    await load();
    await key("ArrowDown"); // Pokémon
    await key("z");
    await key("z"); // first enabled slot (the mon on the field now has Rename) -> option menu
    await shot("15-switch-menu-rename"); // Rename (on the field mon) / Send Out ... as live
    await key("x");
    await key("x");
    r = await api("step", { index: find("rename:1") });
    await load();
    await shot("15-switch-rename-box");
    r = await api("step", { index: find("rename_ok"), text: "Zap" });
    await load();
    await key("ArrowDown");
    await key("z");
    await shot("15-switch-renamed"); // party shows Zap
    await key("x");
    await key("x");
  }
  r = await stepUntil(r, d => d.kind === "reward", pickCmd);
  if (r.decision) {
    r = await api("debug_give", { items: [{ name: "LEFTOVERS", slot: 0 }, { name: "SHELL_BELL", slot: 0 }, { name: "LEFTOVERS", slot: 2, count: 99 }] });
    r = await api("step", { index: find("transfer") });
    r = await api("step", { index: find("xfer_from:0") });
    r = await api("step", { index: find("xfer_item:0") });
    await load();
    await shot("15-transfer-able"); // giver blank, Able, Not able
    r = await api("step", { index: find("back") });
    r = await api("step", { index: find("xfer_item:all") });
    await load();
    await shot("15-transfer-able-all"); // Able (2) / Able (1)
    for (let n = 0; n < 6 && r.decision?.kind === "party"; n++) {
      const i = find("back") >= 0 ? find("back") : find("cancel");
      if (i < 0) break;
      r = await api("step", { index: i });
    }
  }
  r = await stepUntil(r, d => d.kind === "option" && /Switch/.test(d.phase), pickCmd, 300);
  if (r.decision?.kind === "option") {
    await load();
    await shot("15-switch-style-prompt"); console.log(`switch prompt: ${r.decision.prompt}`); // "Will you switch Pokémon?" (live default battle style)
  } else {
    console.log("(switch-style prompt not reached)");
  }
  if (r.decision) {
    await api("abandon");
  }
  // a TM target screen (Learned / Able / Not able) from random-ish play, best effort
  for (let run = 0; run < 20; run++) {
    r = await api("reset", { seed: `${v.seed}-p5tm${run}`, policy: "human", features: P5_FEATURES, log: false });
    for (let n = 0; n < 1500 && r.decision; n++) {
      const d = r.decision;
      if (d.kind === "party" && d.sub === "TM_MODIFIER") {
        break;
      }
      const rw = d.kind === "reward" ? d.actions.findIndex(a => a.id.startsWith("reward:") && /TM/.test(a.label)) : -1;
      r = await api("step", { index: rw >= 0 ? rw : d.kind === "party" && d.actions.some(a => a.id === "cancel") && !/SWITCH/.test(d.sub ?? "") ? find("cancel") : pickCmd(d) });
    }
    if (r.decision?.sub === "TM_MODIFIER") {
      await load();
      await shot("15-tm-able");
      break;
    }
  }
  if (r.decision) {
    await api("abandon");
  }

  // 10. Pass 6: Pause / Unpause Evolution (pause_evo) and Rename (rename_more) on the remaining party menus.
  r = await api("reset", { seed: `${v.seed}-p6`, policy: "human", features: P6_FEATURES, log: false, team: [1, 4, 7] });
  r = await stepUntil(r, d => d.kind === "command", pickCmd);
  if (r.decision) {
    await load();
    await key("ArrowDown"); // Pokémon
    await key("z");
    await key("z"); // field mon -> Rename / Pause Evolution
    await shot("16-switch-menu-pause");
    await key("x");
    await key("x");
    r = await api("step", { index: find("pause_evo:0") });
    await load();
    await key("ArrowDown");
    await key("z");
    await key("z");
    await shot("16-switch-menu-unpause"); // label flips after the toggle
    await key("x");
    await key("x");
    // Revival Blessing: debug the move onto the lead and faint slot 2 (unlogged run)
    r = await api("debug_give", { items: [{ name: "MOVE", slot: 0, type: "REVIVAL_BLESSING", into: 0 }, { name: "HP", slot: 2, count: 0 }] });
    r = await api("step", { index: find("move:0") });
    r = await stepUntil(r, d => d.kind === "party" && d.sub === "REVIVAL_BLESSING", d => (d.kind === "target" ? 0 : pickCmd(d)), 20);
    if (r.decision?.sub === "REVIVAL_BLESSING") {
      await load();
      await shot("16-revival-blessing");
      await key("ArrowDown");
      await key("ArrowDown");
      await key("z");
      await shot("16-revival-blessing-menu"); // Revive / Rename / Pause Evolution
      await key("x");
    } else {
      console.log("(revival blessing screen not reached)");
    }
  }
  if (r.decision) {
    await api("abandon");
  }
  r = await api("reset", { seed: `${v.seed}-p6t`, policy: "human", features: P6_FEATURES, log: false, team: [1, 4, 7] });
  r = await stepUntil(r, d => d.kind === "reward", pickCmd);
  if (r.decision) {
    r = await api("debug_give", { items: [{ name: "LEFTOVERS", slot: 0 }] });
    r = await api("step", { index: find("transfer") });
    r = await api("step", { index: find("xfer_from:0") });
    r = await api("step", { index: find("xfer_item:0") });
    await load();
    await key("z");
    await shot("16-transfer-to-menu"); // Transfer / Rename / Pause Evolution
    await key("x");
    await api("abandon");
  }
  // DNA Splicers screen: follow a stress-test run (random policy, seed 1017) by action id to its DNA Splicers offer
  const src = "runs/stress_pass5/endless_seed1017_random.jsonl";
  if (fs.existsSync(src)) {
    const recs = fs.readFileSync(src, "utf8").split("\n").filter(Boolean).map(l => JSON.parse(l));
    r = await api("reset", { seed: recs[0].seed, policy: "human", features: P6_FEATURES, log: false, style: recs[0].battleStyle });
    for (const rec of recs) {
      if (rec.t !== "d" || !r.decision) {
        continue;
      }
      const dna = rec.actions.find(a => /DNA Splicers/.test(a.label));
      if (dna) {
        r = await api("step", { index: find(dna.id) });
        break;
      }
      if (find(rec.action) < 0) {
        break;
      }
      r = await api("step", { index: find(rec.action) });
    }
    if (r.decision?.sub === "SPLICE") {
      await load();
      await key("z");
      await shot("16-splice-menu"); // Splice choices / Rename / Pause Evolution
      await key("x");
    } else {
      console.log("(splice screen not reached)");
    }
    if (r.decision) {
      await api("abandon");
    }
  } else {
    console.log(`(no ${src}; splice shot skipped)`);
  }
  // 11. Pass 7: the full-party catch as live (release_steps) and DNA Splicers in two picks (splice_steps).
  r = await api("reset", { seed: "p7-rel", policy: "human", features: P7_FEATURES, style: "set", log: false, team: [1, 4, 7, 10, 13, 16] });
  r = await stepUntil(r, d => d.kind === "command", pickCmd);
  if (r.decision) {
    r = await api("debug_give", { items: [{ name: "MASTER_BALL" }] });
    const balls = r.decision.actions.filter(a => a.id.startsWith("ball:"));
    const ball = (balls.find(a => /Master/i.test(a.label)) ?? balls.at(-1))?.id;
    if (ball) {
      r = await api("step", { index: find(ball) });
      r = await stepUntil(r, d => d.kind === "catch_full", d => (d.kind === "command" ? Math.max(0, find(ball)) : pickCmd(d)), 40);
    }
    if (r.decision?.kind === "catch_full" && find("release_open") >= 0) {
      await load();
      await shot("17-catch-full-yes-no"); // "Release a Pokémon to make room?" Yes / No
      r = await api("step", { index: find("release_open") });
      await load();
      await shot("17-release-screen"); // RELEASE party screen with Cancel
      await key("ArrowDown");
      await key("z");
      await shot("17-release-menu"); // Release / Rename / Pause Evolution
      await key("x");
    } else {
      console.log("(full-party catch not reached)");
    }
    if (r.decision) {
      await api("abandon");
    }
  }
  if (fs.existsSync(src)) {
    const recs = fs.readFileSync(src, "utf8").split("\n").filter(Boolean).map(l => JSON.parse(l));
    r = await api("reset", { seed: recs[0].seed, policy: "human", features: P7_FEATURES, log: false, style: recs[0].battleStyle });
    for (const rec of recs) {
      if (rec.t !== "d" || !r.decision) {
        continue;
      }
      const dna = rec.actions.find(a => /DNA Splicers/.test(a.label));
      if (dna) {
        r = await api("step", { index: find(dna.id) });
        break;
      }
      let i = find(rec.action);
      const rel = /^release:(\d)$/.exec(rec.action);
      if (i < 0 && rel && find("release_open") >= 0) {
        // the log folded the full-party release; under release_steps it is Yes + that slot
        r = await api("step", { index: find("release_open") });
        i = find(`slot:${rel[1]}`);
      }
      if (i < 0) {
        break;
      }
      r = await api("step", { index: i });
    }
    if (r.decision?.sub === "SPLICE" && r.decision.context?.stage === "from") {
      await load();
      await shot("17-splice-pick-first");
      await key("z");
      await shot("17-splice-apply-menu"); // Apply / Rename / Pause Evolution
      await key("x");
      const from = r.decision.actions.find(a => a.id.startsWith("splice_from:"));
      r = await api("step", { index: find(from.id) });
      await load();
      await shot("17-splice-pick-partner"); // "Splice X with which Pokémon?"
      await key("ArrowDown");
      await key("z");
      await shot("17-splice-menu-steps"); // Splice / Rename / Pause Evolution
      await key("x");
    } else {
      console.log("(two-step splice screen not reached)");
    }
    if (r.decision) {
      await api("abandon");
    }
  }
  // 12. Pass 8: Unsplice on the DNA Splicers screen (splice_unsplice) and the UI-only Summary in the option menus.
  if (fs.existsSync(src)) {
    const recs = fs.readFileSync(src, "utf8").split("\n").filter(Boolean).map(l => JSON.parse(l));
    r = await api("reset", { seed: recs[0].seed, policy: "human", log: false, style: recs[0].battleStyle });
    let dna = null;
    for (const rec of recs) {
      if (rec.t !== "d" || !r.decision) {
        continue;
      }
      dna = rec.actions.find(a => /DNA Splicers/.test(a.label));
      if (dna) {
        break;
      }
      let i = find(rec.action);
      const rel = /^release:(\d)$/.exec(rec.action);
      if (i < 0 && rel && find("release_open") >= 0) {
        r = await api("step", { index: find("release_open") });
        i = find(`slot:${rel[1]}`);
      }
      if (i < 0) {
        break;
      }
      r = await api("step", { index: i });
    }
    if (dna) {
      r = await api("debug_give", { items: [{ name: "FUSE", slot: 2, into: 3 }] }); // a spliced member (unlogged run)
      r = await api("step", { index: find(dna.id) });
    }
    const fused = (r.decision?.obs?.party ?? []).findIndex(q => q.fused);
    if (r.decision?.sub === "SPLICE" && fused >= 0 && find(`unsplice:${fused}`) >= 0) {
      await load();
      for (let k = 0; k < fused; k++) {
        await key(k === 0 ? "ArrowRight" : "ArrowDown");
      }
      await key("z");
      await shot("18-splice-unsplice-menu"); // (Apply) / Summary / Rename / Pause Evolution / Unsplice
      if (find(`splice_from:${fused}`) >= 0) {
        await key("ArrowDown"); // Summary comes after the screen's own option
      }
      await key("z");
      await shot("18-summary-profile"); // UI-only Summary: Profile / Stats / Moves pages
      await key("ArrowRight");
      await shot("18-summary-stats");
      await key("ArrowRight");
      await shot("18-summary-moves");
      await key("x");
      await key("x");
      r = await api("step", { index: find(`unsplice:${fused}`) });
      await load();
      await shot("18-unsplice-confirm"); // "Do you really want to unsplice ...?" Yes / No
      r = await api("step", { index: find("unsplice_yes") });
      await load();
      await shot("18-unspliced"); // back on the same splice pick, unfused
    } else {
      console.log("(unsplice on the splice screen not reached)");
    }
    if (r.decision) {
      await api("abandon");
    }
  }
  // 13. Pass 9: the UI-only Pokédex page (live party option "Pokédex"), here from Check Team's option menu.
  r = await api("reset", { seed: v.seed, policy: "human", log: false });
  r = await stepUntil(r, d => d.actions.some(a => a.id === "check_team"), pickCmd);
  if (r.decision && find("check_team") >= 0) {
    r = await api("step", { index: find("check_team") });
    r = await api("step", { index: find("check_mon:0") });
    await load();
    await shot("19-check-options"); // Summary / Swap / Pokédex / Rename ...
    await key("ArrowDown");
    await key("ArrowDown");
    await key("z");
    await sleep(800);
    await shot("19-dex-page"); // header + Base Stats .. Evolutions menu
    const open = async (downs, name) => {
      for (let k = 0; k < downs; k++) {
        await key("ArrowDown");
      }
      await key("z");
      await shot(name);
    };
    await open(0, "19-dex-base-stats");
    await key("x");
    await open(1, "19-dex-abilities");
    await key("x");
    await open(1, "19-dex-level-moves");
    await key("x");
    await open(2, "19-dex-tm-moves");
    await key("x");
    await open(1, "19-dex-biomes");
    await key("x");
    await open(1, "19-dex-natures-note"); // account data: message only, page stays
    await open(2, "19-dex-evolutions"); // this mon has none: message only, the page stays
    await key("x");
    await shot("19-dex-closed"); // back on the Check Team option menu
    r = await api("step", { index: find("back") >= 0 ? find("back") : find("cancel") }); // back to the Check Team mon pick
    r = await api("step", { index: find("check_mon:1") });
    await load();
    await key("ArrowDown");
    await key("ArrowDown");
    await key("z");
    await sleep(800);
    await key("ArrowUp"); // wraps to Evolutions
    await key("z");
    await shot("19-dex-evolutions-2"); // a mon with an evolution: Evolutions: + condition text
    await key("x");
    await key("x");
    await api("abandon");
  } else {
    console.log("(check team not reached)");
  }
} finally {
  try {
    ws?.close();
  } catch {
    /* ignore */
  }
  proc.kill();
  await sleep(1500);
  fs.rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 });
}
