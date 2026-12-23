/**
 * EndlessEnv: one headless PokeRogue ENDLESS run with a legal-action decision API.
 *
 *   const env = new EndlessEnv(phaserGame, realRand, opts);
 *   let d = await env.reset();                       // Decision | EndInfo
 *   while (isDecision(d)) d = await env.step(policy(d)); // pass an index into d.actions
 *
 * The game is stepped phase by phase (the game test harness's PhaseInterceptor stops the phase
 * manager from auto-starting phases; we start each one ourselves). Between phases we pump the
 * mocked Phaser clock directly and yield with setImmediate, so there is no fixed sleep anywhere.
 *
 * A Decision is any point where the real game would wait for a player choice that matters:
 *   command  - fight (move i) / switch (slot) / ball (type) / run, per active mon
 *   target   - target choice for a single-target move in a double battle
 *   reward   - post-wave reward screen: take reward i, buy shop item k, reroll, skip
 *   party    - pick a party member (faint switch, item / TM / berry target, move for PP items,
 *              held-item transfer from the reward screen (sub MODIFIER_TRANSFER, context.stage),
 *              memory mushroom move, splice pair, release on full party, revival blessing)
 *   learn_move - mon with 4 moves wants a new one: forget move i, or don't learn; then (sub
 *              "stop_teaching", live default) "Stop trying to teach X?": stop, or go back and pick again
 *   biome    - choose next biome (only when a Map lets you)
 *   catch_full - caught a mon with 6 in party: release slot s to keep it, or don't keep it
 *   option   - any other in-game option / confirm menu
 * Purely cosmetic prompts (text boxes, single-option menus) are auto-advanced and counted as
 * "auto" steps. Decisions with exactly one legal action are applied automatically ("forced").
 * No hand-written play heuristics live here: only the game's own legality rules.
 */
import type { BattleScene } from "#app/battle-scene";
import { getGameMode } from "#app/game-mode";
import { getPokemonNameWithAffix } from "#app/messages";
import { globalScene } from "#app/global-scene";
import { speciesDataRegistry } from "#app/global-species-data-registry";
import { BattleScene as BattleSceneClass } from "#app/battle-scene";
import * as BattleAnims from "#data/battle-anims";
import { allMoves, modifierTypes } from "#data/data-lists";
import { SpeciesFormChangeItemTrigger } from "#data/form-change-triggers";
import { Gender } from "#data/gender";
import { FormChangeItem } from "#enums/form-change-item";
import { BattleStyle } from "#enums/battle-style";
import { BattleType } from "#enums/battle-type";
import { BiomeId } from "#enums/biome-id";
import { Button } from "#enums/buttons";
import { Command } from "#enums/command";
import { GameModes } from "#enums/game-modes";
import { MoveId } from "#enums/move-id";
import { PartyUiMode } from "#enums/party-ui-mode";
import { PokeballType } from "#enums/pokeball";
import { PokemonType } from "#enums/pokemon-type";
import type { SpeciesId } from "#enums/species-id";
import { UiMode } from "#enums/ui-mode";
import { PlayerPokemon } from "#field/pokemon";
import { MAX_TERAS_PER_ARENA } from "#app/constants";
import { HealShopCostModifier, LockModifierTiersModifier, PokemonHeldItemModifier } from "#modifiers/modifier";
import { canTerastallize } from "#utils/pokemon-utils";
import {
  FusePokemonModifierType,
  getPlayerShopModifierTypeOptionsForWave,
  PokemonModifierType,
  PokemonMoveModifierType,
} from "#modifiers/modifier-type";
import { LearnMovePhase } from "#phases/learn-move-phase";
import { SelectStarterPhase } from "#phases/select-starter-phase";
import { GameManager } from "#test/framework/game-manager";
import { settings as gameSettings } from "#app/global-settings-manager";
import { EggSkipPreference } from "#enums/egg-skip-preference";
import { PromptHandler } from "#test/helpers/prompt-handler";
import type { StarterSpeciesId } from "#types/starter-species-id";
import { BattleInfo } from "#ui/battle-info";
import { SHOP_OPTIONS_ROW_LIMIT } from "#ui/modifier-select-ui-handler";
import { PartyOption } from "#ui/party-ui-handler";
import { getStarterMoves } from "#ui/starter-select-ui-utils";
import { NumberHolder } from "#utils/common";
import Phaser from "phaser";
import { vi } from "vitest";
import { enumName, type Observation, observe } from "./obs.ts";
import { seeded } from "./rng.ts";
import { drawTeam, fixedTeam, type Team } from "./team.ts";
import i18next from "i18next";

export type DecisionKind = "command" | "target" | "reward" | "party" | "learn_move" | "forget_move" | "catch_full" | "biome" | "option";

export interface LegalAction {
  id: string; // stable machine id, e.g. "move:2", "switch:4", "reward:1", "shop:3", "skip"
  label: string; // human-readable
  data?: Record<string, unknown>;
}

export interface Decision {
  step: number;
  kind: DecisionKind;
  sub?: string; // e.g. party mode, option phase
  phase: string;
  wave: number;
  turn: number;
  prompt?: string;
  context?: Record<string, unknown>;
  actions: LegalAction[];
  obs?: Observation;
}

export interface EndInfo {
  done: true;
  cause: string; // wipe | max_waves | turn_limit | stalled:... | error:...
  wave: number; // wave the run ended on
  wavesCleared: number;
  decisions: number;
  forced: number;
  autoSteps: number;
  animSkips: number;
  rejected: number;
  bootSeconds: number;
  playSeconds: number;
}

/** RenameFormUiHandler submit: cut to the input's 20 chars, trim, store base64(UTF-8) (empty clears the nickname). */
function setNickname(q: PlayerPokemon, raw: string): void {
  const text = raw.slice(0, 20).trim();
  q.nickname = btoa(unescape(encodeURIComponent(text)));
  try {
    q.updateInfo();
  } catch {
    /* UI only */
  }
}

/** The name the party screen shows: the nickname if one is set (as Pokemon.getNameToRender without illusion). */
function monName(q: PlayerPokemon): string {
  try {
    return q.nickname ? q.getNameToRender({ useIllusion: false }) : q.name;
  } catch {
    return q.name;
  }
}

/**
 * Fixed settings profile (README "Settings profile"). Every setting that changes which prompts / choices appear
 * is pinned to the live game's default (default-settings.ts at the pin); battleStyle comes from the run (default
 * SWITCH = live default; runs record it in start.battleStyle). These equal what every earlier run already used, so
 * replays are unchanged; pinning them guards against drift. Timing / cosmetic settings stay at the test
 * framework's values (documented exceptions, no effect on decisions).
 */
export const SETTINGS_PROFILE = {
  id: "live-defaults-v1",
  general: {
    levelMoveConfirmation: true,
    preferBatonPass: false,
    hideIvScanner: false,
    enableRetries: false,
    eggSkipPreference: EggSkipPreference.ASK,
    skipSeenDialogues: false,
    battleCursorMemory: false,
    manualMessageClear: false,
  },
} as const;

function applySettingsProfile(): void {
  for (const [k, v] of Object.entries(SETTINGS_PROFILE.general)) {
    (gameSettings as any).update("general", k, v);
    if ((gameSettings as any).general?.[k] !== v) {
      throw new Error(`settings profile: general.${k} did not take (${(gameSettings as any).general?.[k]} != ${v})`);
    }
  }
}

/** Item-target party modes whose live option menu has Rename (addCommonOptions). */
const RENAME_MODES = new Set<PartyUiMode>([PartyUiMode.MODIFIER, PartyUiMode.EVOLUTION_ITEM_MODIFIER, PartyUiMode.FORM_CHANGE_ITEM_MODIFIER, PartyUiMode.TM_MODIFIER]);
/** The other party modes with addCommonOptions that this driver opens (rename_more). */
const RENAME_MORE_MODES = new Set<PartyUiMode>([PartyUiMode.REVIVAL_BLESSING, PartyUiMode.SPLICE]);

/** PartyUiHandler.addCommonOptions shows Pause / Unpause Evolution only for a mon (or its fusion) that can evolve. */
function canEvolve(q: PlayerPokemon): boolean {
  return speciesDataRegistry.hasEvolutions(q.species.speciesId) || (q.isFusion() && !!q.fusionSpecies && speciesDataRegistry.hasEvolutions(q.fusionSpecies.speciesId));
}

export const isDecision = (x: Decision | EndInfo): x is Decision => !(x as EndInfo).done;

/**
 * Live-UI features added after the first runs were logged. A run's start record lists the ones it
 * was played with (`features`); a record without the field is an older run, replayed with none so
 * its decision sequence is reproduced exactly.
 *   learn_confirm - the live "Stop trying to teach X?" confirm after declining a move (game setting
 *                   levelMoveConfirmation, on by default in the live game)
 *   item_transfer - the reward screen's Transfer button (move held items between party members)
 *   tera          - the command menu's Tera button (with a Tera Orb): `tera:i` = terastallize + move i
 *   lock_rarities - the reward screen's Lock Rarities toggle (with a Lock Capsule)
 *   item_discard  - Manage Items toggled to Discard (pick mon, item, quantity, confirm)
 *   real_capture  - Poke Ball shake checks run as in the live game. The test framework's tween mock makes
 *                   `addCounter` call only onComplete, so AttemptCapturePhase's shake counter never fired its
 *                   onRepeat checks and every throw caught. With this on, that counter (capture phase only)
 *                   fires onRepeat `repeat` times like Phaser, honours stop() (failCatch) and only then
 *                   onComplete (catch). Same battle-seed RNG calls, in the same order, as live.
 *   check_team    - the reward screen's Check Team button (party CHECK mode): swap order, pause /
 *                   unpause evolution, unsplice, release, form-change item toggles (Mega / G-Max ...)
 *   rename        - Check Team's Rename option: nickname input (Rename / Cancel). The typed name goes in
 *                   step's `text` (logged with the decision); without it the prefilled current name is kept.
 *   pass_baton    - party switch screen options as live: a command-menu switch from a mon holding a Baton
 *                   adds "Pass Baton" (`baton:s`) under "Send Out" (`switch:s`); labels say Send Out / Pass Baton
 *   rename_party  - Rename on the other party screens that have it live (addCommonOptions): the battle switch
 *                   screen (command menu Pokémon), faint / post-battle switch, and the item-target screens
 *                   (MODIFIER, EVOLUTION_ITEM_MODIFIER, FORM_CHANGE_ITEM_MODIFIER, TM_MODIFIER): `rename:s` appended
 *                   last, then a rename stage (`rename_ok` with step `text` / `rename_cancel`) back to that screen
 *   rename_more   - Rename on the remaining live party screens with addCommonOptions: Revival Blessing, DNA Splicers,
 *                   the full-party catch release screen (on the catch_full decision; live: after "Yes", in the
 *                   RELEASE party screen), the RELEASE party screen and the transfer target list: `rename:s` appended
 *   pause_evo     - Pause / Unpause Evolution (addCommonOptions, members that can evolve) on every screen that has
 *                   Rename above (command menu switch, faint / post-battle switch, item targets, TM, Revival Blessing,
 *                   splice, release, transfer target): `pause_evo:s` appended last; toggles pauseEvolutions like
 *                   PartyUiHandler.processUnpauseEvolutionOption and stays on the same screen
 *   release_steps - full-party catch as live: the catch_full prompt is Yes (`release_open`) / No (`keep_party`); Yes
 *                   opens the RELEASE party screen (`slot:s` releases at once, as live RELEASE mode has no confirm;
 *                   `cancel` goes back to the prompt), which carries the rename_more / pause_evo options. Without
 *                   it the prompt folds Yes + pick into `release:s`
 *   splice_steps  - DNA Splicers as live: pick the first mon (`splice_from:s`, Apply), then the partner
 *                   (`splice:i+j`, Splice) or `back` to the first pick; `cancel` on the first pick leaves the item.
 *                   Without it the screen folds both picks into `splice:i+j` (and has no Cancel)
 *   splice_unsplice - Unsplice on the DNA Splicers party screen, as live (PartyUiHandler SPLICE mode adds UNSPLICE
 *                   after the common options for a fused member, on both picks): `unsplice:s` appended last, then a
 *                   confirm (`context.stage` `unsplice`: `unsplice_yes` unfuses, `unsplice_no`), both back to the
 *                   same splice screen and pick (processUnspliceOption)
 *   live_cancel   - Cancel wherever the live game has it, on the existing `cancel` / `back` ids: `cancel` appended last on
 *                   every party screen opened by an item (MODIFIER, EVOLUTION_ITEM, FORM_CHANGE_ITEM, TM, MOVE, REMEMBER_MOVE,
 *                   folded SPLICE) and SELECT, returning to the reward screen with nothing used or paid
 *                   (SelectModifierPhase.resetModifierSelect); `cancel` on the target menu (back to the command menu, and
 *                   "all targets" asks for its confirm); `back` on the second mon's command menu in a double battle (back to
 *                   the first mon, CommandPhase.cancel). FAINT_SWITCH and REVIVAL_BLESSING stay without one, as live
 *                   (PartyUiHandler.allowCancel). Transfer mode also lists every mon / item that live lets you pick, and
 *                   backing out of the target pick drops the item pick (clearTransfer)
 */
export const ALL_FEATURES = ["learn_confirm", "item_transfer", "tera", "lock_rarities", "item_discard", "real_capture", "check_team", "rename", "pass_baton", "rename_party", "rename_more", "pause_evo", "release_steps", "splice_steps", "splice_unsplice", "live_cancel"] as const;
export type Feature = (typeof ALL_FEATURES)[number];

export interface EnvOptions {
  /** live-UI features to enable (default: all of ALL_FEATURES); pass [] to replay a pre-feature run */
  features?: readonly string[];
  seed: string;
  maxWaves: number | null;
  team: number[] | null; // fixed species list (debug); null = seeded random team under the cap
  pointCap: number;
  withObs: boolean;
  turnLimit: number; // per-wave turn cap (stops random play from looping forever)
  battleStyle: "set" | "switch";
  stallMs: number;
  maxDecisionsPerWave: number; // safety cap against decision loops
  onWave?: (info: { wave: number; prev: number; partyHpFrac: number; alive: number; ms: number }) => void;
}

interface Pending {
  decision: Decision;
  apply: (() => boolean)[];
  phase: object;
}

type AnyHandler = Record<string, any>;

const MESSAGE_LIKE = new Set<UiMode>([
  UiMode.MESSAGE,
  UiMode.EVOLUTION_SCENE,
  UiMode.EGG_HATCH_SCENE,
  UiMode.EGG_HATCH_SUMMARY,
]);
const CLOSE_IF_STUCK = new Set<UiMode>([UiMode.SUMMARY, UiMode.MENU, UiMode.BALL, UiMode.POKEDEX, UiMode.POKEDEX_PAGE, UiMode.PARTY]);
/** Purely informational menu entries (open a viewer and come back); never offered as actions. */
const INFO_LABELS = /^(summary|pok[eé]dex|check team)$/i;

const originalStatsContainer = BattleInfo.prototype.getStatsValueContainer;


/**
 * VariableHealAttr.apply writes `this.healRatio` onto the shared allMoves attribute
 * (Morning Sun, Synthesis, Moonlight, Shore Up, Swallow, Floral Healing's grassy variant).
 * AI scoring later reads that value, so a prior run that used one of those moves can
 * change later runs' enemy move choices (and then catch results) on the same server.
 * Restore the constructor default at each reset; leave mid-run mutation in place so a
 * run still matches a fresh-process run that has used the move the same way.
 */
function resetMoveAttrCaches(): void {
  for (const move of allMoves) {
    for (const attr of (move as any).attrs ?? []) {
      if (attr?.constructor?.name === "VariableHealAttr") {
        attr.healRatio = 1;
      }
    }
  }
}

export class EndlessEnv {
  readonly team: Team;
  private game!: GameManager;
  private scene!: BattleScene;
  private started = new WeakSet<object>();
  private animSkips = 0;
  /** Battle messages shown since the last drainMessages() (not part of the decision log). */
  readonly messages: string[] = [];
  private rejected = new WeakMap<object, Set<string>>();
  private pending: Pending | null = null;
  private pendingSkip = false;
  private pendingForget: number | null = null;
  /** Held-item transfer in progress (party screen in MODIFIER_TRANSFER mode): what's picked so far. */
  private xfer: { from?: number; item?: number | "all"; qty?: number; confirm?: boolean } = {};
  /** an open Rename box from a party screen (rename_party): the phase it belongs to, the mon, the screen's mode */
  private ren: { phase: any; slot: number; sub: string } | null = null;
  /** Check Team screen state (party CHECK mode): picked mon and which menu / confirm is open. */
  /** Check Team state. formLabels / cursor: after a form item toggle the option menu stays open as live (see checkDecision). */
  private chk: { slot?: number; stage?: "options" | "swap" | "release" | "unsplice" | "rename"; formLabels?: string[]; cursor?: string } = {};
  /** free text that came with the current step (Rename's nickname), or undefined */
  private stepText: string | undefined;
  private features_: Feature[];
  private pendingRelease: number | null = null;
  /** splice_steps: the first mon picked on the DNA Splicers screen (live transferMode / transferCursor). */
  private spl: { phase: any; from: number } | null = null;
  /** splice_unsplice: the fused member whose Unsplice confirm is open over the DNA Splicers screen. */
  private uns: { phase: any; slot: number } | null = null;
  private step_ = 0;
  private forced = 0;
  private autoSteps = 0;
  private rejectedCount = 0;
  private lastWave = 0;
  private waveStartedAt = 0;
  private bootSeconds = 0;
  private playStartedAt = 0;
  private finished: EndInfo | null = null;
  /** UI mode changes still in flight (fade transitions resolve on later clock ticks). */
  private modeChanges = 0;
  private waveDecisions = 0;

  constructor(
    private readonly phaserGame: Phaser.Game,
    private readonly realRand: BattleScene["randBattleSeedInt"],
    readonly opts: EnvOptions,
  ) {
    this.team = opts.team?.length ? fixedTeam(opts.team, opts.pointCap) : drawTeam(opts.seed, opts.pointCap);
    this.features_ = ALL_FEATURES.filter(f => (opts.features ?? ALL_FEATURES).includes(f));
  }

  get features(): readonly Feature[] {
    return this.features_;
  }

  has(f: Feature): boolean {
    return this.features_.includes(f);
  }

  /**
   * Test/screenshot helper, never used by logged runs: give the player items by modifierTypes key
   * (e.g. TERA_ORB, LOCK_CAPSULE; held items with `slot`), then re-read the pending decision.
   */
  async debugGive(items: { name: string; count?: number; slot?: number; type?: number | string; into?: number }[]): Promise<Decision | EndInfo> {
    const scene = this.scene as any;
    for (const it of items) {
      if (it.name === "FUSE") {
        // splice party[into] into party[slot] as DNA Splicers do (the donor leaves the party)
        const party = scene.getPlayerParty();
        const a = party[it.slot ?? 0];
        const b = party[it.into ?? 1];
        if (!a || !b || a === b) {
          throw new Error("FUSE needs two different party slots");
        }
        a.fuse(b); // also drops b (items move over) and queues b's moves as LearnMovePhases, as in the game
        continue;
      }
      if (it.name === "HP") {
        // set party[slot]'s HP to `count` (0 = fainted), e.g. to open Revival Blessing's party screen
        const q = scene.getPlayerParty()[it.slot ?? 0];
        if (!q) {
          throw new Error("HP needs a party slot");
        }
        q.hp = Math.max(0, Math.min(q.getMaxHp(), it.count ?? 0));
        if (q.hp === 0) {
          q.resetStatus?.(true, false, false, false);
        }
        continue;
      }
      if (it.name === "MOVE") {
        // put move `type` (a MoveId name, e.g. "BATON_PASS") in move slot `into` (default 0) of party[slot]
        const q = scene.getPlayerParty()[it.slot ?? 0];
        const id = (MoveId as any)[String(it.type)];
        if (!q || typeof id !== "number") {
          throw new Error(`MOVE needs a party slot and a MoveId name (got ${it.type})`);
        }
        q.setMove(it.into ?? 0, id);
        continue;
      }
      if (typeof it.type === "string") {
        // e.g. FORM_CHANGE_ITEM with type "SABLENITE"
        const v = (FormChangeItem as any)[it.type];
        if (typeof v !== "number") {
          throw new Error(`unknown item type ${it.type}`);
        }
        it.type = v;
      }
      const f = (modifierTypes as any)[it.name];
      if (typeof f !== "function") {
        throw new Error(`unknown item ${it.name}`);
      }
      let t = f();
      if (t?.is?.("ModifierTypeGenerator")) {
        t = t.generateType([], it.type != null ? [it.type] : undefined);
      }
      const mon = it.slot != null ? scene.getPlayerParty()[it.slot] : undefined;
      const m = t.withIdFromFunc(f).newModifier(mon);
      if (mon) {
        m.pokemonId = mon.id;
      }
      m.stackCount = it.count ?? 1;
      scene.addModifier(m, true, false, false, true);
    }
    return this.setFeatures(this.features_);
  }

  /**
   * Switch live-UI features mid-run (e.g. an older run resumed in a newer session) and re-read the
   * pending decision under the new set. Game state is untouched; the step number stays the same.
   */
  async setFeatures(list: readonly string[]): Promise<Decision | EndInfo> {
    this.features_ = ALL_FEATURES.filter(f => list.includes(f));
    if (this.scene) {
      (this.scene as any)[REAL_CAPTURE] = this.has("real_capture");
    }
    if (this.finished) {
      return this.finished;
    }
    if (!this.pending) {
      throw new Error("setFeatures() called with no pending decision");
    }
    this.pending = null;
    this.step_--;
    this.waveDecisions--;
    return this.advance();
  }

  // ---------------------------------------------------------------- boot

  /** The live game scene (read-only use: visuals for the play UI). Undefined before reset(). */
  get sceneRef(): BattleScene | undefined {
    return this.scene;
  }

  /** Messages the game displayed since the previous call. */
  drainMessages(): string[] {
    return this.messages.splice(0, this.messages.length);
  }

  async reset(): Promise<Decision | EndInfo> {
    const t0 = Date.now();
    const seed = this.opts.seed;
    vi.restoreAllMocks();
    resetMoveAttrCaches();
    if (PromptHandler.runInterval) {
      clearInterval(PromptHandler.runInterval);
      PromptHandler.runInterval = undefined;
    }
    this.reseed(seed);
    stubHeadlessAssets();
    // Earlier versions "set" hideIvScanner / levelMoveConfirmation / enableMoveAnimations here through a
    // helper that never reached settings.general, so every run logged so far used the game's defaults.
    // Keep the defaults (replays stay exact). levelMoveConfirmation=true is also the live default, i.e. the
    // "Stop trying to teach X?" confirm always appeared; feature learn_confirm just exposes it correctly.
    trackStopTeaching();
    if (globalScene) {
      housekeep(globalScene); // GameManager reuses the scene: drop the last run's dead objects first
    }

    this.game = new GameManager(this.phaserGame, true);
    // GameManager forces max rolls on battle RNG and sows Phaser with "test"; undo both.
    BattleSceneClass.prototype.randBattleSeedInt = this.realRand;
    this.reseed(seed);
    this.game.settings.battleStyle(this.opts.battleStyle === "switch" ? BattleStyle.SWITCH : BattleStyle.SET);
    applySettingsProfile();
    const scene = (this.scene = this.game.scene);
    vi.spyOn(scene.ui, "shouldSkipDialogue").mockReturnValue(true);
    patchUi(scene, this.messages);
    (scene as any)[REAL_CAPTURE] = this.has("real_capture");
    this.trackModeChanges(scene);
    blockNetwork();

    await this.game.runToTitle();
    this.started.add(scene.phaseManager.getCurrentPhase());

    scene.gameMode = getGameMode(GameModes.ENDLESS);
    if (!scene.gameMode.isEndless) {
      throw new Error("could not select Endless");
    }
    scene.setSeed(seed);
    scene.resetSeed(0);
    // The real game sets the starting money in the starter-select screen's startRun() (which this
    // harness bypasses by calling initBattle directly), so do the same here: 1000 in Endless.
    scene.money = scene.gameMode.getStartingMoney();
    const starters = buildStarters(scene, this.team.speciesIds);
    scene.phaseManager.pushNew("EncounterPhase", false);
    new SelectStarterPhase().initBattle(starters);

    // The game-harness prompt poller is not needed once the title screen is passed.
    if (PromptHandler.runInterval) {
      clearInterval(PromptHandler.runInterval);
      PromptHandler.runInterval = undefined;
    }
    this.bootSeconds = (Date.now() - t0) / 1000;
    this.playStartedAt = Date.now();
    this.waveStartedAt = Date.now();
    return this.advance();
  }

  /** Count in-flight UI mode changes so decisions are only read once the screen has settled. */
  private trackModeChanges(scene: BattleScene): void {
    const ui = scene.ui as any;
    const inner = ui.setModeInternal;
    ui.setModeInternal = (...args: unknown[]) => {
      this.modeChanges++;
      const done = () => {
        this.modeChanges--;
      };
      const p: Promise<void> = inner.apply(ui, args);
      p.then(done, done);
      return p;
    };
  }

  private reseed(seed: string): void {
    Phaser.Math.RND.sow([seed]);
    const r = seeded(`math.random:${seed}`);
    Math.random = () => r();
  }

  // ---------------------------------------------------------------- stepping

  async step(index: number, extra: { text?: string } = {}): Promise<Decision | EndInfo> {
    if (this.finished) {
      return this.finished;
    }
    const p = this.pending;
    if (!p) {
      throw new Error("step() called with no pending decision");
    }
    if (!Number.isInteger(index) || index < 0 || index >= p.apply.length) {
      throw new Error(`illegal action index ${index} (legal 0..${p.apply.length - 1})`);
    }
    this.pending = null;
    this.stepText = extra.text != null ? String(extra.text) : undefined;
    try {
      this.applyChoice(p, index);
    } finally {
      this.stepText = undefined;
    }
    return this.advance();
  }

  get lastDecisionRejected(): boolean {
    return this.lastRejected;
  }
  private lastRejected = false;

  private applyChoice(p: Pending, index: number): void {
    let ok = false;
    try {
      ok = p.apply[index]() !== false;
    } catch (error) {
      this.end(`error: applying ${p.decision.actions[index]?.id}: ${errText(error)}`);
      return;
    }
    this.lastRejected = !ok;
    if (!ok) {
      this.rejectedCount++;
      const set = this.rejected.get(p.phase) ?? new Set<string>();
      set.add(p.decision.actions[index].id);
      this.rejected.set(p.phase, set);
    }
  }

  private end(cause: string): EndInfo {
    if (this.finished) {
      return this.finished;
    }
    const wave = this.scene?.currentBattle?.waveIndex ?? 0;
    this.finished = {
      done: true,
      cause,
      wave,
      wavesCleared: Math.max(0, cause === "max_waves" ? (this.opts.maxWaves ?? wave) : wave - 1),
      decisions: this.step_,
      forced: this.forced,
      autoSteps: this.autoSteps,
      animSkips: this.animSkips,
      rejected: this.rejectedCount,
      bootSeconds: this.bootSeconds,
      playSeconds: (Date.now() - this.playStartedAt) / 1000,
    };
    return this.finished;
  }

  /** Run the game until the next real decision or the end of the run. */
  private async advance(): Promise<Decision | EndInfo> {
    const scene = this.scene;
    let lastKey = "";
    let keySince = Date.now();
    let idle = 0;
    await tick();
    for (;;) {
      if (this.finished) {
        return this.finished;
      }
      const pm = scene.phaseManager;
      const phase = pm.getCurrentPhase();
      if (!phase) {
        return this.end("error: no current phase");
      }
      const name = phase.phaseName;
      const battle = scene.currentBattle;

      if (name === "GameOverPhase") {
        const wiped = scene.getPlayerParty().every(p => p.isFainted());
        return this.end(wiped ? "wipe" : "game_over");
      }
      if (battle) {
        if (battle.waveIndex !== this.lastWave) {
          const prev = this.lastWave;
          this.lastWave = battle.waveIndex;
          if (this.opts.maxWaves != null && battle.waveIndex > this.opts.maxWaves) {
            return this.end("max_waves");
          }
          const party = scene.getPlayerParty();
          const hp = party.reduce((a, p) => a + p.hp, 0) / Math.max(1, party.reduce((a, p) => a + p.getMaxHp(), 0));
          this.opts.onWave?.({
            wave: battle.waveIndex,
            prev,
            partyHpFrac: Math.round(hp * 1000) / 1000,
            alive: party.filter(p => !p.isFainted()).length,
            ms: Date.now() - this.waveStartedAt,
          });
          this.waveStartedAt = Date.now();
          this.waveDecisions = 0;
          housekeep(scene);
        }
        if (battle.turn > this.opts.turnLimit) {
          return this.end(`turn_limit:${this.opts.turnLimit}`);
        }
      }

      if (!this.started.has(phase)) {
        this.started.add(phase);
        try {
          phase.start();
        } catch (error) {
          // A purely cosmetic animation phase can throw headless when its target sprite is
          // already gone (seen: CommonAnimPhase after a faint). Skipping it changes no game state.
          if (name === "CommonAnimPhase" || name === "MoveAnimPhase") {
            this.animSkips++;
            phase.end();
            continue;
          }
          return this.end(`error: ${name}.start: ${errText(error)}`);
        }
        idle = 0;
        continue;
      }

      const mode = scene.ui.mode;
      const key = `${name}|${enumName(UiMode, mode)}`;
      if (key !== lastKey) {
        lastKey = key;
        keySince = Date.now();
      }

      let found: Pending | null = null;
      try {
        found = this.modeChanges > 0 ? null : this.detect(phase, name, mode);
      } catch (error) {
        return this.end(`error: detect ${key}: ${errText(error)}`);
      }
      if (found) {
        if (found.apply.length === 0) {
          return this.end(`error: no legal actions at ${key}`);
        }
        // live_cancel: a lone Cancel is still the player's press (live shows the screen), not a forced pick
        const lone = found.apply.length === 1 ? found.decision.actions[0].id : "";
        if (found.apply.length === 1 && !(this.has("live_cancel") && (lone === "cancel" || lone === "back") && found.decision.sub !== "FAINT_SWITCH")) {
          this.forced++;
          this.applyChoice(found, 0);
          idle = 0;
          await tick();
          continue;
        }
        if (++this.waveDecisions > this.opts.maxDecisionsPerWave) {
          return this.end(`decision_limit:${this.opts.maxDecisionsPerWave}`);
        }
        this.step_++;
        found.decision.step = this.step_;
        if (this.opts.withObs) {
          found.decision.obs = observe(scene);
        }
        this.pending = found;
        return found.decision;
      }

      if (this.autoAdvance(name, mode, idle)) {
        this.autoSteps++;
        idle = 0;
        await tick();
        continue;
      }

      // Nothing to do: let timers / promises run.
      idle++;
      pumpClock(scene);
      await tick();
      if ((idle & 1023) === 0 && Date.now() - keySince > this.opts.stallMs) {
        return this.end(`stalled:${key}`);
      }
    }
  }

  private autoAdvance(name: string, mode: UiMode, idle: number): boolean {
    const h = this.scene.ui.getHandler() as AnyHandler;
    if (!h) {
      return false;
    }
    if (MESSAGE_LIKE.has(mode) && h.awaitingActionInput) {
      if (typeof h.unblockInput === "function") {
        h.unblockInput();
      }
      h.blockInput = false;
      h.processInput?.(Button.ACTION);
      return true;
    }
    // Pending forget-move choice made at the learn_move decision.
    if (mode === UiMode.SUMMARY && name === "LearnMovePhase" && typeof h.moveSelectFunction === "function" && this.pendingForget != null) {
      const idx = this.pendingForget;
      this.pendingForget = null;
      const fn = h.moveSelectFunction;
      h.moveSelectFunction = null;
      fn(idx);
      return true;
    }
    // Full-party catch: the slot to release was already chosen at the catch_full decision.
    if (mode === UiMode.PARTY && this.pendingRelease != null && h.partyUiMode === PartyUiMode.RELEASE && typeof h.selectCallback === "function") {
      const s = this.pendingRelease;
      this.pendingRelease = null;
      return releaseSlot(this.scene, h, s);
    }
    // Skip-reward confirmation: the skip was already the decision.
    if (mode === UiMode.CONFIRM && this.pendingSkip && name === "SelectModifierPhase" && h.options?.length) {
      this.pendingSkip = false;
      return pickOption(h, 0);
    }
    if (CLOSE_IF_STUCK.has(mode) && idle > 5000 && h.active) {
      h.processInput?.(Button.CANCEL);
      return true;
    }
    return false;
  }

  // ---------------------------------------------------------------- decision detection

  private detect(phase: any, name: string, mode: UiMode): Pending | null {
    const ui = this.scene.ui;
    const h = ui.getHandler() as AnyHandler;
    if (!h) {
      return null;
    }
    if (this.ren && this.ren.phase !== phase) {
      this.ren = null; // the screen it was opened from is gone
    }
    if (this.ren && this.scene.getPlayerParty()[this.ren.slot]) {
      return this.renameDecision(phase, mode === UiMode.PARTY ? h : null);
    }
    if (this.uns && (this.uns.phase !== phase || !this.scene.getPlayerParty()[this.uns.slot]?.isFusion())) {
      this.uns = null; // the splice screen it was opened from is gone
    }
    if (this.uns) {
      return this.unspliceDecision(phase, mode === UiMode.PARTY ? h : null);
    }
    if (name === "CommandPhase" && (mode === UiMode.COMMAND || mode === UiMode.FIGHT) && h.active) {
      return this.commandDecision(phase);
    }
    if (name === "SelectTargetPhase" && mode === UiMode.TARGET_SELECT && typeof h.targetSelectCallback === "function" && h.active) {
      return this.targetDecision(phase, h);
    }
    if (name === "SelectModifierPhase" && mode === UiMode.MODIFIER_SELECT && h.awaitingActionInput && h.onActionInput) {
      return this.rewardDecision(phase, h);
    }
    if (mode === UiMode.PARTY && typeof h.selectCallback === "function") {
      if (this.pendingRelease != null && h.partyUiMode === PartyUiMode.RELEASE) {
        return null; // handled by autoAdvance
      }
      if (h.partyUiMode === PartyUiMode.MODIFIER_TRANSFER && this.has("item_transfer")) {
        return this.transferDecision(phase, h);
      }
      if (h.partyUiMode === PartyUiMode.DISCARD && this.has("item_discard")) {
        return this.discardDecision(phase, h);
      }
      if (h.partyUiMode === PartyUiMode.CHECK && this.has("check_team")) {
        // a modal form change (Check Team's item toggle) runs on top of the reward phase: wait for it
        return name === "SelectModifierPhase" ? this.checkDecision(phase, h) : null;
      }
      return this.partyDecision(phase, h);
    }
    if (mode === UiMode.SUMMARY && name === "LearnMovePhase" && typeof h.moveSelectFunction === "function" && this.pendingForget == null) {
      return this.forgetDecision(phase, h);
    }
    if ((mode === UiMode.CONFIRM || mode === UiMode.OPTION_SELECT) && h.active && Array.isArray(h.options) && h.options.length) {
      if (this.pendingSkip && name === "SelectModifierPhase" && mode === UiMode.CONFIRM) {
        return null; // handled by autoAdvance
      }
      if (name === "LearnMovePhase" && mode === UiMode.CONFIRM && this.pendingForget == null) {
        return this.learnDecision(phase, h);
      }
      return this.optionDecision(phase, name, h);
    }
    return null;
  }

  private base(phase: any, kind: DecisionKind, extra: Partial<Decision> = {}): Pending {
    const battle = this.scene.currentBattle;
    return {
      phase,
      apply: [],
      decision: {
        step: 0,
        kind,
        phase: phase.phaseName,
        wave: battle?.waveIndex ?? 0,
        turn: battle?.turn ?? 0,
        actions: [],
        ...extra,
      },
    };
  }

  private add(p: Pending, action: LegalAction, fn: () => boolean): void {
    if (this.rejected.get(p.phase)?.has(action.id)) {
      return;
    }
    p.decision.actions.push(action);
    p.apply.push(fn);
  }

  private commandDecision(phase: any): Pending | null {
    const scene = this.scene;
    const battle = scene.currentBattle;
    const fieldIndex: number = phase.getFieldIndex();
    const mon = phase.getPokemon() as PlayerPokemon | undefined;
    if (!mon) {
      return null;
    }
    const p = this.base(phase, "command", { context: { fieldIndex, mon: monName(mon), slot: fieldIndex } });

    // FIGHT
    const moveset = mon.getMoveset();
    let usable = 0;
    moveset.forEach((m, i) => {
      if (!m) {
        return;
      }
      const [ok] = mon.trySelectMove(i, false);
      if (!ok) {
        return;
      }
      usable++;
      this.add(
        p,
        { id: `move:${i}`, label: m.getName(), data: { moveId: m.moveId, pp: m.getMovePp() - m.ppUsed } },
        () => phase.handleCommand(Command.FIGHT, i),
      );
    });
    if (usable === 0 && moveset.length > 0) {
      this.add(p, { id: "struggle", label: "Struggle" }, () => phase.handleCommand(Command.FIGHT, 0));
    }

    // POKEMON (switch)
    const party = scene.getPlayerParty();
    const bc = battle.getBattlerCount();
    const allyCmd = fieldIndex > 0 ? battle.turnCommands[fieldIndex - 1] : null;
    const switchSlots: number[] = [];
    if (!mon.isTrapped([], true)) {
      for (let s = bc; s < party.length; s++) {
        const q = party[s];
        if (q.isFainted() || !q.isAllowedInBattle() || q.isOnField()) {
          continue;
        }
        if (allyCmd?.command === Command.POKEMON && allyCmd.cursor === s) {
          continue;
        }
        this.add(
          p,
          { id: `switch:${s}`, label: this.has("pass_baton") ? `Send Out ${monName(q)}` : `Switch to ${q.name}`, data: { slot: s, species: q.species.speciesId } },
          () => phase.handleCommand(Command.POKEMON, s, false),
        );
        switchSlots.push(s);
      }
    }

    // BALL / RUN (wild battles outside the End biome; End-biome mons are uncatchable in Endless)
    if (battle.battleType === BattleType.WILD && scene.arena.biomeId !== BiomeId.END) {
      const foes = scene.getEnemyField().filter(e => e.isActive(true));
      if (foes.length === 1) {
        const foe = foes[0];
        const shielded = foe.isBoss() && foe.bossSegmentIndex >= 1;
        for (const t of [PokeballType.POKEBALL, PokeballType.GREAT_BALL, PokeballType.ULTRA_BALL, PokeballType.ROGUE_BALL, PokeballType.MASTER_BALL]) {
          const count = (scene.pokeballCounts as Record<number, number>)[t] ?? 0;
          if (count <= 0 || (shielded && t !== PokeballType.MASTER_BALL)) {
            continue;
          }
          this.add(p, { id: `ball:${t}`, label: `Throw ${enumName(PokeballType, t)}`, data: { ball: t, count } }, () =>
            phase.handleCommand(Command.BALL, t),
          );
        }
      }
      if (!mon.isTrapped([], true)) {
        this.add(p, { id: "run", label: "Run" }, () => phase.handleCommand(Command.RUN, 0));
      }
    }

    // TERA (appended last so older runs' indices are unchanged): CommandUiHandler.canTera(), then the
    // fight menu opened from the Tera button sends Command.TERA with the chosen move.
    if (this.has("tera") && this.canTera(mon, fieldIndex)) {
      p.decision.context!.canTera = true;
      p.decision.context!.teraType = enumName(PokemonType, mon.getTeraType());
      moveset.forEach((m, i) => {
        if (m && mon.trySelectMove(i, false)[0]) {
          this.add(p, { id: `tera:${i}`, label: `Tera + ${m.getName()}`, data: { moveId: m.moveId, teraType: enumName(PokemonType, mon.getTeraType()) } }, () => phase.handleCommand(Command.TERA, i));
        }
      });
      if (usable === 0 && moveset.length > 0) {
        this.add(p, { id: "tera:struggle", label: "Tera + Struggle" }, () => phase.handleCommand(Command.TERA, 0));
      }
    }

    // PASS BATON (appended last): PartyUiHandler SWITCH mode with a SwitchEffectTransferModifier (Baton) on this
    // field mon adds PASS_BATON under SEND_OUT (preferBatonPass off, the default); it sends Command.POKEMON with baton.
    if (this.has("pass_baton") && switchSlots.length && scene.findModifier(m => (m as any).is?.("SwitchEffectTransferModifier") && (m as any).pokemonId === mon.id)) {
      p.decision.context!.baton = true;
      for (const s of switchSlots) {
        const q = party[s];
        this.add(p, { id: `baton:${s}`, label: `Pass Baton to ${monName(q)}`, data: { slot: s, species: q.species.speciesId, baton: true } }, () =>
          phase.handleCommand(Command.POKEMON, s, true),
        );
      }
    }
    // RENAME (rename_party, appended last): the Pokémon button's party screen (SWITCH mode) has Rename on every member.
    if (this.has("rename_party")) {
      this.renameActions(p, phase, "SWITCH");
    }
    // PAUSE / UNPAUSE EVOLUTION (pause_evo, appended last): same party screen.
    if (this.has("pause_evo")) {
      this.pauseActions(p);
    }
    // Cancel on the second mon's command menu goes back to the first mon's (CommandPhase.cancel); on the first it does nothing.
    if (this.has("live_cancel") && fieldIndex > 0) {
      this.add(p, { id: "back", label: "Back" }, () => {
        phase.cancel();
        return true;
      });
    }
    return p;
  }

  /**
   * DNA Splicers as live (splice_steps): PartyUiHandler SPLICE mode. First pick: Apply on a mon that passes the
   * filter starts transferMode; cancel calls back (6, CANCEL). Second pick: Splice on any other passing mon calls
   * back (transferCursor, cursor); cancel there is clearTransfer (back to the first pick). Rename / Pause Evolution
   * (addCommonOptions) are on both picks and come back to the same pick.
   */
  private spliceDecision(phase: any, h: AnyHandler, p: Pending, ok: (q: PlayerPokemon) => boolean, call: (...a: unknown[]) => () => boolean): Pending {
    const party = this.scene.getPlayerParty();
    if (this.spl && (this.spl.phase !== phase || !party[this.spl.from])) {
      this.spl = null;
    }
    const from = this.spl?.from;
    p.decision.context = { ...(p.decision.context ?? {}), stage: from == null ? "from" : "into", ...(from != null ? { from } : {}) };
    if (from == null) {
      party.forEach((q, s) => {
        if (ok(q)) {
          this.add(p, { id: `splice_from:${s}`, label: `Apply to ${monName(q)}`, data: { slot: s, species: q.species.speciesId } }, () => ((this.spl = { phase, from: s }), true));
        }
      });
      this.add(p, { id: "cancel", label: "Cancel" }, () => ((this.spl = null), call(6, PartyOption.CANCEL)()));
    } else {
      party.forEach((q, j) => {
        if (j !== from && ok(q)) {
          this.add(p, { id: `splice:${from}+${j}`, label: `Splice ${monName(party[from])} + ${monName(q)}`, data: { from, into: j, slot: j } }, () => {
            this.spl = null;
            return call(from, j)();
          });
        }
      });
      this.add(p, { id: "back", label: "Back" }, () => ((this.spl = null), true));
    }
    if (this.has("rename_more")) {
      this.renameActions(p, phase, "SPLICE");
    }
    if (this.has("pause_evo")) {
      this.pauseActions(p);
    }
    if (this.has("splice_unsplice")) {
      this.unspliceActions(p, phase);
    }
    return p;
  }

  /** `unsplice:s` for every fused member (SPLICE mode's UNSPLICE, after the common options), opening its confirm. */
  private unspliceActions(p: Pending, phase: any): void {
    this.scene.getPlayerParty().forEach((q, s) => {
      if (!q.isFusion()) {
        return;
      }
      this.add(p, { id: `unsplice:${s}`, label: `Unsplice ${monName(q)}`, data: { slot: s, species: q.species.speciesId, fusion: q.fusionSpecies?.speciesId } }, () => {
        this.uns = { phase, slot: s };
        return true;
      });
    });
  }

  /** processUnspliceOption's confirm over the DNA Splicers screen: Yes unfuses, No; both back to the same pick. */
  private unspliceDecision(phase: any, h: AnyHandler | null): Pending {
    const s = this.uns!.slot;
    const q = this.scene.getPlayerParty()[s];
    const fusionName = q.fusionSpecies?.name ?? "it";
    const p = this.base(phase, "party", {
      sub: "SPLICE",
      prompt: `Do you really want to unsplice ${fusionName} from ${monName(q)}? ${fusionName} will be lost.`,
      context: { stage: "unsplice", slot: s, ...(this.spl ? { from: this.spl.from } : {}) },
    });
    this.add(p, { id: "unsplice_yes", label: "Yes", data: { slot: s } }, () => {
      this.uns = null;
      void q.unfuse().then(() => {
        try {
          if (h?.partyUiMode != null) {
            h.clearPartySlots?.();
            h.populatePartySlots?.();
          }
        } catch {
          /* UI only */
        }
      });
      return true;
    });
    this.add(p, { id: "unsplice_no", label: "No", data: { slot: s } }, () => ((this.uns = null), true));
    return p;
  }

  /** `pause_evo:s` for every member that can evolve: toggles pauseEvolutions (processUnpauseEvolutionOption), same screen. */
  private pauseActions(p: Pending): void {
    this.scene.getPlayerParty().forEach((q, s) => {
      if (!canEvolve(q)) {
        return;
      }
      const paused = !!q.pauseEvolutions;
      this.add(p, { id: `pause_evo:${s}`, label: `${paused ? "Unpause" : "Pause"} Evolution (${monName(q)})`, data: { slot: s, species: q.species.speciesId, paused } }, () => {
        q.pauseEvolutions = !q.pauseEvolutions;
        return true;
      });
    });
  }

  /** `rename:s` for every party member (addCommonOptions), opening the rename box over this screen. */
  private renameActions(p: Pending, phase: any, sub: string): void {
    this.scene.getPlayerParty().forEach((q, s) => {
      this.add(p, { id: `rename:${s}`, label: `Rename ${monName(q)}`, data: { slot: s, species: q.species.speciesId } }, () => {
        this.ren = { phase, slot: s, sub };
        return true;
      });
    });
  }

  /** The rename box opened from a party screen: Rename (step `text`, default the shown name) / Cancel, both back to it. */
  private renameDecision(phase: any, h: AnyHandler | null): Pending {
    const r = this.ren!;
    const q = this.scene.getPlayerParty()[r.slot];
    const p = this.base(phase, "party", { sub: r.sub, prompt: "Rename Pokémon", context: { stage: "rename", slot: r.slot, name: monName(q) } });
    this.add(p, { id: "rename_ok", label: "Rename", data: { name: monName(q), maxLength: 20 } }, () => {
      setNickname(q, this.stepText ?? monName(q));
      try {
        if (h?.partyUiMode != null) {
          h.clearPartySlots?.();
          h.populatePartySlots?.();
        }
      } catch {
        /* UI only */
      }
      this.ren = null;
      return true;
    });
    this.add(p, { id: "rename_cancel", label: "Cancel" }, () => ((this.ren = null), true));
    return p;
  }

  /** CommandUiHandler.canTera: Tera Orb held, form allows it, and no Tera used (or planned by the ally) this arena. */
  private canTera(mon: PlayerPokemon, fieldIndex: number): boolean {
    const scene = this.scene;
    try {
      if (!mon.isPlayer() || !canTerastallize(mon)) {
        return false;
      }
      const planned = +(scene.currentBattle.preTurnCommands[0]?.command === Command.TERA && fieldIndex > 0);
      return scene.arena.playerTerasUsed + planned < MAX_TERAS_PER_ARENA;
    } catch {
      return false;
    }
  }

  private targetDecision(phase: any, h: AnyHandler): Pending | null {
    const targets: number[] = h.targets ?? [];
    const field = this.scene.getField();
    const p = this.base(phase, "target", { context: { moveId: h.move, move: allMoves[h.move]?.name } });
    const cancel = () => {
      // TargetSelectUiHandler Cancel: targetSelectCallback([]) -> SelectTargetPhase reopens this mon's command menu
      if (this.has("live_cancel")) {
        this.add(p, { id: "cancel", label: "Cancel" }, () => h.processInput(Button.CANCEL));
      }
      return p;
    };
    if (h.isMultipleTargets) {
      this.add(p, { id: "target:all", label: "All targets" }, () => h.processInput(Button.ACTION));
      return cancel();
    }
    for (const t of targets) {
      this.add(p, { id: `target:${t}`, label: field[t]?.name ?? `battler ${t}`, data: { battlerIndex: t } }, () => {
        h.setCursor(t);
        return h.processInput(Button.ACTION);
      });
    }
    return cancel();
  }

  private rewardDecision(phase: any, h: AnyHandler): Pending {
    const scene = this.scene;
    const party = scene.getPlayerParty();
    const p = this.base(phase, "reward", { context: { money: scene.money } });
    const press = (row: number, col: number) => () => {
      h.rowCursor = row;
      h.cursor = col;
      h.processInput(Button.ACTION);
      return true;
    };
    const hasTarget = (type: any): boolean => {
      if (!(type instanceof PokemonModifierType)) {
        return true;
      }
      const f = (type as any).selectFilter as ((q: PlayerPokemon) => string | null) | undefined;
      const passes = party.filter(q => !f || f(q) == null);
      if (type instanceof FusePokemonModifierType) {
        return passes.length >= 2;
      }
      if (type instanceof PokemonMoveModifierType) {
        const mf = (type as any).moveSelectFilter as ((m: any) => string | null) | undefined;
        return passes.some(q => q.getMoveset().some(m => m && (!mf || mf(m) == null)));
      }
      return passes.length > 0;
    };
    const options = (phase.typeOptions ?? []) as any[];
    options.forEach((o, i) => {
      if (!hasTarget(o.type)) {
        return;
      }
      this.add(p, { id: `reward:${i}`, label: o.type.name, data: { typeId: o.type.id, tier: o.type.tier, desc: describe(o.type) } }, press(1, i));
    });
    if (scene.gameMode.getShopStatus()) {
      const shop = getPlayerShopModifierTypeOptionsForWave(scene.currentBattle.waveIndex, scene.getWaveMoneyAmount(1));
      shop.forEach((o, k) => {
        const cost = new NumberHolder(o.cost);
        scene.applyModifier(HealShopCostModifier, true, cost);
        if (scene.money < cost.value || !hasTarget(o.type)) {
          return;
        }
        // Shop rows sit below the rewards: one row -> rowCursor 2; two rows -> 3 is the first, 2 the second.
        const [row, col] = shop.length <= SHOP_OPTIONS_ROW_LIMIT ? [2, k] : k < SHOP_OPTIONS_ROW_LIMIT ? [3, k] : [2, k - SHOP_OPTIONS_ROW_LIMIT];
        this.add(p, { id: `shop:${k}`, label: `Buy ${o.type.name}`, data: { typeId: o.type.id, cost: cost.value, desc: describe(o.type) } }, press(row, col));
      });
    }
    const reroll = phase.getRerollCost(scene.lockModifierTiers);
    if (reroll >= 0 && scene.money >= reroll) {
      this.add(p, { id: "reroll", label: `Reroll (${reroll})`, data: { cost: reroll } }, press(0, 0));
    }
    this.add(p, { id: "skip", label: "Skip reward" }, () => {
      this.pendingSkip = true;
      h.processInput(Button.CANCEL);
      return true;
    });
    // Appended last so older runs' action indices are unchanged.
    const canDiscard = this.has("item_discard") && this.scene.getPlayerParty().some((_, s) => this.heldTransferable(s).length > 0);
    if ((this.has("item_transfer") && this.transferSources().length) || canDiscard) {
      this.add(p, { id: "transfer", label: "Manage Items", data: { desc: "Manage Pokémon held items (Transfer)." } }, () => {
        this.xfer = {};
        return press(0, 1)();
      });
    }
    // Lock Rarities (SelectModifierPhase.toggleRerollLock): shown with a Lock Capsule, refused when reroll is
    // disabled. It flips scene.lockModifierTiers and re-prices the reroll; the reward screen stays open.
    if (this.has("lock_rarities") && scene.findModifier(m => m instanceof LockModifierTiersModifier) && phase.getRerollCost(scene.lockModifierTiers) >= 0) {
      const on = !!scene.lockModifierTiers;
      p.decision.context!.lockRarities = on;
      this.add(
        p,
        { id: "lock_rarities", label: on ? "Unlock Rarities" : "Lock Rarities", data: { locked: on, rerollCostAfter: phase.getRerollCost(!on), desc: "Lock item rarities on reroll (affects reroll cost)." } },
        press(0, 3),
      );
    }
    // Check Team (rowCursor 0, cursor 2): the party in CHECK mode; always shown in the live game.
    if (this.has("check_team")) {
      this.add(p, { id: "check_team", label: "Check Team", data: { desc: "Check your team or use a form changing item." } }, () => {
        this.chk = {};
        return press(0, 2)();
      });
    }
    return p;
  }

  // ---------------------------------------------------------------- Check Team (PartyUiMode.CHECK)

  /** PartyUiHandler.isSwappable: a real slot whose mon can switch (not trapped / frenzied on the field). */
  private swappable(s: number): boolean {
    const q = this.scene.getPlayerParty()[s];
    try {
      return !!q && q.canSwitch();
    } catch {
      return false;
    }
  }

  /**
   * The live Check Team screen from the reward screen, one pick per decision: mon -> option menu
   * (Swap / Pause-Unpause Evolution / Unsplice / Release / Activate-Deactivate <form item>, in the game's
   * order; Summary, Pokédex and Rename are info only and left out) -> swap target or Yes / No confirm.
   * Effects are the handler's own: swapPartyMembers, pauseEvolutions toggle, unfuse, doRelease (minus the
   * goodbye text), modifier.active toggle + triggerPokemonFormChange(item trigger, modal). "cancel" (Done)
   * returns to the rewards.
   * After a form item toggle live stays in the same mon's option menu (processActionButtonForOptions returns without
   * clearOptions; the modal FormChangePhase is an overlay mode and revertMode only repopulates the party slots), with
   * the cursor on that option and the menu not rebuilt, so its labels are the ones shown before the toggle.
   */
  private checkDecision(phase: any, h: AnyHandler): Pending {
    const scene = this.scene;
    const party = scene.getPlayerParty();
    if (this.chk.slot != null && !party[this.chk.slot]) {
      this.chk = {};
    }
    const c = this.chk;
    const stage = c.slot == null ? "mon" : (c.stage ?? "options");
    const mon = c.slot == null ? undefined : party[c.slot];
    const forms = (q: PlayerPokemon): any[] => {
      try {
        return (h.getFormChangeItemsModifiers?.(q) ?? []) as any[];
      } catch {
        return [];
      }
    };
    const monInfo = (q: PlayerPokemon) => ({
      species: q.species.speciesId,
      fused: q.isFusion(),
      evoPaused: !!q.pauseEvolutions,
      formItems: forms(q).map(m => ({ name: safeName(m), active: !!m.active })),
    });
    const prompt =
      stage === "mon"
        ? "Choose a Pokémon."
        : stage === "options"
          ? "Do what with this Pokémon?"
          : stage === "swap"
            ? "Choose a Pokémon."
            : stage === "rename"
              ? "Rename Pokémon"
              : stage === "release"
              ? `Do you really want to release ${monName(mon!)}?`
              : `Do you really want to unsplice ${mon!.fusionSpecies?.name ?? "it"} from ${mon!.species.name}? ${mon!.fusionSpecies?.name ?? "It"} will be lost.`;
    const p = this.base(phase, "party", { sub: "CHECK", prompt, context: { stage, slot: c.slot, ...(stage === "rename" ? { name: monName(mon!) } : {}), ...(stage === "options" && c.cursor ? { cursor: c.cursor } : {}) } });
    const refresh = () => {
      try {
        h.clearPartySlots?.();
        h.populatePartySlots?.();
      } catch {
        /* UI only */
      }
    };
    if (stage === "mon") {
      party.forEach((q, s) => {
        this.add(p, { id: `check_mon:${s}`, label: this.has("rename") ? monName(q) : q.name, data: { slot: s, ...monInfo(q) } }, () => ((this.chk = { slot: s }), true));
      });
      this.add(p, { id: "cancel", label: "Done" }, () => {
        this.chk = {};
        return callOnce(h, "selectCallback", 6, PartyOption.CANCEL);
      });
      return p;
    }
    const s = c.slot!;
    const q = mon!;
    const back = () => this.add(p, { id: "back", label: stage === "options" ? "Cancel" : "Back" }, () => ((this.chk = stage === "options" ? {} : { slot: s }), true));
    if (stage === "options") {
      if (party.length >= 2 && this.swappable(s)) {
        this.add(p, { id: "check_swap", label: "Swap" }, () => ((this.chk = { slot: s, stage: "swap" }), true));
      }
      if (canEvolve(q)) {
        this.add(p, { id: "check_evo", label: q.pauseEvolutions ? "Unpause Evolution" : "Pause Evolution", data: { paused: !!q.pauseEvolutions } }, () => {
          q.pauseEvolutions = !q.pauseEvolutions;
          this.chk = {};
          return true;
        });
      }
      if (q.isFusion()) {
        this.add(p, { id: "check_unsplice", label: "Unsplice" }, () => ((this.chk = { slot: s, stage: "unsplice" }), true));
      }
      // release asks Yes / No for a benched (or not battle-allowed) mon; one on the field is refused. Sim guard (not in
      // the live handler): never release the last battle-able mon, which would leave an unplayable (softlocked) run.
      const othersCanFight = party.some((o, k) => k !== s && o.isAllowedInBattle());
      if ((s >= scene.currentBattle.getBattlerCount() || !q.isAllowedInBattle()) && othersCanFight) {
        this.add(p, { id: "check_release", label: "Release" }, () => ((this.chk = { slot: s, stage: "release" }), true));
      }
      const formLabel = (m: any) => `${m.active ? "Deactivate" : "Activate"} ${safeName(m)}`;
      forms(q).forEach((m, i) => {
        // label as the open menu shows it: built before the first toggle (live does not rebuild it), else current
        this.add(p, { id: `check_form:${i}`, label: c.formLabels?.[i] ?? formLabel(m), data: { item: safeName(m), active: !!m.active } }, () => {
          const cur = forms(q)[i];
          if (!cur) {
            return false;
          }
          const shown = c.formLabels ?? forms(q).map(formLabel);
          cur.active = !cur.active;
          scene.triggerPokemonFormChange(q, SpeciesFormChangeItemTrigger, false, true);
          // live: back in the same option menu, cursor on this option (not the team list)
          this.chk = { slot: s, formLabels: shown, cursor: `check_form:${i}` };
          return true;
        });
      });
      back();
      // Rename (appended after Back so older check_team runs keep their indexes; the UI shows it in live order).
      if (this.has("rename")) {
        this.add(p, { id: "check_rename", label: "Rename" }, () => ((this.chk = { slot: s, stage: "rename" }), true));
      }
      return p;
    }
    if (stage === "rename") {
      // RenameFormUiHandler: input prefilled with the shown name, max 20 chars, trimmed, stored base64(UTF-8);
      // an empty name clears the nickname. Rename and Cancel both return to the team list.
      this.add(p, { id: "check_rename_ok", label: "Rename", data: { name: monName(q), maxLength: 20 } }, () => {
        setNickname(q, this.stepText ?? monName(q));
        refresh();
        this.chk = {};
        return true;
      });
      this.add(p, { id: "check_rename_cancel", label: "Cancel" }, () => ((this.chk = {}), true));
      return p;
    }
    if (stage === "swap") {
      party.forEach((t, k) => {
        if (k !== s && this.swappable(k)) {
          this.add(p, { id: `check_swap:${k}`, label: `Swap with ${monName(t)}`, data: { slot: k } }, () => {
            if (typeof h.swapPartyMembers === "function") {
              h.swapPartyMembers(s, k);
            } else {
              [party[s], party[k]] = [party[k], party[s]];
              refresh();
            }
            this.chk = {};
            return true;
          });
        }
      });
      back();
      return p;
    }
    if (stage === "release") {
      this.add(p, { id: "check_release_yes", label: "Yes" }, () => {
        scene.removePartyMemberModifiers(s);
        const released = party.splice(s, 1)[0];
        released.destroy();
        refresh();
        if (h.cursor >= party.length) {
          h.cursor = party.length - 1;
        }
        this.chk = {};
        return true;
      });
      this.add(p, { id: "check_release_no", label: "No" }, () => ((this.chk = {}), true));
      return p;
    }
    // unsplice confirm
    this.add(p, { id: "check_unsplice_yes", label: "Yes" }, () => {
      void q.unfuse().then(refresh);
      this.chk = {};
      return true;
    });
    this.add(p, { id: "check_unsplice_no", label: "No" }, () => ((this.chk = {}), true));
    return p;
  }

  // ---------------------------------------------------------------- held-item transfer

  /** Transferable held items of party member s, in the order the transfer screen / phase callback index them. */
  private heldTransferable(s: number): PokemonHeldItemModifier[] {
    const q = this.scene.getPlayerParty()[s];
    if (!q) {
      return [];
    }
    return this.scene.findModifiers(m => m instanceof PokemonHeldItemModifier && m.isTransferable && m.pokemonId === q.id) as PokemonHeldItemModifier[];
  }

  /** Can target slot t take at least one of `item` (the transfer screen's "Able" / "Not able")? */
  private canTake(item: PokemonHeldItemModifier, t: number): boolean {
    const q = this.scene.getPlayerParty()[t];
    if (!q || q.id === item.pokemonId) {
      return false;
    }
    const match = this.scene.findModifier(m => m instanceof PokemonHeldItemModifier && m.pokemonId === q.id && m.matchType(item)) as PokemonHeldItemModifier | undefined;
    return !match || match.getCountUnderMax() > 0;
  }

  private targetsFor(from: number, item: number | "all"): number[] {
    const items = this.heldTransferable(from);
    const list = item === "all" ? items : [items[item]].filter(Boolean);
    return this.scene
      .getPlayerParty()
      .map((_, t) => t)
      .filter(t => t !== from && list.some(it => this.canTake(it, t)));
  }

  /** Party slots holding at least one item that some other member can take. */
  private transferSources(): number[] {
    const party = this.scene.getPlayerParty();
    if (party.length < 2) {
      return [];
    }
    if (this.has("live_cancel")) {
      return party.map((_, s) => s).filter(s => this.heldTransferable(s).length > 0); // live: any item can be picked up
    }
    return party.map((_, s) => s).filter(s => this.heldTransferable(s).some((_, i) => this.targetsFor(s, i).length > 0));
  }

  /**
   * The live transfer screen, one pick per decision: source mon -> item (or All) -> quantity (stacks)
   * -> target mon. "back" undoes the last pick (the B button); "cancel" (Done) returns to the rewards.
   * A finished transfer stays on the transfer screen, as in the game, so several can be made.
   */
  private transferDecision(phase: any, h: AnyHandler): Pending {
    const party = this.scene.getPlayerParty();
    if (this.xfer.from != null && !this.transferSources().includes(this.xfer.from)) {
      this.xfer = {};
    }
    const x = this.xfer;
    const stage = x.from == null ? "from" : x.item == null ? "item" : x.item !== "all" && x.qty == null && (this.heldTransferable(x.from)[x.item]?.getStackCount() ?? 1) > 1 ? "qty" : "to";
    const items = x.from == null ? [] : this.heldTransferable(x.from);
    const itemInfo = (it: PokemonHeldItemModifier) => ({ name: safeName(it), count: it.getStackCount(), typeId: (it.type as any)?.id });
    const p = this.base(phase, "party", {
      sub: "MODIFIER_TRANSFER",
      prompt: stage === "from" ? "Choose a Pokémon. (Transfer)" : stage === "item" ? "Select a held item to transfer." : stage === "qty" ? "How many to transfer?" : "Transfer to which Pokémon?",
      context: { stage, from: x.from, item: x.item, qty: x.qty, items: items.map(itemInfo) },
    });
    const back = (to: typeof x) => this.add(p, { id: "back", label: "Back" }, () => ((this.xfer = to), true));
    if (stage === "from") {
      for (const s of this.transferSources()) {
        this.add(p, { id: `xfer_from:${s}`, label: party[s].name, data: { slot: s, species: party[s].species.speciesId, items: this.heldTransferable(s).map(itemInfo) } }, () => ((this.xfer = { from: s }), true));
      }
      if (this.has("item_discard")) {
        this.add(p, { id: "xfer_mode", label: "Switch to Discard" }, () => this.toggleItemMode(h));
      }
      this.add(p, { id: "cancel", label: "Done" }, () => {
        this.xfer = {};
        return callOnce(h, "selectCallback", 6, PartyOption.CANCEL);
      });
      return p;
    }
    const from = x.from!;
    if (stage === "item") {
      items.forEach((it, i) => {
        if (this.has("live_cancel") || this.targetsFor(from, i).length) {
          this.add(p, { id: `xfer_item:${i}`, label: `${safeName(it)} x${it.getStackCount()}`, data: itemInfo(it) }, () => ((this.xfer = { from, item: i }), true));
        }
      });
      if (items.length > 1) {
        this.add(p, { id: "xfer_item:all", label: "All" }, () => ((this.xfer = { from, item: "all" }), true));
      }
      back({});
      return p;
    }
    if (stage === "qty") {
      const max = items[x.item as number].getStackCount();
      for (let n = max; n >= 1; n--) {
        this.add(p, { id: `xfer_qty:${n}`, label: `x${n}`, data: { qty: n } }, () => ((this.xfer = { ...x, qty: n }), true));
      }
      back({ from });
      return p;
    }
    // stage "to": the live slots show Able / Not able (+ count with All) instead of HP; blank on the giver.
    p.decision.context!.slotText = this.ableTexts(from, x.item!);
    for (const t of this.targetsFor(from, x.item!)) {
      this.add(p, { id: `xfer_to:${t}`, label: `Give to ${party[t].name}`, data: { slot: t, species: party[t].species.speciesId } }, () => {
        const cb = h.selectCallback;
        if (typeof cb !== "function") {
          return false;
        }
        if (x.item === "all") {
          // PartyUiHandler.processTransferOption: every item, full stacks, last index first.
          const maxes = items.map(it => it.getStackCount());
          for (let i = items.length - 1; i >= 0; i--) {
            cb(from, i, maxes[i], t);
          }
        } else {
          cb(from, x.item, x.qty ?? items[x.item as number].getStackCount(), t);
        }
        this.xfer = {};
        return true;
      });
    }
    // live Cancel here is clearTransfer: the whole pick is dropped, back to choosing the giver
    back(this.has("live_cancel") ? {} : x.item !== "all" && x.qty != null && items[x.item as number]?.getStackCount() > 1 ? { from, item: x.item } : { from });
    // live transfer target menu: Transfer + addCommonOptions (Rename, Pause Evolution) on every member.
    if (this.has("rename_more")) {
      this.renameActions(p, phase, "MODIFIER_TRANSFER");
    }
    if (this.has("pause_evo")) {
      this.pauseActions(p);
    }
    return p;
  }

  /** PartyUiHandler transfer labels for every slot (same rules as the live handler's Able / Not able text). */
  private ableTexts(from: number, item: number | "all"): string[] {
    const party = this.scene.getPlayerParty();
    const all = this.heldTransferable(from);
    const picked = item === "all" ? all : [all[item]].filter(Boolean);
    return party.map((q, s) => {
      if (s === from) {
        return "";
      }
      const matching = picked.map(it => this.scene.findModifier(m => m instanceof PokemonHeldItemModifier && m.pokemonId === q.id && m.matchType(it)) as PokemonHeldItemModifier | undefined);
      if (matching.some(m => m !== undefined)) {
        let text = "Not able";
        let able = 0;
        for (const m of matching) {
          if (!m || m.getCountUnderMax() > 0) {
            text = "Able";
            able++;
          }
        }
        return text + (able && matching.length > 1 ? ` (${able})` : "");
      }
      return "Able" + (matching.length > 1 ? ` (${matching.length})` : "");
    });
  }

  /** The party screen's Transfer/Discard button (cursor 7): only while no transfer pick is in progress. */
  private toggleItemMode(h: AnyHandler): boolean {
    h.partyUiMode = h.partyUiMode === PartyUiMode.DISCARD ? PartyUiMode.MODIFIER_TRANSFER : PartyUiMode.DISCARD;
    try {
      h.partyDiscardModeButton?.toggleIcon?.(h.partyUiMode);
    } catch {
      /* visual only */
    }
    this.xfer = {};
    return true;
  }

  /**
   * Manage Items in Discard mode (PartyUiHandler.processDiscardMenuInput / doDiscard): mon -> item (or All)
   * -> quantity (stacks) -> "Are you sure you want to discard these items?" Yes / No. Yes discards and goes
   * back to choosing a mon; No goes back too. Done returns to the rewards, like Transfer mode.
   */
  private discardDecision(phase: any, h: AnyHandler): Pending {
    const scene = this.scene;
    const party = scene.getPlayerParty();
    if (this.xfer.from != null && !this.heldTransferable(this.xfer.from).length) {
      this.xfer = {};
    }
    const x = this.xfer;
    const items = x.from == null ? [] : this.heldTransferable(x.from);
    const single = typeof x.item === "number" ? items[x.item] : undefined;
    const stage = x.from == null ? "from" : x.item == null ? "item" : single && x.qty == null && single.getStackCount() > 1 ? "qty" : "confirm";
    const itemInfo = (it: PokemonHeldItemModifier) => ({ name: safeName(it), count: it.getStackCount(), typeId: (it.type as any)?.id });
    const p = this.base(phase, "party", {
      sub: "DISCARD",
      prompt:
        stage === "from"
          ? "Choose a Pokémon. (Discard)"
          : stage === "item"
            ? "Select a held item to discard."
            : stage === "qty"
              ? "How many to discard?"
              : "Are you sure you want to discard these items?",
      context: { stage, from: x.from, item: x.item, qty: x.qty, items: items.map(itemInfo) },
    });
    const back = (to: typeof x) => this.add(p, { id: "back", label: "Back" }, () => ((this.xfer = to), true));
    if (stage === "from") {
      party.forEach((q, s) => {
        if (this.heldTransferable(s).length) {
          this.add(p, { id: `discard_from:${s}`, label: q.name, data: { slot: s, species: q.species.speciesId, items: this.heldTransferable(s).map(itemInfo) } }, () => ((this.xfer = { from: s }), true));
        }
      });
      if (this.has("item_transfer")) {
        this.add(p, { id: "xfer_mode", label: "Switch to Transfer" }, () => this.toggleItemMode(h));
      }
      this.add(p, { id: "cancel", label: "Done" }, () => {
        this.xfer = {};
        return callOnce(h, "selectCallback", 6, PartyOption.CANCEL);
      });
      return p;
    }
    const from = x.from!;
    if (stage === "item") {
      items.forEach((it, i) => {
        this.add(p, { id: `discard_item:${i}`, label: `${safeName(it)} x${it.getStackCount()}`, data: itemInfo(it) }, () => ((this.xfer = { from, item: i }), true));
      });
      if (items.length > 1) {
        this.add(p, { id: "discard_item:all", label: "All" }, () => ((this.xfer = { from, item: "all" }), true));
      }
      back({});
      return p;
    }
    if (stage === "qty") {
      for (let n = single!.getStackCount(); n >= 1; n--) {
        this.add(p, { id: `discard_qty:${n}`, label: `x${n}`, data: { qty: n } }, () => ((this.xfer = { ...x, qty: n }), true));
      }
      back({ from });
      return p;
    }
    // stage "confirm"
    this.add(p, { id: "discard_yes", label: "Yes" }, () => {
      if (x.item === "all") {
        const qty = items.map(it => it.getStackCount());
        items.forEach((it, i) => scene.tryDiscardHeldItemModifier(it, qty[i]));
      } else if (single) {
        scene.tryDiscardHeldItemModifier(single, x.qty ?? single.getStackCount());
      }
      this.xfer = {};
      return true;
    });
    this.add(p, { id: "discard_no", label: "No" }, () => ((this.xfer = {}), true));
    return p;
  }

  private partyDecision(phase: any, h: AnyHandler): Pending {
    const scene = this.scene;
    const party = scene.getPlayerParty();
    const mode: PartyUiMode = h.partyUiMode;
    const filter = h.selectFilter as (q: PlayerPokemon) => string | null;
    const ok = (q: PlayerPokemon) => {
      try {
        return !filter || filter(q) == null;
      } catch {
        return false;
      }
    };
    const call =
      (...args: unknown[]) =>
      () => {
        const cb = h.selectCallback;
        h.selectCallback = null;
        cb(...args);
        return true;
      };
    const p = this.base(phase, "party", { sub: enumName(PartyUiMode, mode) });
    const cancel = (label = "Cancel") => this.add(p, { id: "cancel", label }, call(6, PartyOption.CANCEL));
    const slots = (option: PartyOption, from = 0) => {
      for (let s = from; s < party.length; s++) {
        if (ok(party[s])) {
          this.add(p, { id: `slot:${s}`, label: party[s].name, data: { slot: s, species: party[s].species.speciesId } }, call(s, option));
        }
      }
    };
    switch (mode) {
      case PartyUiMode.FAINT_SWITCH:
      case PartyUiMode.POST_BATTLE_SWITCH: {
        const bc = scene.currentBattle.getBattlerCount();
        let baton = false;
        try {
          baton = !!h.isBatonPassMove?.();
        } catch {
          /* not a baton pass */
        }
        for (let s = bc; s < party.length; s++) {
          const q = party[s];
          if (ok(q) && !q.isFainted() && q.isAllowedInBattle()) {
            const label = !this.has("pass_baton") ? `Send out ${q.name}` : baton ? `Pass Baton to ${monName(q)}` : `Send Out ${monName(q)}`;
            this.add(p, { id: `slot:${s}`, label, data: { slot: s, species: q.species.speciesId, ...(baton && this.has("pass_baton") ? { baton: true } : {}) } }, call(s, baton ? PartyOption.PASS_BATON : PartyOption.SEND_OUT));
          }
        }
        if (mode === PartyUiMode.POST_BATTLE_SWITCH || p.apply.length === 0) {
          cancel("Keep current");
        }
        if (this.has("rename_party")) {
          this.renameActions(p, phase, enumName(PartyUiMode, mode));
        }
        if (this.has("pause_evo")) {
          this.pauseActions(p);
        }
        this.slotTexts(p, h, mode);
        return p;
      }
      case PartyUiMode.MODIFIER:
      case PartyUiMode.EVOLUTION_ITEM_MODIFIER:
      case PartyUiMode.FORM_CHANGE_ITEM_MODIFIER:
        slots(PartyOption.APPLY);
        break;
      case PartyUiMode.TM_MODIFIER:
        slots(PartyOption.TEACH);
        break;
      case PartyUiMode.REVIVAL_BLESSING:
        slots(PartyOption.REVIVE);
        break;
      case PartyUiMode.SELECT:
        slots(PartyOption.SELECT);
        break;
      case PartyUiMode.RELEASE:
        party.forEach((q, s) => {
          this.add(p, { id: `slot:${s}`, label: `Release ${q.name}`, data: { slot: s, species: q.species.speciesId } }, () => releaseSlot(scene, h, s));
        });
        cancel(this.has("release_steps") ? "Cancel" : "Don't release");
        if (this.has("rename_more")) {
          this.renameActions(p, phase, "RELEASE");
        }
        if (this.has("pause_evo")) {
          this.pauseActions(p);
        }
        return p;
      case PartyUiMode.MOVE_MODIFIER: {
        const mf = h.moveSelectFilter as (m: any) => string | null;
        party.forEach((q, s) => {
          if (!ok(q)) {
            return;
          }
          q.getMoveset().forEach((m, mi) => {
            if (m && (!mf || mf(m) == null)) {
              this.add(p, { id: `slot:${s}/move:${mi}`, label: `${q.name}: ${m.getName()}`, data: { slot: s, move: mi } }, call(s, PartyOption.MOVE_1 + mi));
            }
          });
        });
        break;
      }
      case PartyUiMode.REMEMBER_MOVE_MODIFIER:
        party.forEach((q, s) => {
          if (!ok(q)) {
            return;
          }
          const learnable = (q.getLearnableLevelMoves?.() ?? []) as unknown[];
          learnable.forEach((entry, k) => {
            const moveId = Array.isArray(entry) ? (entry[1] as number) : (entry as number);
            this.add(p, { id: `slot:${s}/relearn:${k}`, label: `${q.name}: ${allMoves[moveId]?.name ?? moveId}`, data: { slot: s, moveId } }, call(s, k));
          });
        });
        break;
      case PartyUiMode.SPLICE:
        if (this.has("splice_steps")) {
          return this.spliceDecision(phase, h, p, ok, call);
        }
        party.forEach((a, i) => {
          party.forEach((b, j) => {
            if (i !== j && ok(a) && ok(b)) {
              this.add(p, { id: `splice:${i}+${j}`, label: `Splice ${a.name} + ${b.name}`, data: { from: i, into: j } }, call(i, j));
            }
          });
        });
        break;
      default:
        // CHECK / MODIFIER_TRANSFER / DISCARD etc. are never opened by this driver; back out.
        cancel();
        return p;
    }
    const picks = p.apply.length;
    if (picks === 0) {
      cancel();
    }
    if (this.has("rename_party") && RENAME_MODES.has(mode)) {
      this.renameActions(p, phase, enumName(PartyUiMode, mode));
    }
    if (this.has("rename_more") && RENAME_MORE_MODES.has(mode)) {
      this.renameActions(p, phase, enumName(PartyUiMode, mode));
    }
    if (this.has("pause_evo") && (RENAME_MODES.has(mode) || RENAME_MORE_MODES.has(mode))) {
      this.pauseActions(p);
    }
    if (this.has("splice_unsplice") && mode === PartyUiMode.SPLICE && picks > 0) {
      this.unspliceActions(p, phase);
    }
    // PartyUiHandler.allowCancel: everything but FAINT_SWITCH / REVIVAL_BLESSING. Appended last (older indexes unchanged).
    if (this.has("live_cancel") && picks > 0 && mode !== PartyUiMode.REVIVAL_BLESSING) {
      cancel();
    }
    this.slotTexts(p, h, mode);
    return p;
  }

  /**
   * What the live party slots show instead of HP on item-target screens (UI only, `context.slotText`):
   * TM_MODIFIER Learned / Able / Not able, EVOLUTION_ITEM / FORM_CHANGE_ITEM_MODIFIER Able / Not able.
   */
  private slotTexts(p: Pending, h: AnyHandler, mode: PartyUiMode): void {
    const party = this.scene.getPlayerParty();
    let t: string[] | null = null;
    try {
      if (mode === PartyUiMode.TM_MODIFIER) {
        const tm = h.tmMoveId;
        t = party.map(q => (q.getMoveset().some(m => m?.moveId === tm) ? "Learned" : q.isTmCompatible(tm) ? "Able" : "Not able"));
      } else if (mode === PartyUiMode.EVOLUTION_ITEM_MODIFIER) {
        t = party.map(q => (q.isEvolutionItemCompatible(h.modifierItemId) ? "Able" : "Not able"));
      } else if (mode === PartyUiMode.FORM_CHANGE_ITEM_MODIFIER) {
        t = party.map(q => (q.isFormChangeItemCompatible(h.modifierItemId) ? "Able" : "Not able"));
      }
    } catch {
      t = null;
    }
    if (t) {
      p.decision.context = { ...(p.decision.context ?? {}), slotText: t };
    }
  }

  private learnDecision(phase: any, h: AnyHandler): Pending {
    const mon = phase.getPokemon() as PlayerPokemon;
    const move = allMoves[phase.moveId];
    // Without learn_confirm (runs logged before it) this confirm was shown as another learn_move decision
    // whose "keep" answered No and re-asked; kept as-is so those runs replay exactly.
    if (phase[STOP_TEACHING] && this.has("learn_confirm")) {
      // LearnMovePhase.rejectMoveAndEnd: "Stop trying to teach X?" Yes = give up, No = back to the replace question.
      const p = this.base(phase, "learn_move", {
        sub: "stop_teaching",
        prompt: `Stop trying to teach ${move?.name}?`,
        context: { slot: phase.partyMemberIndex, moveId: phase.moveId, move: move?.name, type: move?.type, power: move?.power, accuracy: move?.accuracy, category: move?.category },
      });
      this.add(p, { id: "stop", label: `Yes: ${mon.name} doesn't learn ${move?.name}` }, () => pickOption(h, 0));
      this.add(p, { id: "retry", label: "No: choose a move to forget" }, () => pickOption(h, 1));
      return p;
    }
    const p = this.base(phase, "learn_move", {
      prompt: `${mon.name} wants to learn ${move?.name}`,
      context: { slot: phase.partyMemberIndex, moveId: phase.moveId, move: move?.name, type: move?.type, power: move?.power, accuracy: move?.accuracy, category: move?.category },
    });
    mon.getMoveset().forEach((m, i) => {
      if (!m) {
        return;
      }
      this.add(p, { id: `forget:${i}`, label: `Forget ${m.getName()}`, data: { moveId: m.moveId } }, () => {
        this.pendingForget = i;
        return pickOption(h, 0);
      });
    });
    this.add(p, { id: "keep", label: `Don't learn ${move?.name}` }, () => pickOption(h, 1));
    return p;
  }

  private forgetDecision(phase: any, h: AnyHandler): Pending {
    const mon = phase.getPokemon() as PlayerPokemon;
    const p = this.base(phase, "forget_move", { context: { moveId: phase.moveId } });
    mon.getMoveset().forEach((m, i) => {
      if (m) {
        this.add(p, { id: `forget:${i}`, label: `Forget ${m.getName()}` }, () => callOnce(h, "moveSelectFunction", i));
      }
    });
    this.add(p, { id: "keep", label: "Don't learn" }, () => callOnce(h, "moveSelectFunction", 4));
    return p;
  }

  private optionDecision(phase: any, name: string, h: AnyHandler): Pending {
    const opts = h.options as any[];
    // Caught a mon with a full party: menu is [Summary, Pokedex, Yes (pick one to release), No].
    if (name === "AttemptCapturePhase" && opts.length === 4) {
      const party = this.scene.getPlayerParty();
      const caught = this.scene.getEnemyField().find(e => e.isActive(true)) ?? this.scene.getEnemyPokemon(false);
      const p = this.base(phase, "catch_full", { context: { caught: caught?.name, species: caught?.species?.speciesId, level: caught?.level } });
      if (this.has("release_steps")) {
        // live menu [Summary, Pokédex, Yes, No]: Yes opens the RELEASE party screen (partyDecision), No lets it go
        this.add(p, { id: "release_open", label: `Yes (release one to keep ${caught?.name ?? "new mon"})` }, () => pickOption(h, 2));
        this.add(p, { id: "keep_party", label: `Don't keep ${caught?.name ?? "new mon"}` }, () => pickOption(h, 3));
        return p;
      }
      party.forEach((q, s) => {
        this.add(p, { id: `release:${s}`, label: `Release ${q.name} to keep ${caught?.name ?? "new mon"}`, data: { slot: s } }, () => {
          this.pendingRelease = s;
          return pickOption(h, 2);
        });
      });
      this.add(p, { id: "keep_party", label: `Don't keep ${caught?.name ?? "new mon"}` }, () => pickOption(h, 3));
      // live: "Yes" opens the RELEASE party screen, whose option menu also has Rename / Pause Evolution.
      if (this.has("rename_more")) {
        this.renameActions(p, phase, "RELEASE");
      }
      if (this.has("pause_evo")) {
        this.pauseActions(p);
      }
      return p;
    }
    const kind: DecisionKind = name === "SelectBiomePhase" ? "biome" : "option";
    const p = this.base(phase, kind, { sub: name, prompt: name === "CheckSwitchPhase" ? switchQuestion(this.scene, phase) : lastText(this.scene) });
    opts.forEach((o, i) => {
      if (o.selectable === false || INFO_LABELS.test(String(o.label ?? "").trim())) {
        return;
      }
      this.add(p, { id: `opt:${i}`, label: String(o.label ?? i) }, () => pickOption(h, i));
    });
    return p;
  }
}

// -------------------------------------------------------------------- helpers

const tick = () => new Promise<void>(resolve => setImmediate(resolve));

function errText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/**
 * Drop what the game's test mocks leak, so a long-lived server (or a long Endless run) stays fast.
 * MockSprite.destroy() only destroys its inner Phaser sprite: the wrapper stays in its container
 * (scene.field / fieldUI) and in MockTextureManager.list forever. Pokemon.isOnField() scans
 * scene.field with indexOf, and every Phaser sprite registers on scene.anims 'remove' (eventemitter3
 * rebuilds that whole array on each destroy), so both get slower run after run.
 * Only provably dead things are removed; nothing a live object or the game logic reads changes:
 *  - field / fieldUI: drop destroyed MockSprites and destroyed real Phaser objects (scene unset),
 *    keeping order and always keeping entry 0 (MockContainer.getIndex returns -1 for index 0).
 *  - anims 'remove' listeners: only fire on anims.remove(), which nothing in the game calls.
 *  - clock: destroyed repeat:-1 TimerEvents (no callback) that Phaser never retires.
 *  - MockTextureManager.list: write-only bookkeeping, never read.
 */
export function housekeep(scene: BattleScene): void {
  try {
    const dead = (o: any): boolean =>
      o == null
      || (o.phaserSprite !== undefined ? !o.phaserSprite?.scene : o instanceof Phaser.GameObjects.GameObject && !o.scene);
    for (const c of [scene.field, scene.fieldUI] as any[]) {
      const list: any[] | undefined = c?.list;
      if (Array.isArray(list) && list.length > 1) {
        const kept = list.filter((o, i) => i === 0 || !dead(o));
        if (kept.length !== list.length) {
          c.list = kept;
        }
      }
    }
    (scene.anims as any)?.removeAllListeners?.("remove");
    const clock = scene.time as any;
    if (Array.isArray(clock?._active)) {
      clock._active = clock._active.filter((e: any) => !(e.repeat === -1 && !e.callback));
    }
    const tm = (scene as any).textures;
    if (Array.isArray(tm?.list)) {
      tm.list.length = 0;
    }
  } catch {
    /* best effort: never let cleanup break a run */
  }
}

/** Advance the mocked Phaser clock by one tick (the harness's MockClock fires every timer at 1ms). */
function pumpClock(scene: BattleScene): void {
  const clock = scene.time as unknown as { preUpdate: () => void; update: (t: number, d: number) => void; systems?: any };
  try {
    clock.preUpdate();
    clock.update(clock.systems?.game?.loop?.time ?? 0, 1);
  } catch {
    /* clock not ready yet */
  }
}

/**
 * Release party slot s in PartyUiMode.RELEASE the way PartyUiHandler.doRelease does
 * (remove its items, drop it from the party, then hand the cursor to the phase callback),
 * minus the goodbye text box.
 */
function releaseSlot(scene: BattleScene, h: AnyHandler, s: number): boolean {
  const party = scene.getPlayerParty();
  if (s < 0 || s >= party.length) {
    return false;
  }
  scene.removePartyMemberModifiers(s);
  const released = party.splice(s, 1)[0];
  released.destroy();
  const cursor = s >= party.length ? s - 1 : s;
  const cb = h.selectCallback;
  h.selectCallback = null;
  cb?.(cursor, PartyOption.RELEASE);
  return true;
}

/** Call a one-shot UI callback field, clearing it first as the UI handler itself does. */
function callOnce(h: AnyHandler, field: string, ...args: unknown[]): boolean {
  const fn = h[field];
  if (typeof fn !== "function") {
    return false;
  }
  h[field] = null;
  fn(...args);
  return true;
}

/** Select option i of an option/confirm menu the way the UI handler does on ACTION. */
function pickOption(h: AnyHandler, i: number): boolean {
  const o = h.options?.[i];
  if (!o) {
    return false;
  }
  if (o.handler()) {
    if (!o.keepOpen) {
      h.clear?.();
    }
    return true;
  }
  return false;
}

export function describe(type: any): string | undefined {
  try {
    return cleanText(type?.getDescription?.()) || undefined;
  } catch {
    return undefined;
  }
}

function cleanText(text: unknown): string {
  return String(text ?? "")
    .replace(/@\w\{[^}]*\}/g, "")
    .replace(/\[[A-Z_]+\]|\{[A-Z_]+\}/g, "")
    .replace(/\$/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/** The live "Will you switch Pokémon?" text (CheckSwitchPhase.start); the headless message box never shows it. */
function switchQuestion(scene: BattleScene, phase: any): string {
  const mon = scene.getPlayerField()[phase.fieldIndex ?? 0];
  const t = i18next.t("battle:switchQuestion", { pokemonName: phase.useName && mon ? getPokemonNameWithAffix(mon) : i18next.t("battle:pokemon") });
  return (t && t !== "battle:switchQuestion" ? t : "Will you switch Pokémon?").replace(/\s+/g, " ").trim();
}

function lastText(scene: BattleScene): string | undefined {
  try {
    const h = scene.ui.getMessageHandler() as AnyHandler;
    return h?.message?.text || undefined;
  } catch {
    return undefined;
  }
}

/** Animation JSON and sprite atlases are not checked out: resolve their loaders immediately. */
function stubHeadlessAssets(): void {
  BattleSceneClass.prototype.preload = async () => {};
  for (const fn of ["initMoveAnim", "loadMoveAnimAssets", "initMoveChargeAnim", "initEncounterAnims", "loadEncounterAnimAssets", "initCommonAnims", "loadCommonAnimAssets"]) {
    if (typeof (BattleAnims as any)[fn] === "function") {
      vi.spyOn(BattleAnims as any, fn).mockResolvedValue(undefined);
    }
  }
  // IV-scanner stat icons are sprites; keep only well-formed children so ScanIvsPhase can't throw.
  BattleInfo.prototype.getStatsValueContainer = function (this: BattleInfo) {
    try {
      const c = originalStatsContainer.call(this);
      return { list: ((c?.list ?? []) as any[]).filter(x => x && typeof x.name === "string") } as any;
    } catch {
      return { list: [] } as any;
    }
  };
}

function patchUi(scene: BattleScene, sink: string[]): void {
  const ui = scene.ui as any;
  // Keep a copy of every battle message so a human (or a log reader) can see what just happened.
  for (const fn of ["showText", "showDialogue"]) {
    const orig = ui[fn]?.bind(ui);
    if (orig) {
      ui[fn] = (text: unknown, ...rest: unknown[]) => {
        const clean = cleanText(text);
        if (clean && sink[sink.length - 1] !== clean) {
          sink.push(clean);
          if (sink.length > 200) {
            sink.splice(0, sink.length - 200);
          }
        }
        return orig(text, ...rest);
      };
    }
  }
  ui.fadeOut = async () => {
    ui.overlayActive = false;
  };
  ui.fadeIn = async () => {
    ui.overlayActive = false;
  };
  const tweens = scene.tweens as any;
  const addCounter = tweens.addCounter?.bind(tweens);
  if (addCounter) {
    tweens.addCounter = (data: any) => {
      try {
        data?.onUpdate?.({ getValue: () => 1 });
      } catch {
        /* visual only */
      }
      if ((scene as any)[REAL_CAPTURE] && isCaptureShakeCounter(scene, data)) {
        return runRepeatingCounter(data);
      }
      return addCounter(data);
    };
  }
}

/** Scene flag: feature real_capture is on for the current run (set by EndlessEnv on reset / setFeatures). */
const REAL_CAPTURE = Symbol("realCapture");

/** The shake counter of AttemptCapturePhase: a finite repeating counter with onRepeat, made during that phase. */
function isCaptureShakeCounter(scene: BattleScene, data: any): boolean {
  if (typeof data?.onRepeat !== "function" || !Number.isFinite(data.repeat) || data.repeat <= 0) {
    return false;
  }
  const phase = scene.phaseManager?.getCurrentPhase() as any;
  return (phase?.phaseName ?? phase?.constructor?.name) === "AttemptCapturePhase";
}

/**
 * Phaser counter semantics without the timing: onRepeat fires `repeat` times, stop() ends it early (no
 * onComplete, as Phaser's stop() does not complete a tween), else onComplete fires once. Runs on a microtask
 * so the caller's `const counter = addCounter(...)` is assigned before onRepeat (which calls counter.stop()).
 */
function runRepeatingCounter(data: any) {
  let stopped = false;
  const counter = {
    stop: () => {
      stopped = true;
    },
    getValue: () => 1,
  };
  queueMicrotask(() => {
    for (let i = 0; i < data.repeat && !stopped; i++) {
      data.onRepeat(counter);
    }
    if (!stopped) {
      data.onComplete?.(counter);
    }
  });
  return counter;
}

/** Marks a LearnMovePhase while its "Stop trying to teach?" confirm (not the replace question) is up. */
const STOP_TEACHING = Symbol("stopTeaching");
let stopTeachingTracked = false;
function trackStopTeaching(): void {
  if (stopTeachingTracked) {
    return;
  }
  stopTeachingTracked = true;
  const proto = LearnMovePhase.prototype as any;
  for (const [fn, flag] of [["replaceMoveCheck", false], ["rejectMoveAndEnd", true]] as const) {
    const orig = proto[fn];
    if (typeof orig !== "function") {
      throw new Error(`LearnMovePhase.${fn} not found (game code changed?)`);
    }
    proto[fn] = function (this: any, ...args: unknown[]) {
      this[STOP_TEACHING] = flag;
      return orig.apply(this, args);
    };
  }
}

function safeName(m: { type: { name: string } }): string {
  try {
    return m.type.name;
  } catch {
    return "item";
  }
}

function blockNetwork(): void {
  const orig = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    if (/pokerogue\.net/i.test(url)) {
      throw new Error(`offline sim: blocked ${url}`);
    }
    return orig(input, init);
  }) as typeof fetch;
}

/** Starters built the way the in-game starter select does by default (level-up moves <= starting level). */
function buildStarters(scene: BattleScene, ids: number[]) {
  const level = scene.gameMode.getStartingLevel();
  return ids.map(speciesId => {
    const species = speciesDataRegistry.getSpecies(speciesId as SpeciesId);
    const mon = new PlayerPokemon(species, level, undefined, 0);
    const moves = getStarterMoves(speciesId as StarterSpeciesId, mon.formIndex).slice(0, 4);
    return {
      speciesId,
      shiny: mon.shiny,
      variant: mon.variant,
      formIndex: mon.formIndex,
      ivs: mon.ivs,
      abilityIndex: mon.abilityIndex,
      passive: false,
      nature: mon.getNature(),
      pokerus: false,
      female: mon.gender === Gender.FEMALE,
      moveset: moves.length ? (moves as any) : undefined,
    };
  });
}
