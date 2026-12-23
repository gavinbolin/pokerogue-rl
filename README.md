# pokerogue-rl

A standalone sandbox for learning PokéRogue **Endless** mode with reinforcement learning. It
does not share any code with the Classic-mode data-science project. The roadmap:

1. **Headless Endless env** with a legal-action decision API (this repo, step 1).
2. Behavior cloning from Gavin's own runs, recorded through the same API.
3. RL fine-tuning (PPO with action masking) on top of the cloned policy.
4. RLHF / preference tuning on the decisions that matter.

No heuristics live here. Policies so far: uniform-random over the legal actions, and a behaviour-cloned net (see Python training side).

## Layout

| Path | What |
|---|---|
| `pokerogue.pin` | Game repo + release tag/commit (`v1.12.2.8` = `915fae1`, the live release) + the locales and assets submodule commits at that tag. |
| `scripts/setup.mjs` | Clones the game at the pin into `vendor/pokerogue` (gitignored), or moves an existing clean checkout to a new pin; updates locales / assets; reruns `pnpm install` whenever the lockfile changed. |
| `scripts/run.mjs` | CLI: runs seeds in N parallel vitest processes and prints a summary. |
| `scripts/stats.mjs` | Summarizes a run folder: outcomes, waves cleared, decision types, legal-action counts. |
| `scripts/serve.mjs` | Starts the long-lived sim server (`npm run play`): HTTP play UI + JSON-lines TCP API. |
| `scripts/api-check.mjs` | End-to-end check of a running server over the TCP API (logs to `runs/apicheck/`). |
| `sim/server.test.ts` | The server: one game process reused across runs; `reset` / `step` / `resume` / ... |
| `ui/` | The human play UI (plain HTML/CSS/JS, no build step), served by the server: `index.html` + `game.js` + `game.css` is the PokéRogue-style screen; `text.html` is the old plain-text debug view. |
| `sim/live.ts` | What the live handlers show beyond the legal actions: every reward and shop card with its text, refusal messages, cursor (`visual.live`, UI only, never logged). |
| `ui/locale-en.js` | English UI texts copied from the pinned game by `scripts/gen-ui-locale.mjs` (`--check` tells if it is stale; rerun after moving the pin). |
| `scripts/ui-live-check.mjs` | Drives the UI with keys and with a stubbed controller and checks menus, Cancel, texts and cursors against the live handlers; `--monkey N` plays N runs with random presses. |
| `sim/visual.ts` | Presentation data for the UI (sprite / icon / arena keys, EXP bars, item icons, type-effectiveness hints). Never logged. |
| `scripts/ui-shots.mjs` | Screenshots of the UI via a throwaway headless Edge/Chrome driven by keystrokes (needs a running server). |
| `sim/vitest.config.ts` | Extends the game's own vitest config (mocked Phaser HEADLESS + jsdom) with `root = vendor/pokerogue`. |
| `sim/env.ts` | `EndlessEnv`: boot, `reset()`, `step(index)`, legality, auto-advance of non-decisions. |
| `sim/obs.ts` | `observe(scene)`: JSON observation (party, enemies, field, money, items). |
| `sim/team.ts` | Seeded random starter team under the 15-point Endless cap. |
| `sim/policies.ts` | `randomPolicy(seed)`, `catchPolicy(seed, throwProb)` (`catch` / `catch_late`, capture checks). A policy is just `(decision) => index`. |
| `sim/log.ts` | Buffered jsonl run log. |
| `sim/endless.test.ts` | The vitest "test" that drives env + policy + log for each seed. |
| `runs/` | Output (gitignored). |

## Setup

Requires Node ≥ 24.9 and git. pnpm comes through the game's bundled corepack.

```powershell
node scripts/setup.mjs        # clones pagefaultgames/pokerogue@v1.12.2.8 (915fae1) + locales@13867fb, pnpm install,
                              # and a sparse ~85 MB checkout of pokerogue-assets@b7ce101 (play-UI art) into
                              # vendor/pokerogue-assets (skip with --no-assets; the sim itself never loads art)
```

After a pin change just rerun `node scripts/setup.mjs`: it moves the existing checkouts to the new pin in place (it
refuses if `vendor/pokerogue` has local edits) and reinstalls dependencies when `pnpm-lock.yaml` changed. The game's
own git hooks (lefthook) are disabled for these git calls.

## Game version

The pin follows the **live release** (`main` branch / release tags of pagefaultgames/pokerogue), not the default
`beta` dev branch, so recorded play matches pokerogue.net. To update: take the new release tag's commit, read the
`assets` and `locales` gitlinks at that commit (`git ls-tree <tag> assets locales`), put all three in
`pokerogue.pin`, rerun setup, the stress test, `api-check` and `ui-shots`. Every log's `start` record carries
`gamePin`, and `resume` refuses runs recorded on another game commit (they stay reviewable; the Runs list shows them
as "old game <sha>"), because replay is only exact on identical game code.

History: `e1a0c20` (beta, Oct 30 2026, Phaser 4) until 2026-11-23, then `v1.12.2.8` (`915fae1`, main, Nov 18 2026).
Notes on that move:

- `e1a0c20` was a beta commit with 4 commits that never reached main, most importantly the Phaser 3 → 4 upgrade.
  The live game is still on **Phaser 3.90** (`phaser3-rex-plugins`), so the move is partly a Phaser downgrade. The
  harness only uses `Phaser.Game({type: HEADLESS})` and `Phaser.Math.RND`, so nothing broke.
- Gameplay changes in the 40 release commits are small: Sketch fails when the user is transformed; Meloetta's
  Relic Song form change is labelled; trainers no longer get wrong-typed mons and Scuba Diver left the Sea biome
  (trainer-only, Endless has none); daily-run forced biomes can't repeat the current biome; the "Clowning Around"
  mystery encounter was adjusted (MEs are off in Endless); event dates moved (the Halloween event now ended Nov 11).
  The rest is UI / i18n / touch controls / Pokédex fixes and the version bump. A "Champions" patch was added and
  reverted on Nov 17, so it is not in the release.
- The 200-seed random stress test produced **identical decision traces** on both pins (200/200 seeds, same
  actions, waves and enemy HP), so logs from before the move are still valid behaviour-cloning data in practice,
  but are tagged with the old `gamePin`.

## Run

```powershell
node scripts/run.mjs --seed 1 --runs 5 --policy random                 # smoke test (npm run smoke)
node scripts/run.mjs --seed 1000 --runs 200 --parallel 6 --out runs/stress
node scripts/run.mjs --seeds 3,9 --max-waves 50 --no-obs
node scripts/stats.mjs runs/stress
```

Options: `--seed N --runs K` or `--seeds a,b,c`, `--policy random|catch|catch_late`, `--max-waves N` (default: until wipe),
`--parallel P` (processes), `--out DIR` (default `runs/<policy>_<timestamp>`), `--no-obs`
(log only the chosen action), `--team id,id,...` (fixed starters), `--turn-limit 300`,
`--style switch|set` (default `switch`, the live default; see "Settings profile"), `--stall-ms 30000`, `--verbose` (show game console).

Each run uses a seeded random team under the 15-point cap and a seeded game, and it plays until
the party wipes or `--max-waves` is reached. Runs are deterministic: the same seed and the same
actions give the same game.

There is no idle sleep anywhere. The loop pumps the game's mocked clock directly and only yields
the event loop (`setImmediate`). Animations and fades are off (cosmetic); the IV scanner prompt and level-up move
confirmation are on, as in the live game's defaults (see "Settings profile").

### Settings profile (`SETTINGS_PROFILE` in `sim/env.ts`, id `live-defaults-v1`)

Every run uses one fixed settings profile, recorded in the `start` record as `settingsProfile` (with `battleStyle`).
Each setting that changes which prompts or choices appear is pinned to the live game's default from
`default-settings.ts` at the pin, and re-checked at every reset:

| Setting | Value | Effect in the sim |
|---|---|---|
| `battleStyle` | **SWITCH** (live default); `style: "set"` / `--style set` on request | after a foe faints, "Will you switch Pokémon?" then the post-battle switch screen |
| `levelMoveConfirmation` | true | the "Stop trying to teach X?" confirm (`learn_move` / `stop_teaching`) |
| `hideIvScanner` | false | the IV Scanner's yes / no prompt (`option/ScanIvsPhase`) |
| `preferBatonPass` | false | Send Out is listed above Pass Baton |
| `enableRetries` | false | no retry-the-battle offer after a wipe |
| `eggSkipPreference` | ASK | egg-hatch skip is asked |
| `skipSeenDialogues`, `battleCursorMemory`, `manualMessageClear` | false | defaults (text / cursor only) |

Documented exceptions (no effect on which decisions appear, so they stay at the game test framework's values):
game speed 5, move animations off, level-up stat window off, EXP / HP bar animation and party EXP notification
skipped, tutorials off (they only show on a new live account), player gender male, audio muted, and dialogue text
always skipped (`shouldSkipDialogue` mocked). The sim-only release guard (see Check Team) is the one deliberate
gameplay deviation.

Before this profile (logs up to 2026-11-27) the server and `run.mjs` defaulted to `set`; those runs recorded
`battleStyle: "set"` (or no field, which replays as `set`), so they replay unchanged. All other profile values
already equalled what every earlier run used.

## Decision API

```ts
const env = new EndlessEnv(phaserGame, realRand, { seed, maxWaves, withObs: true });
let d = await env.reset();                // Decision | EndInfo
while (isDecision(d)) d = await env.step(policy(d));   // index into d.actions
```

A `Decision` looks like `{step, kind, sub, phase, wave, turn, prompt, context, actions: LegalAction[], obs}`,
where `LegalAction = {id, label, data}`. Only legal actions are listed. A decision with exactly one
legal action is applied automatically and counted as `forced`. If the game ever refuses an action
(`handleCommand` returns false), it is recorded as `rej` and removed from that phase's list.

| kind | when | actions |
|---|---|---|
| `command` | battle turn per active mon | `move:i` (usable moves only), `switch:slot`, `ball:type` (wild, one foe, not in End), `run` (wild, not trapped), `struggle`; with a Tera Orb, while this arena's Tera is unused: `tera:i` / `tera:struggle` (Terastallize + that move; `context.teraType`); when this mon holds a Baton: `baton:slot` (the switch screen's Pass Baton, under Send Out = `switch:slot`; `context.baton`) |
| `target` | move needs a target in doubles | `target:BattlerIndex` |
| `reward` | post-wave reward screen | `reward:i`, `shop:i` (affordable), `reroll` (affordable), `skip`, `transfer` (the "Manage Items" button, when some member holds a transferable item), `lock_rarities` (with a Lock Capsule: toggles Lock / Unlock Rarities, re-prices `reroll`, stays on the screen; `context.lockRarities`), `check_team` (the "Check Team" button, always shown) |
| `party` (`sub` = PartyUiMode) | faint switch, item/TM/evo target, move PP target, … | `slot:s`, `slot:s/move:m`, `cancel`; on a switch-in screen after the Baton Pass move the label is "Pass Baton to X" (`data.baton`), else "Send Out X"; TM / evolution / form item screens carry `context.slotText` (Learned / Able / Not able, shown instead of HP as live); `rename:s` (rename_party / rename_more), `pause_evo:s` (pause_evo) last |
| `party` / `MODIFIER_TRANSFER` | after `transfer`, one pick per decision; `context.stage` = `from` → `item` → `qty` (stacks only) → `to` | `xfer_from:s` / `cancel` (Done, back to the rewards) / `xfer_mode` (Switch to Discard); `xfer_item:i`, `xfer_item:all`; `xfer_qty:n`; `xfer_to:t` (`context.slotText`: the live Able / Not able / "Able (n)" label per slot, blank on the giver); `back` undoes the last pick |
| `party` / `CHECK` | after `check_team`, one pick per decision; `context.stage` = `mon` → `options` → `swap` / `release` / `unsplice` / `rename` | `check_mon:s` / `cancel` (Done, back to the rewards); options in the game's order: `check_swap` (Swap; 2+ mons, not trapped), `check_evo` (Pause / Unpause Evolution; species that evolve), `check_unsplice` (fused), `check_release` (benched or not battle-allowed), `check_form:i` (Activate / Deactivate a form-change item: Mega stone, G-Max, …), `back` (Cancel), then `check_rename` (Rename; listed last so older logs keep their indexes, shown in live order after Swap); `check_swap:t`; `check_release_yes` / `_no`, `check_unsplice_yes` / `_no`; `check_rename_ok` (Rename, with the nickname in `step`'s `text`; `context.name` is the prefill) / `check_rename_cancel` |
| `party` / `DISCARD` | Manage Items toggled to Discard; `context.stage` = `from` → `item` → `qty` (stacks only) → `confirm` ("Are you sure you want to discard these items?") | `discard_from:s` / `cancel` (Done) / `xfer_mode` (Switch to Transfer); `discard_item:i`, `discard_item:all`; `discard_qty:n`; `discard_yes` / `discard_no` (back to the mon list); `back` |
| `learn_move` | level-up / TM with 4 moves known: "Should a move be forgotten?" | `forget:i` (Yes + that move), `keep` (No / back out of the move list) |
| `learn_move` / `stop_teaching` | after `keep`: "Stop trying to teach X?" | `stop` (Yes: not learned), `retry` (No: back to the question above) |
| `catch_full` | caught a mon with a full party | `release:slot`, `keep_party`; with `release_steps` live's Yes / No: `release_open` (Yes) / `keep_party` (No) |
| `party` / `RELEASE` | `release_steps`, after `release_open` | `slot:s` (release it; the caught mon takes its place), `cancel` (back to the Yes / No prompt, as live's promptRelease), then `rename:s` / `pause_evo:s` |
| `party` / `SPLICE` | DNA Splicers target; without `splice_steps` one pick | `splice:i+j`, `cancel`; with `splice_steps` `context.stage` = `from` → `into` (`context.from`): `splice_from:s` (Apply) / `cancel` (back to the rewards, Splicers still offered), then `splice:from+j` (Splice) / `back` (to the first pick); `rename:s` / `pause_evo:s`, then `unsplice:s` (splice_unsplice, fused members) last on both, and on the folded screen |
| `party` / `SPLICE` / `unsplice` | splice_unsplice, after `unsplice:s`: "Do you really want to unsplice X from Y? X will be lost." (`context.slot`, and `context.from` on the second pick) | `unsplice_yes` (unfuse) / `unsplice_no`; both back to the same splice screen and pick, as live |
| `biome` / `option` | biome choice, other yes/no prompts | `opt:i` (informational options like "check summary" are hidden) |

Typical legal-action counts (200 random runs): command 7.6 on average (2–12), reward 4.3, target 2.8,
faint switch 3.2, catch_full 7, learn_move 5, move-target party 11.7 (up to 23).

Transfers follow `PartyUiHandler` in `MODIFIER_TRANSFER` mode: items are indexed as the game's transfer
callback indexes them, quantity defaults to the full stack (`xfer_qty:n` lists max…1, as `<`/`>` cycle in
the game), "All" moves every item at full stacks, only mons that can take the item ("Able") are offered, and
after a transfer you stay on the transfer screen until Done, as in the game. Transfers are free and don't
use up the reward.

Tera, Lock Rarities and Discard follow the live handlers: Tera is offered when `CommandUiHandler.canTera()`
would show the button (Tera Orb held, `canTerastallize`, `playerTerasUsed` + a Tera already planned this turn by
the other mon < 1 per arena; it resets at the party heal / new arena as in the game). Lock Rarities calls the
phase's own `toggleRerollLock` path, so the locked cost is the game's `getRerollCost(true)`: the sum of
50/125/300/750/2000 per offered tier × ⌈wave/10⌉ × 2^rerolls (e.g. three commons on wave 1: ₽150 instead of
₽250), and locked rerolls keep the tiers. Discard calls `tryDiscardHeldItemModifier` with the picked quantity
("All" = every item at full stacks), as the game's confirm does. Obs gains `terasUsed`, `lockRarities`, and
`teraType` / `tera` per mon (`tera` for foes).

Check Team follows `PartyUiHandler` in CHECK mode during the reward phase: Swap uses the handler's
`swapPartyMembers` (only mons that `canSwitch`), Pause / Unpause Evolution flips `pauseEvolutions`, Unsplice
confirms then `unfuse()`s, Release confirms then removes the mon and its held items (a mon on the field is
refused, as live shows "You can't release a Pokémon that's in battle!"), and a form item toggle flips the
modifier's `active` and runs `triggerPokemonFormChange(item trigger, modal)`, so the Mega / G-Max change plays;
then, as live (pass 10), you are back in the same mon's option menu, not the team list: the handler returns without
`clearOptions` and the modal FormChangePhase's `revertMode` only repopulates the party slots. The decision has
`context.cursor` = `check_form:i` (the Play UI puts its cursor there) and the menu is not rebuilt, so the item's label
stays as shown before the toggle ("Deactivate X" after deactivating; `data.active` is the real state) until you
leave the menu. No log in `runs/` had chosen `check_form` before this change, so no replay changed. Rename follows `RenameFormUiHandler`: the Nickname field is prefilled with
the shown name, input is cut to 20 characters and trimmed, and the name is stored base64(UTF-8) in
`pokemon.nickname` as live (an empty name clears it); battle text and the party screen then show it. The typed
text travels in `step {index, text}` and is written to that `d` record as `text`, so resume replays it; a step
without `text` keeps the prefilled name. Summary and Pokédex are info only and not listed. Obs gains `nickname`
(only when set) and
`fused` and `evoPaused` per party mon.

**Deliberate sim-only deviation (kept, Gavin 2026-11-27): the release guard.** Release is not offered for the last
mon that can still battle. The live game has no such rule and lets you release every member, which leaves a run
that can't continue (random play did this and softlocked). This is the one place the sim's Check Team knowingly
differs from live; a browser adapter must not assume live enforces it. Logs written before the guard (f312cdf) that
release the last battle-ready mon no longer replay past that step.
In the Python action space (`rl/actions.py`, still 213 slots) `check_mon:s` / `check_swap:s` share the party-slot
group, the release / unsplice Yes / No share the discard Yes / No slots, and `check_team` plus the option menu
use the overflow slots; the observation encoder (2071 dims) sees the `CHECK` sub but not its stages.

Party switch options follow `PartyUiHandler` (SWITCH / FAINT_SWITCH / POST_BATTLE_SWITCH): a command-menu switch
from a mon holding a Baton (`SwitchEffectTransferModifier`) offers Send Out and, under it (`preferBatonPass` off,
the default), Pass Baton, which sends `Command.POKEMON` with baton so stat stages and the like carry over; after the
Baton Pass move the switch-in option is Pass Baton. The Play UI opens that option menu (Send Out / Pass Baton /
Cancel) when you pick a mon, as live. In `rl/actions.py` `baton:s` uses the overflow slots and
`check_rename_ok` / `_cancel` the Yes / No slots (still 213); the encoder does not see nicknames.

Summary (pass 8) and the Pokédex page (pass 9) are in the Play UI as info-only screens (no action, not logged).
Not exposed yet: the run-history screen (info only), and Rename from the other party
screens (battle switch, item targets). See "Browser parity" below.

`debug_give` (server only, `{items: [{name, count?, slot?, type?}]}` by `modifierTypes` key; `type` names a
generator's item such as `FORM_CHANGE_ITEM` + `"SABLENITE"`; `{name: "FUSE", slot, into}` splices two members;
`{name: "MOVE", slot, type: "BATON_PASS", into: i}` puts a move in move slot i; `{name: "HP", slot, count}` sets a
member's HP, 0 = fainted)
gives items on an
**unlogged** run (`reset` with `log: false`); it is refused on logged runs, so no log contains it. `ui-shots`
uses it to reach the Tera / Lock / Discard screens, since Tera Orbs and Lock Capsules are rare drops.

**Live-UI features and old logs.** Actions added after the first runs were logged are grouped as features
(`ALL_FEATURES` in `sim/env.ts`): `learn_confirm` (the stop-teaching confirm as its own decision),
`item_transfer`, `tera`, `lock_rarities`, `item_discard`, `real_capture`, `check_team`, `rename`, `pass_baton` and
`rename_party` (Rename on the battle switch, faint / post-battle switch and item-target party screens: `rename:s`
appended last, then a `party` decision with `context.stage` `rename` and `rename_ok` (step `text`) / `rename_cancel`,
back to the same screen; off in training like `rename`), `rename_more` (the same `rename:s` on the remaining live
screens with addCommonOptions: Revival Blessing, DNA Splicers, the transfer target list and the full-party catch
release, which the sim offers on the `catch_full` decision because it folds live's "Yes" + RELEASE party screen into
`release:s`) and `pause_evo` (Pause / Unpause Evolution, `pause_evo:s` with `data.paused`, for each member that can
evolve, on every screen above plus the command menu's switch screen: toggles `pauseEvolutions` like Check Team's
`check_evo` and stays on the same screen; a paused mon skips its EvolutionPhase), `release_steps` (pass 7: the
full-party catch as live, "Yes" / "No" then the RELEASE party screen with Cancel back to the prompt, instead of the
folded `release:s`) and `splice_steps` (pass 7: DNA Splicers as live, pick a mon and Apply, then pick the partner and
Splice, with Cancel / back at each step; the final id is still `splice:i+j`, so the RL slots 169–204 are unchanged) and
`splice_unsplice` (pass 8: live SPLICE mode's Unsplice for a fused member, after the common options on both picks and
the folded screen: `unsplice:s`, then a Yes / No confirm back to the same pick) and `live_cancel` (pass 11: Cancel wherever
live has it: `cancel` on every reward / shop target screen, back to the rewards with nothing used or paid; `cancel` on the
doubles target pick, back to the command menu, so a target pick with one option is asked too; `back` on the second
mon's command menu, back to the first; a transfer pick may be a mon or item nobody can take, and `back` on the target
pick drops it). Each feature only appends actions at the end of a
list, so a log keeps its indexes under the features it recorded. New runs use all of them and list them in the `start` record (`features`). A run whose
`start` has no `features` is replayed without them, so its old decision sequence is reproduced exactly; when
such a run is resumed, the server switches it to all features at that point and writes them into the `resume`
record, and later replays switch at the same step. (Before this, the "Stop trying to teach X?" confirm was
shown as a second `learn_move` decision whose `keep` answered No and asked again, so you could not decline a
move. The sim's settings helper never reached the game's settings object, so all runs so far used the game
defaults, which is also what the live game uses.)

**`real_capture` (Poké Ball shake checks).** Until 2026-11-24 every ball thrown in the sim caught the target
(14,939 of 14,939 throws in the RL runs). The cause was the game's own test framework, not the live game code
and not our env logic: its Phaser mock (`vendor/pokerogue/test/framework/game-wrapper.ts`) replaces
`scene.tweens.addCounter` with a stub that only calls `onComplete`. `AttemptCapturePhase` does its 3 shake checks
(1 on a critical capture) in the shake counter's `onRepeat`, and `onComplete` calls `catch()`, so the checks never
ran. With the `real_capture` feature the env's `addCounter` wrapper runs `onRepeat` `repeat` times (then
`onComplete` unless the phase called `stop()`), but only for the `AttemptCapturePhase` shake counter; everything
else in the game code, including the formula, critical captures, boss rules and the seeded `randBattleSeedInt`
calls, is the game's own. No vendor file was edited. Like the other features it is listed in `start.features`, so
logs without it replay with always-catch and new runs use the real checks.

Verification (`SIM_CAPTURE_AUDIT=1` writes `<out>/captures.jsonl` with each throw's inputs, the game's
`shakeProbability` / critical chance and the result; `.venv\Scripts\python scripts\capstats.py <file>` compares the
catch rate with the formula P = c/256·q + (1−c/256)·q³, q = shakeProbability/65536, P = 1 for a Master Ball or
modified rate ≥ 255). The two scripts live in `scripts/`. Policies `catch` (always throws when it can) and `catch_late` (throws 25% of the time, else
random, so more damaged / statused targets) exist for this. A fresh sim save has an empty dex, so the critical
chance is 0 (the live game needs > 100 species caught); `SIM_TEST_DEX_COUNT=900` fakes a full dex for checking the
critical path only. Never use it for logged data.

| check | throws | caught | formula | z |
|---|---|---|---|---|
| without `real_capture` (control), seeds 6000–6019 | 149 | 100.0% | 53.4% | +11.6 (the bug) |
| `catch`, seeds 6000–6149 | 1363 | 52.7% | 54.1% | −1.04 |
| `catch_late`, seeds 7000–7149 | 1191 | 55.5% | 57.3% | −1.31 |
| `catch_late`, fake dex 900 (crits), seeds 8000–8149 | 1098 | 64.6% | 61.4% | +2.28 |
| `catch`, fake dex 900 (crits), seeds 8500–8699 | 1793 | 56.5% | 56.8% | −0.22 |
| all four real-capture runs | 5445 | 56.95% | 57.12% | ≈ −0.3 |

By ball, HP and status bucket every cell is within |z| < 2.5 (Poké, Great, Ultra, Rogue; HP 100% / 50–99% / 20–49% /
< 20%; sleep, poison, paralysis, burn, freeze; bosses). The split of failures by shake (1st / 2nd / 3rd check)
matches the model too (`scripts\shakes.py`; χ² with 3 df: 1.8, 2.0, 6.1 and 0.7).
Old logs replay unchanged (728 runs on the current game pin, 81,508 decisions, 3,346 throws: 0 divergences, same
per-step obs/action hashes as the previous commit on a sample). The 200-seed random stress test with real captures:
200 wipes, 0 rejected actions, mean 7.63 waves cleared (random used to reach 9.21 partly because every throw
added a party member).

## Log format (`runs/<out>/endless_seed<N>_<policy>.jsonl`)

One JSON object per line, with the record type in `t`:

- `start`: seed, policy, gamePin, mode, team, maxWaves, turnLimit, battleStyle, withObs, features
- `d`: step, wave, turn, kind, sub, phase, `n` (legal count), `chosen` index, action id and label; `text` when the
  step carried one (Rename's nickname).
  With obs (the default) it also has `actions` (the full legal list), `context`, `prompt`, and `obs`. That is
  one complete (state, legal mask, action) training sample, about 5 KB.
- `rej`: the action from the previous `d` that the game refused
- `wave`: a new wave was reached (wave, party HP fraction, alive count, ms spent)
- `end`: cause (`wipe | max_waves | turn_limit:N | decision_limit:N | stalled:… | error:…`), wave,
  wavesCleared, decisions, forced, autoSteps, animSkips, rejected, bootSeconds, playSeconds
- `resume`: (server) a paused run was replayed and continued in a new session; `features` = the feature set
  from here on, `upgraded` = an older run was switched to it here

`summary.jsonl` in the same folder has one line per run with decisions/sec and waves/sec.

The observation includes everything a player can see: your party's full stats, moves, PP, and items, and
the enemy's species, level, HP fraction, status, types, boss segments, and stat stages. It leaves out hidden
info such as enemy moves, IVs, and exact HP.

## Human play (behavior-cloning data)

```powershell
npm run play          # = node scripts/serve.mjs   (add -- --open to open the browser)
```

It takes about 25 s to boot the game once, then prints:

```
[play] Play UI:  http://127.0.0.1:8765/
[play] JSON-lines API:  tcp 127.0.0.1:8766
```

Open the URL. Both ports are bound to 127.0.0.1 only. Press Ctrl+C to stop.

The play screen is a simplified copy of the real game, drawn with the game's own art (sprites, arenas, item
icons, UI windows and font from the pinned `pokerogue-assets` commit, served locally by the sim server; the
page makes no outside requests):

- **Battle scene:** the biome background and platforms, the enemy's animated front sprite at the top right and
  yours from the back at the bottom left (two of each in doubles). Info boxes show name, level, HP bar, status,
  types, stat changes, shiny ★, and boss bars. Yours also shows HP numbers and an EXP bar. Wave, biome and
  money are at the top right.
- **Battle text** plays one line at a time in the message box. Press Z/Enter or click to advance, or turn on
  **Auto text** (`A`) with Normal/Fast/Fastest speed. HP bars drain after the attack line, attackers lunge,
  and fainted mons drop out.
- **Command menu** like the game: Fight / Ball / Pokémon / Run. **Fight** shows your 4 moves with the type, category,
  PP, power and accuracy of the highlighted one. Move names are tinted by effectiveness against the visible foe, with
  an `x2` / `x0.5` hint, as the game's type hints do. Moves you can't use are greyed out. **Ball** lists your balls
  with counts. **Pokémon** opens the party screen. Doubles get a target picker that makes the chosen sprite blink.
- **Menus follow the pinned game's own handlers** (`src/ui/handlers`): same options, order, texts, start cursor, wrapping and
  Cancel. Texts come from `ui/locale-en.js`, item names and descriptions from the game itself (`visual.live`).
  `X`/`Esc`/controller B answers No on a yes/no question, closes an option menu, and leaves a party screen where live
  allows it (not on a faint switch or the biome choice).
- **Party screen:** the live slot layout (one or two active mons left, the rest right, Cancel at the bottom right). A mon opens its
  option menu; a pick the game refuses is still listed and answers with the game's message.
- **Reward screen:** Reroll / Manage Items / Check Team / Lock Rarities, the rewards, then the shop, with the live cursor
  movement. All items are listed, also ones you can't afford or use. There is no Skip button: Cancel asks "Are you sure
  you want to skip taking an item?". Cancel on an item's party screen returns here with nothing used.
- **Manage Items:** pick a mon, then an item (Left / Right sets how many) or All, then who gets it. The button under the
  active mon switches between Transfer and Discard; Discard asks Yes / No first.
- **Learn move:** "Should a move be forgotten and replaced with X?" Yes / No. Yes opens the move list (four
  moves, then the new one); `X` or the new move there, or No, leads to "Stop trying to teach X?" Yes / No,
  where No asks again, as in the game.
- **Biome choice and other prompts** use the game's option window.
- **Keys:** arrows move, `Z`/`Enter`/`Space` confirm, `X`/`Esc`/right-click go back, and `1`–`9` pick the nth option in the
  current menu. `Tab` lists *all* legal actions (a fallback that always reaches every action), `N` starts a new run
  and `R` opens Runs. The mouse works everywhere.
- Every selectable thing on screen is exactly one legal action from the server, sent as `step {index, expect}`. The
  UI never invents actions, so logged runs look the same as before. Sprites, icons and effectiveness hints come in a
  separate `visual` block that is never written to the log. It is computed with the game RNG saved and restored, and
  the API check confirms a run played with visuals replays identically without them.
- `text.html` (link in the header) is the old plain-text view of the same run, handy for debugging.

- **Controller (Gamepad API, UI only):** any standard-mapping gamepad works directly in the page, with no Steam
  Input needed (Xbox / XInput, which Steam Link streams as, the Backbone in a phone browser, most others). The layout
  follows live PokéRogue's default pad config (`vendor/pokerogue/src/configs/inputs/pad-xbox360.ts`):
  the **D-pad** or **left stick** moves the cursor (stick deadzone 0.5; a held direction repeats after 350 ms, then every
  110 ms), **A** confirms (like Z/Enter), **B** goes back / cancels (like X/Esc), **Start** opens the *all legal actions*
  list (like Tab) and **Select / Back** turns Auto text on or off (like the keyboard A). X, Y, LB, RB, LT and RT are
  live's cycling buttons (nature, Tera, form, shiny, gender, ability), which only exist on starter select, so they do
  nothing here. Every button calls the same functions as the matching key, so the steps sent and the recording are the
  same; keyboard and mouse keep working. While a controller was the last input, the footer shows controller prompts
  (✚ move, A confirm, B back, Start, Select) instead of key hints, and the Game Over "New run" hint shows A; a key press
  switches back to key hints. A small "controller" badge appears in the header while a pad is connected. Pads are polled
  with a timer rather than animation frames, so input keeps working when the window is not focused. `window.__padPollNow`
  is a test-only hook. Checked with `C:\Users\gavin\.PROJECT\Other\rl-gamepad\padcheck.mjs` (stubbed gamepad in
  headless Edge: battle command / move select / party / Cancel, shop, stick deadzone, held-direction repeat, an 18-step
  play-through whose logged records match the keyboard run apart from timing), screenshots in `runs/ui-shots-pad/`.

Runs, resume and review work as before:

- **New run** (`N`): enter a seed (leave it blank for a random one), then either keep the seeded random team
  (**Preview** shows it) or pick up to 6 starters yourself under the 15-point cap.
- **Runs** (`R`) lists `runs/human/`. **Resume** replays a paused run's logged choices with the same seed and team
  (deterministic, over 100 decisions/s) and keeps appending to the same file. **Review** shows every decision with
  its options.
- Each human run is logged to `runs/human/<runId>.jsonl` (for example `human-20261123-224744-seed777`), one record
  per decision, written immediately. The format is the same as the bot runs (obs + full legal list +
  chosen index), plus `thinkMs` (time from showing the decision to the click). `start`
  records the `runId`, the server `session`, and whether the team was chosen by hand. A later `resume` record marks
  where a new session picked up.
- Closing the page doesn't end the run: reload and it picks up again. Starting a new run leaves the old one
  paused and resumable.

`node scripts/ui-live-check.mjs --url http://127.0.0.1:8765/` is the check for the current menus (screenshots in `runs/ui-live/`).
The older `ui-shots` below presses fixed key sequences written for the menus before pass 11, so many of its shots no
longer land on the screen they are named after.

`node scripts/ui-shots.mjs` (with the server running) renders screenshots of the battle, fight menu, party,
reward, battle text and, when they come up, catch-with-full-party, item target, doubles and game-over screens,
then plays throwaway runs until it can show the learn-move flow (`8-*`) and Manage Items / transfer (`9-*`),
and on an unlogged run with `debug_give` the Tera button and Tera fight menu (`10-*`), Lock / Unlock Rarities
(`11-*`) and the Discard stages (`12-*`), and with a fixed team the Check Team screens (`13-*`: Mega stone toggle,
pause evolution, unsplice, swap, release confirm) and Rename plus the switch options (`14-*`: Send Out, Send Out /
Pass Baton with a Baton, Pass Baton after the move, the Rename input, the renamed team and battle), pass 5 (`15-*`: Rename from the battle switch menu, transfer Able / Not able, the
SWITCH-style "Will you switch?" prompt, a TM target screen when one comes up), pass 6 (`16-*`: Pause / Unpause
Evolution in the switch menu, Revival Blessing screen and menu, transfer target menu, DNA Splicers menu (follows
`runs/stress_pass5` seed 1017 to its Splicers offer; skipped if that log is missing); run with the pass-6 feature
list), pass 7 (`17-*`: the full-party catch Yes / No, the RELEASE party screen and its menu, and the two DNA Splicers
picks with their menus; run with the pass-7 feature list), pass 8 (`18-*`: Unsplice in the DNA Splicers option menu,
the Summary pages, the unsplice confirm and the screen after it; a debug fusion on the seed-1017 path), pass 9 (`19-*`:
the Pokédex page from Check Team's option menu, its Base Stats / Abilities / Level Moves / TM Moves / Biomes / Evolutions
lists, the Natures note and the empty Evolutions message), into `runs/ui-shots/`. It uses a throwaway headless Edge with its own temp profile and debug port 9339 (never 9222).

## Server API (for scripts and the future Python Gym env)

One process holds one game and runs any number of games one after another, so the vitest cold start is paid
once. For parallel RL, start N servers on different ports (`node scripts/serve.mjs --no-http --tcp-port 87xx`).

TCP JSON-lines: send one JSON object per line and get one back per line. An optional `id` is echoed back. The same
commands work as `POST /api` on the HTTP port.

| cmd | args | returns |
|---|---|---|
| `ping` | | session, gamePin, current runId |
| `starters` | | `[{id, name, cost}]`, cap |
| `preview` | `seed` | the seeded random team |
| `reset` | `seed?`, `team?` (species ids, ≤ 15 pts), `policy?` (default `agent`), `log?` (default on for `human`), `obs?` (default true), `maxWaves?`, `out?` (inside runs/), `features?` (live-UI feature list; default all; recorded in `start.features`) | first decision (+ `features` in effect) |
| `step` | `index`, `expect?` (action id, rejects stale clicks), `thinkMs?`, `text?` (Rename's nickname; logged) | next decision or `end` |
| `state` | | the current decision again |
| `dex` | `species`, `formIndex?` or `monId?` (a party mon of the current run: its form) | Pokédex page data for the Play UI: dex no., name, form, types, category, height / weight, growth rate, base stats, abilities / hidden / passive, level / egg / TM moves, biomes, prevolutions / evolutions / battle forms. Plain species data, not in the observation, not logged, no run state or RNG touched |
| `runs` / `review` / `resume` | `runId`, `policy?` | list, records without obs, replay-and-continue |
| `detach` / `abandon` / `shutdown` | | pause (resumable) / end with cause `abandoned` / stop |

A decision response looks like `{ok, runId, logFile, seed, team, decision: {step, kind, sub, phase, wave, turn,
prompt, context, actions, obs}, messages: [battle text since the last response], simMs}`. When the run is over,
`end` replaces `decision`. Over TCP an unlogged agent run with obs off goes at about 210 decisions/s (about
10 ms per round trip with obs).

`node scripts/api-check.mjs` checks a running server end to end: team validation, a logged run, stale-click rejection,
detach, resume by replay landing on the identical decision, review, an old-game-version run listed as such and
refused on resume, and an agent run to the end.

## Performance (BOREN-0: 12 threads, Node 24)

- A vitest cold start is about 20–25 s per process. After that, each boot (reset) takes about 0.1 s.
- Play speed on one process: about 210–235 decisions/s and 24–26 waves/s (random policy, obs on or off).
- 200 runs with `--parallel 6` finish in 80 s of wall time, about 185 decisions/s in total (14.8k decisions).
- A random policy wipes on average at wave 9 (mean 9.21 cleared, median 9, max 19). The 200-seed stress test (seeds
  1000–1199) ended in 200/200 wipes, with 0 stalls, 0 errors and 0 rejected actions, on both `e1a0c20` and `v1.12.2.8`.

## Notes

- **Starting money.** Runs start with ₽1000 like the real game. The game sets it in the starter-select screen's
  `startRun()`, which the harness bypasses by calling `initBattle` directly, so before commit 8669e60 every run
  started at ₽0 (logs from before then have money 0). Wild battles award no money in PokéRogue (only trainer battles
  push `MoneyRewardPhase`, and Endless has no trainers), so money only changes through shop spending, rerolls, and
  money items or moves (Amulet Coin, Pay Day, …). With the fix, random play buys about 10x more shop items.

## Python training side (BC / RL)

Everything Python lives in `rl/` and runs from the project venv `.venv` (gitignored). Setup, once:

```powershell
Setup-Python.bat                     # or: powershell -ExecutionPolicy Bypass -File scripts\setup_py.ps1
```

It makes `.venv` with Python 3.12 (py launcher), installs `torch==2.11.0+cu128` from the PyTorch CUDA 12.8
index plus `requirements.txt` (numpy, gymnasium), and checks the GPU (RTX 2070 SUPER: CUDA available, ~6.7 TFLOP/s
fp32 matmul). System Pythons are untouched.

Commands (from the repo root; `py` = `.venv\Scripts\python`):

```powershell
.venv\Scripts\python -m rl.bc                          # BC on runs/human, then eval 20 seeds: BC greedy / BC sampled / random
.venv\Scripts\python -m rl.bc --epochs 60 --eval-episodes 0   # train only
.venv\Scripts\python -m rl.evaluate --model runs\models\bc-<ts>.pt --sample --episodes 50
.venv\Scripts\python -m rl.evaluate --random --episodes 50
.venv\Scripts\python -m rl.throughput --servers 6 --seconds 60
.venv\Scripts\python -m rl.servers --n 6               # keep 6 servers up (8800-8805) until Ctrl+C; pass --ports 8800,...,8805 to the others
.venv\Scripts\python -m rl.trace_check 60               # determinism check: same seeds give the same decisions fresh and after 60 runs
```

Each command that needs the sim starts its own headless servers, one per env (`node scripts/serve.mjs --no-http
--tcp-port P`; env k uses ports 8800+50k…; 8765/8766 are always refused, so Play.bat keeps working alongside) and
stops them on exit (`shutdown`, then `taskkill /T` as a fallback). Server consoles go to `runs/_servers/serve-<port>.log`.
A cold start is ~25 s for one server and ~50 s for 6 at once. `--servers N` sets how many.

**Long-lived servers.** The game's test mocks leak: `MockSprite.destroy()` leaves the wrapper in its container
(`scene.field`, which `Pokemon.isOnField()` scans with `indexOf`) and every Phaser sprite's `anims` 'remove'
listener piles up (eventemitter3 rebuilds that array on every destroy), so a server used to fall from ~120 to
~13 decisions/s after ~130 runs. `housekeep(scene)` in `sim/env.ts` (run before each reset and at each new wave)
drops only provably dead objects, the never-fired listeners, destroyed infinite timers and the write-only
`MockTextureManager.list`; one server now holds ~120 decisions/s over 150 runs with identical decisions
(`rl.trace_check 150`, and old logs replay identically). Each `reset` also restores `VariableHealAttr.healRatio` on the shared `allMoves` attrs (Morning Sun / Synthesis / Moonlight / Shore Up, etc.). A prior run that used those moves used to leak the last heal ratio into the next run's AI scores, so e.g. `runs/stress_pass4` seed 1087 then seed 1101 on one server diverged at 1101's step-59 catch; that pair (and 1101 afterwards) now replay exactly. `node scripts/same-server-replay.mjs <tcp-port>` is the regression. Isolated replay batches are still useful to avoid heap-OOM on very long sessions. Recycling stays on as a safety net (memory still creeps
slowly): each env replaces its server every `--recycle-every` episodes (default 40): it starts a spare in the background
and switches at the next reset once the spare is ready (`servers.RecyclingServer`). `--recycle-every 0` turns this
off; servers started with `python -m rl.servers` and used via `--ports` are not recycled.

| Module | What |
|---|---|
| `rl/client.py` | `SimClient(port)`: TCP JSON-lines client (`reset`, `step(index, expect)`, `call(cmd, ...)`). |
| `rl/servers.py` | `SimServer`, `RecyclingServer` (per-env, recycled), `ServerPool(n)` / `python -m rl.servers`. |
| `rl/actions.py` | Fixed masked action space (`N_ACTIONS = 213`) and `ActionMapper`; the slot table is in the module docstring. |
| `rl/encode.py` | `ENCODER.encode(decision) -> float32[2071]`, identical for live server decisions and logged `d` records. |
| `rl/env.py` | `PokeRogueEnv` (Gymnasium), `RewardConfig`, `make_vec_env(ports)` (AsyncVectorEnv, one worker per server). |
| `rl/data.py` | BC loader: run logs -> (obs, mask, chosen slot). |
| `rl/policy.py` | `MaskedPolicy` (MLP 2x256 + LayerNorm, masked logits, spare value head for PPO), save / load. |
| `rl/bc.py`, `rl/evaluate.py`, `rl/throughput.py` | CLIs above. Models go to `runs/models/` with an `.eval.json` next to them. |

**Agent runs are unlogged.** The env resets with `policy: "agent", log: false, visual: false`, so training and
evaluation write nothing under `runs/` (in particular nothing in `runs/human/`).

**Action space.** `Discrete(213)` with a mask. Every legal action id maps to one fixed slot; slots are shared
between decision kinds where it is the same kind of button (the decision kind is in the observation):
moves 0–3, Tera + move 4–7 (8 Tera Struggle, 9 Struggle), party slot 0–5 → 10–15 (switch / send out / item or TM
target / release / transfer from+to / discard from), balls 16–20, run 21, targets 22–26, reward cards 27–34, shop
35–44, reroll / skip / Manage Items / Lock Rarities 45–48, party move targets 49–72, forget / keep / stop / retry /
keep party 73–80, options 81–88, item picks 89–105, quantities 106–115, transfer-mode / back / cancel-done /
discard yes / no 116–120, Memory Mushroom relearn 121–168, splices 169–204, overflow 205–212 (unknown, out of range
or colliding ids, in list order; counted in `ActionMapper.stats`, never hit so far). A slot outside the mask raises
(`invalid_action="random"` picks a random legal slot instead).

**Observation.** `Dict(obs=float32[2071], action_mask=int8[213])`, built only from the sim's observation, which
is limited to what the live UI shows. Global block: wave (and boss / x50 flags), turn, double, money, battle type,
biome, weather, terrain, ball counts, global items (hashed bag), Tera used, Lock Rarities, decision kind / sub /
transfer stage, acting mon, the move being learned or targeted (type, category, power, accuracy, effectiveness vs
each foe), legal-action count. Party: 6 × (level, HP %, max HP, status, types, stats, stat stages, on field,
fainted, Tera, Tera type, held items (hashed), worst incoming multiplier from each foe's visible types, 4 moves ×
(type, category, power, accuracy, PP, effectiveness vs each foe, STAB, out of PP)). Foes: 2 × (level, HP fraction,
status, types, boss, segments, stat stages, shiny, Tera). Reward / shop cards: 18 × (tier, item type (hashed),
price vs money). Effectiveness uses the standard type chart on visible types, like the game's move tint hints.

**Rewards** are computed in Python (`RewardConfig`, pass `reward={...}` to the env): `per_wave` (1.0 per wave
cleared), `boss_bonus` (extra per boss wave), `wipe_penalty`, `hp_delta` (× change in total party HP fraction),
`step_cost`, `truncation_value`, `limit_penalty` (subtracted when a run is cut by a limit other than `max_waves`); the env's `max_wave_decisions` cuts a run after that many decisions in one wave. A wipe is `terminated`; sim limits (turn limit, per-wave decision cap,
`max_waves`) and the env's own `max_decisions` / `max_episode_seconds` are `truncated` (`info["end"]` has the cause).

**Seeds.** In a vector env of n, `reset(seed=S)` makes env k play sim seeds S+k, S+k+n, …, so evaluation over
seeds S…S+N-1 is the same set for every policy.

### Throughput (BOREN-0, random policy, obs on, AsyncVectorEnv)

| setup | decisions/s |
|---|---|
| 1 fresh server, sync, first 30 s | 115 |
| 3 / 6 / 10 fresh servers, first 25–60 s | 181 / 251 / 278 |
| 6 servers, 6 min sustained, recycling every 40 episodes | 167 (83–241 per minute) |
| 6 servers, 6 min sustained, no recycling | 116 (256 in the first minute, 66 in the sixth) |

Scaling is limited by the sim processes (each ~1 GB RAM and CPU-heavy; `run.mjs --parallel 6` is likewise ~185/s
total), and a vector step waits for the slowest env, so long auto-advance steps and spare-server warm-ups stall the
batch. 6–8 servers is the sweet spot on 12 threads. (The sustained rows were measured before the
housekeeping fix above.)

### First BC smoke (2026-11-24, 1 human run = 125 decisions)

40 epochs in 0.5 s on the GPU: train accuracy 0.93, held-out accuracy 0.72 on 18 decisions (chance 0.17). Played on
seeds 9000-9019 (waves cleared): BC argmax mean 4.5 (8 of 20 runs stuck in a reward-screen loop until the sim
per-wave decision cap), BC sampled 6.0, random 8.0 on this run (9.15 on an earlier run with the same seeds; ~9.2
over 200 seeds). One run is far too little data; this only shows the pipeline works end to end.

### Self-play PPO (`rl/ppo.py`)

```powershell
Train.bat                                              # = .venv\Scripts\python -m rl.ppo (new run, 6 envs, runs until stopped)
Train.bat --resume runs\models\ppo-<ts>\latest.pt       # continue (model, optimizer, counters)
Stop-Train.bat                                         # ask every running trainer to stop (saves latest.pt, closes its servers)
.venv\Scripts\python -m rl.ppo --init-bc runs\models\bc-<ts>.pt --bc-coef 0.05   # start from BC, keep a BC aux loss on runs/human
.venv\Scripts\python -m rl.evaluate --model runs\models\ppo-<ts>\best.pt --sample --episodes 50   # checkpoints load like BC models
```

- **Features in training:** training and eval envs (`rl.env.PokeRogueEnv`, so `rl.ppo`, `rl.evaluate`, `rl.bc`
  eval, `rl.action_stats`, `rl.throughput`) ask the server for every live-UI feature except `check_team`, `rename`, `rename_party`,
  `rename_more`, `pause_evo`, `release_steps`, `splice_steps`, `splice_unsplice` and `live_cancel` (`TRAIN_EXCLUDED_FEATURES`; Gavin 2026-11-27): Check Team made bots waste moves and
  release mons, and bots can't type a name. `pause_evo` (pass 6) is left out like Check Team's own Pause Evolution
  until Gavin decides otherwise (it is a real choice, but a free toggle a random / early policy can loop on).
  `release_steps` and `splice_steps` (pass 7) are left out because the folded `release:s` / `splice:i+j` picks reach
  the same outcomes in one step, with no Cancel loop to wander in, and keep those decisions' meaning for trained models.
  `splice_unsplice` (pass 8) is left out like Check Team's Unsplice (an optional undo that only throws a fusion away). `pass_baton` stays on (a real battle choice). `train.log` prints the resolved list (`[sim] features: ...`);
  `--exclude-features none` turns everything on, or give another comma list. Play.bat / human recording keeps all
  features. The 213-slot action layout and 2071-dim observation are unchanged.
- **Model:** `MaskedPolicy` (2×256 MLP + LayerNorm, dropout 0) with its policy head over the 213 slots and its value
  head; orthogonal init with a 0.01-gain policy head, so the untrained policy is ~uniform over legal actions (= random).
- **Algorithm:** clipped PPO with invalid-action masking (log-probs and entropy over legal slots only), GAE,
  per-minibatch advantage normalisation, clipped value loss, grad-norm clip, early stop on approx-KL. Gymnasium's
  next-step autoreset makes the step after an episode end a dummy (its action is ignored); those are dropped from the
  loss and GAE. A wipe does not bootstrap; a run cut by a limit bootstraps with its last state's value.
- **Defaults:** 6 envs × 256 steps = 1536 decisions per update, 4 epochs, minibatch 512, Adam lr 2.5e-4, γ 0.997,
  λ 0.95, clip 0.2, entropy 0.01, value 0.5, max grad norm 0.5, target KL 0.03.
- **Reward (defaults here, all flags):** `--per-wave 1` per wave cleared; `--boss-bonus 3` per boss wave (every 10th)
  and `--major-boss-bonus 10` more per multiple of 50; `--exp-per-level 0.5` per party level gained (capped at
  `--exp-step-cap 1.5` per step); `--win-bonus 0.5` per foe for a battle won by KO; `--hp-keep 0.5` × party HP kept
  over that battle (end / start, ≤ 1); `--faint-penalty 0.3` per own faint; `--catch-bonus 0`; `--step-cost 0.001`;
  `--limit-penalty 2` for a run cut by a limit (sim turn / decision / stall limits, the env's time cap, or
  `--max-wave-decisions 300`, i.e. a menu loop). A battle counts as fled when the last battle command was Run, caught
  when it was a ball, else won; fled and caught battles get only the +1 per wave, so fleeing is never the cheap way
  to bank the HP / KO terms.
  The first version (waves only) learned to flee ~67% of battle commands and throw balls ~30% (bosses get caught),
  fighting 2%: mean 32 waves on 9000-9049 but a hard wall at wave 50. This shaping is the fix being tried.
- **EXP:** the sim's observation has each mon's level but not its EXP bar (the live party summary shows it), so the
  EXP term uses level-ups of mons already in the party as a proxy. Exposing EXP progress would need a sim change.
- **Logs per episode:** `episodes.csv` has every reward component (`r_wave`, `r_boss`, `r_exp`, `r_win`, `r_hp_keep`,
  `r_faint`, `r_step`, `r_limit`, ...) and counters (`n_cmd`, `n_run`, `n_fight`, `n_ball`, `n_switch`, `n_won`,
  `n_fled`, `n_caught`, `n_levels`); `metrics.csv` / `train.log` show run% and fight% of battle commands per update;
  `eval.csv` has `pass50` (held-out runs that cleared wave 50).
- **After a reward change:** `--init <ckpt> --reset-value --value-warmup 5` starts from a model, resets its value head
  and fits it for 5 updates with the policy frozen.
- `python -m rl.action_stats <ckpt> 10` plays 10 held-out seeds on its own server (ports 9300+) and prints the picks
  per decision kind and Run% / Fight% / Ball% / Switch% of battle commands.
- **Seeds:** training plays seeds 110000+ (a new block of 10000 after every eval reset); evaluation uses the fixed
  held-out seeds 9000–9049, which training never sees.
- **Eval:** at the start, random and the untrained policy on 9000–9049; then every `--eval-every 30` updates the
  current policy, sampled (`--eval-modes sample,greedy` adds argmax). The best sampled mean is saved as `best.pt`.
- **Outputs:** `runs/train/<ts>/` has `train.log` (one line per update), `metrics.csv` (losses, entropy, KL,
  explained variance, decisions/s, training episodes' waves), `eval.csv`, `episodes.csv` (every training episode),
  `config.json`, `pid.txt`; `finished` appears when it exits. Checkpoints: `runs/models/ppo-<ts>/ckpt-<update>.pt`
  every 10 updates, `latest.pt` every update, `best.pt`.
- **Stopping:** `Stop-Train.bat` writes `runs/train/<ts>/STOP`; the trainer stops after the current update. Hard stop
  if it hangs: `taskkill /T /F /PID <pid from pid.txt>` (the `/T` also ends its env workers and sim servers).
  A sim crash restarts the envs (up to `--max-restarts 20`) and carries on from the in-memory model.

## Browser parity (for a future pokerogue.net adapter)

The goal is that a policy trained here can later drive the real browser game through an adapter. The action set
should therefore become exactly the live UI's. Gaps on `v1.12.2.8`, with rough effort to add each to the env, the
log format and the play UI (not implemented yet; Tera, Lock Rarities, item Discard, Check Team, Rename in Check
Team and the Send Out / Pass Baton options, Rename on every party screen that has it, Pause Evolution on the
switch / item-target / Revival Blessing / splice / transfer / release screens, splice and full-party release as live
steps, Unsplice on the splice screen, a UI-only Summary and Pokédex page, Able / Not able labels and the fixed
live-default settings profile are done):

| Gap | What the live game has | Effort |
|---|---|---|
| Pokédex page: account parts | Pass 9 added the page (UI only, from the server's `dex` command, in the party and Check Team option menus after Summary / Swap as live). Not modelled: what comes from the live account (caught / unlocked colouring of abilities, egg moves and evolutions, the unlocked Natures list, Ribbons; those two options show a note), the sprite, shiny / form / gender cycling and candy upgrades | needs account data; the sim has none (same limit as starter select) |
| Release message RNG | Live `doRelease` picks its goodbye line with `randInt(128)`, one RNG call the sim's release skips (both folded and `release_steps`) | tiny, but shifts the RNG of later turns, so it would change replays of runs with a release; waits on Gavin |
| Summary: Swap Move / Forget Move | Live's Summary can reorder a mon's moves, and forget one during the reward phase. Not in the sim: it would need new action slots, and move order is what `move:i` means | waits on Gavin |
| Cancelling an evolution | Live's B during the evolution animation stops it; the sim always completes it (Pause Evolution works) | small, one more yes/no per evolution |
| Overflow room | Command menu with Baton + Rename + Pause Evolution can list up to 17 extra ids against 8 overflow slots (205-212); extras are dropped from the RL mask. Training has Rename / Pause off, so this only touches BC from human (all-feature) logs, where `rl.data` skips a chosen action that has no slot. 200-seed random stress with all features (pass 7, `runs/stress_pass7`): 4.9k of 62.5k chosen actions unmapped, all `pause_evo` (80 of them on the new RELEASE screen); the new `release_open` / `splice_from` / RELEASE `slot` / `cancel` ids always map. Training feature set (60 random episodes): 0 legal actions without a slot. Pass 8 (`runs/stress_pass8`): the same 4.9k of 62.5k (random play never opened Splicers with a fused member); `unsplice:s` also uses the overflow, so on a splice screen with Rename + Pause Evolution it is dropped first (e.g. 5 Rename + 4 Pause + 1 Unsplice = 10 ids for 8 slots); with only splice_unsplice on it fits | needs a layout decision (not changed) |
| Starter select | Real starter screen with the account's unlocks: ability, nature, form, gender, shiny/variant, passive, egg moves, candy cost reductions | ~1–2 days to model starter config; the live account decides what is legal |
| Browser adapter itself | Read on-screen state and press keys with animation timing | separate project, ~3–5 days |

Everything already exposed (moves, switches, balls, run, targets, rewards, shop, reroll, skip, party targets,
learn/forget and stop-teaching, held-item transfer and discard, Tera, Lock Rarities, Check Team (swap,
evolution pause, unsplice, release, form items, Rename), Send Out / Pass Baton, Rename and Pause Evolution on the
other party screens, release (folded or as live's Yes + RELEASE screen), two-step splice with Cancel, biome / yes-no options) maps to live UI input.
