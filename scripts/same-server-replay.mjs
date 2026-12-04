#!/usr/bin/env node
// Replay several logs back-to-back on one already-running sim server.
// Usage: node scripts/same-server-replay.mjs <tcp-port> [file ...]
// Exit 0 only if every log is exact (same as a fresh-server replay of that log).
// Default file list covers the Morning Sun leak (1087 then 1101) plus check_team,
// rename, release, catches, and splice / unsplice when those logs are present.
import fs from "node:fs";
import net from "node:net";
import path from "node:path";

const [port, ...srcs] = process.argv.slice(2);
if (!port) {
  console.error("usage: node scripts/same-server-replay.mjs <tcp-port> [file ...]");
  process.exit(2);
}

const repo = process.cwd();
const defaults = [
  "runs/stress_pass4/endless_seed1087_random.jsonl", // Morning Sun: used to poison a later run
  "runs/stress_pass4/endless_seed1101_random.jsonl", // diverged at the Cherubi catch after 1087
  "runs/stress_pass4/endless_seed1084_random.jsonl", // check_team, rename, release
  "runs/stress_pass8/endless_seed1105_random.jsonl", // splice, check_team, rename, catches
  "runs/stress_pass8/endless_seed1022_random.jsonl", // check_team, catch-full release
  "runs/stress_pass8/endless_seed1119_random.jsonl", // check_team, rename, catches
].map(f => path.join(repo, f));

const dst = path.resolve("runs/_replaycheck_p4");
fs.mkdirSync(dst, { recursive: true });
const sock = net.connect(Number(port), "127.0.0.1");
let buf = "", nid = 1;
const wait = new Map();
sock.on("data", c => {
  buf += c;
  let i;
  while ((i = buf.indexOf("\n")) >= 0) {
    const m = JSON.parse(buf.slice(0, i));
    buf = buf.slice(i + 1);
    wait.get(m.id)?.(m);
    wait.delete(m.id);
  }
});
await new Promise((res, rej) => sock.once("connect", res).once("error", rej));
const api = (cmd, a = {}) =>
  new Promise(res => {
    const id = nid++;
    wait.set(id, res);
    sock.write(JSON.stringify({ id, cmd, ...a }) + "\n");
  });
const pin = (await api("ping")).gamePin;
const files = (srcs.length ? srcs : defaults).flatMap(s =>
  fs.statSync(s).isDirectory()
    ? fs.readdirSync(s).filter(f => f.endsWith(".jsonl") && f !== "summary.jsonl").map(f => path.join(s, f))
    : [s],
);
const missing = files.filter(f => !fs.existsSync(f));
if (missing.length) {
  console.error("missing:", missing.join(", "));
  process.exit(2);
}

let ok = 0, bad = 0, skip = 0, steps = 0;
for (const f of files) {
  const recs = fs.readFileSync(f, "utf8").split(/\r?\n/).filter(Boolean).map(l => JSON.parse(l));
  const start = recs.find(r => r.t === "start");
  const ds = recs.filter(r => r.t === "d");
  if (!start || !ds.length) {
    skip++;
    continue;
  }
  if (start.gamePin !== pin) {
    skip++;
    console.log(`skip (other pin ${String(start.gamePin).slice(0, 7)}) ${f}`);
    continue;
  }
  const id = `ssr-${path.basename(path.dirname(f))}-${path.basename(f, ".jsonl")}`.replace(/[^\w.-]/g, "_");
  const copy = recs.filter(r => r.t !== "end").map(r => (r.t === "start" ? { ...r, runId: id } : r));
  fs.writeFileSync(path.join(dst, `${id}.jsonl`), copy.map(r => JSON.stringify(r)).join("\n") + "\n");
  const r = await api("resume", { runId: id, policy: "_replaycheck_p4", visual: false });
  const last = ds[ds.length - 1];
  const good = r.ok && r.replayed === ds.length && (r.end || (r.decision && r.decision.step === last.step + 1));
  if (good) {
    ok++;
    steps += ds.length;
    console.log(`exact ${f} (${ds.length} decisions)`);
  } else {
    bad++;
    console.log(`BAD ${f}: ${r.error ?? JSON.stringify({ replayed: r.replayed, n: ds.length, step: r.decision?.step, last: last.step })}`);
  }
  await api("detach");
}
console.log(`same-server replay: ${ok} exact, ${bad} bad, ${skip} skipped; ${steps} decisions`);
sock.end();
process.exit(bad ? 1 : 0);
