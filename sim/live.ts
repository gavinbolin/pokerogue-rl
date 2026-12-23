/**
 * What the live game's own screens show around the current decision, for the play UI only (`visual.live`): rewards and shop
 * items the decision leaves out because they would do nothing or cost too much (live still lists them), the text live
 * answers with when a choice is refused, every member's held items, and whether Cancel is blocked. Never logged, never
 * part of the observation; called from visualize(), which saves and restores the game RNG around it.
 */
import type { BattleScene } from "#app/battle-scene";
import { ArenaTagSide } from "#enums/arena-tag-side";
import { ArenaTagType } from "#enums/arena-tag-type";
import { BattleType } from "#enums/battle-type";
import { BiomeId } from "#enums/biome-id";
import { PokemonType } from "#enums/pokemon-type";
import { TrappedTag } from "#data/battler-tags";
import { getPokemonNameWithAffix } from "#app/messages";
import { allMoves } from "#data/data-lists";
import { HealShopCostModifier, LockModifierTiersModifier, PokemonHeldItemModifier } from "#modifiers/modifier";
import { FusePokemonModifierType, getPlayerShopModifierTypeOptionsForWave, PokemonModifierType, PokemonMoveModifierType } from "#modifiers/modifier-type";
import { SHOP_OPTIONS_ROW_LIMIT } from "#ui/modifier-select-ui-handler";
import { NumberHolder } from "#utils/common";
import i18next from "i18next";
import { type Decision, describe } from "./env.ts";
import { enumName } from "./obs.ts";

export interface LiveItem {
  id: string; // the action id it has when legal
  name: string;
  desc: string;
  icon: string;
  tier?: number;
  cost?: number;
  /** some party member can use it (else live opens the party screen and refuses everyone) */
  usable: boolean;
  /** per party slot: why live refuses it, or null */
  refuse?: (string | null)[];
  /** the party screen it opens: menu option (Apply / Teach / moves) */
  option?: string;
}

export interface LiveInfo {
  /** Cancel does nothing here (blockCancelButton) */
  noCancel?: boolean;
  double: boolean;
  rewards?: LiveItem[];
  shop?: LiveItem[];
  shopRow?: number;
  /** where the live handler's own cursor is (it stays open under the party screens) */
  cursor?: { row: number; col: number };
  reroll?: { cost: number };
  manage?: boolean;
  /** Lock Rarities button: shown (with a Lock Capsule) and its state */
  lock?: boolean;
  /** party screens: per slot refusal text of the screen's option */
  refuse?: (string | null)[];
  /** MOVE_MODIFIER: per slot, per move refusal text */
  moveRefuse?: (string | null)[][];
  showPp?: boolean;
  /** REMEMBER_MOVE: per slot the learnable moves [level, name] */
  relearn?: { level: number; name: string; info: string }[][];
  /** transferable held items per slot, in menu order */
  held?: { name: string; count: number; full: boolean }[][];
  /** command menu */
  moves?: (string | null)[];
  ball?: string | null;
  ballStrong?: string | null;
  balls?: number[];
  run?: string | null;
  switchTrap?: string | null;
  /** full-party catch: the caught mon, for its Summary */
  caught?: Record<string, unknown>;
}

const safe = <T>(fn: () => T, fallback: T): T => {
  try {
    return fn() ?? fallback;
  } catch {
    return fallback;
  }
};

/** Filter results keep line breaks; PartyUiHandler.NoEffectMessage is read before i18next is ready in the headless game. */
function text(v: unknown): string | null {
  if (v == null || v === "") {
    return null;
  }
  const s = String(v);
  return /^[A-Za-z]+:[\w.]+$/.test(s) ? i18next.t(s) : s;
}

const refusals = (party: any[], filter: any): (string | null)[] => party.map(q => (filter ? safe(() => text(filter(q)), null) : null));

function moveInfo(m: any): string {
  return `${enumName(PokemonType, m.type)} · ${m.power > 0 ? m.power : "---"} · ${m.accuracy > 0 ? m.accuracy : "---"} — ${m.effect ?? ""}`;
}

function itemCard(party: any[], type: any, id: string, cost?: number): LiveItem {
  const card: LiveItem = { id, name: safe(() => String(type.name), id), desc: describe(type) ?? "", icon: safe(() => String(type.iconImage), ""), tier: type?.tier, usable: true, ...(cost != null ? { cost } : {}) };
  if (type instanceof PokemonModifierType) {
    const refuse = refusals(party, (type as any).selectFilter);
    if (type instanceof PokemonMoveModifierType) {
      const mf = (type as any).moveSelectFilter;
      party.forEach((q, s) => {
        if (refuse[s] == null && mf && !q.getMoveset().some((m: any) => m && safe(() => mf(m) == null, false))) {
          refuse[s] = i18next.t("partyUiHandler:anyEffect");
        }
      });
    }
    const able = refuse.filter(r => r == null).length;
    card.usable = type instanceof FusePokemonModifierType ? able >= 2 : able > 0;
    if (!card.usable) {
      card.refuse = refuse.map(r => r ?? i18next.t("partyUiHandler:anyEffect"));
    }
    card.option = type?.constructor?.name === "TmModifierType" ? "teach" : "apply";
  }
  return card;
}

function trapText(scene: BattleScene, mon: any, isSwitch: boolean): string | null {
  const msgs: string[] = [];
  if (!mon.isTrapped(msgs, true)) {
    return null;
  }
  if (msgs.length) {
    return msgs[0];
  }
  const tag: any = mon.getTag(TrappedTag) ?? scene.arena.getTagOnSide(ArenaTagType.FAIRY_LOCK, ArenaTagSide.PLAYER);
  if (!tag) {
    return i18next.t("battle:noEscapeForce"); // Commander
  }
  const src = tag.sourceId ? scene.getPokemonById(tag.sourceId) : null;
  // CommandPhase passes isSwitch=false for both, so live says "fleeing" in either case
  void isSwitch;
  return i18next.t("battle:noEscapePokemon", { pokemonName: src ? getPokemonNameWithAffix(src) : "", moveName: tag.getMoveName(), escapeVerb: i18next.t("battle:escapeVerbFlee") });
}

/** CommandPhase.checkCanUseBall / handleBallCommand, for Endless. */
function ballText(scene: BattleScene): string | null {
  const b = scene.currentBattle;
  if (b.battleType === BattleType.WILD && scene.arena.biomeId === BiomeId.END) {
    return i18next.t(scene.gameMode.isEndlessMinorBoss(b.waveIndex) ? "battle:noPokeballForceFinalBoss" : "battle:noPokeballForce");
  }
  if (b.battleType === BattleType.TRAINER) {
    return i18next.t("battle:noPokeballTrainer");
  }
  return scene.getEnemyField().filter(e => e.isActive(true)).length > 1 ? i18next.t("battle:noPokeballMulti") : null;
}

export function liveInfo(scene: BattleScene, d: Decision): LiveInfo {
  const h = scene.ui.getHandler() as any;
  const phase = scene.phaseManager.getCurrentPhase() as any;
  const party = scene.getPlayerParty() as any[];
  const out: LiveInfo = { double: !!scene.currentBattle.double };
  if (h?.config?.blockCancelButton) {
    out.noCancel = true;
  }
  if (d.kind === "reward") {
    out.rewards = ((phase.typeOptions ?? []) as any[]).map((o, i) => itemCard(party, o.type, `reward:${i}`));
    out.shop = scene.gameMode.getShopStatus()
      ? getPlayerShopModifierTypeOptionsForWave(scene.currentBattle.waveIndex, scene.getWaveMoneyAmount(1)).map((o: any, k) => {
          const cost = new NumberHolder(o.cost);
          scene.applyModifier(HealShopCostModifier, true, cost);
          return itemCard(party, o.type, `shop:${k}`, cost.value);
        })
      : [];
    out.shopRow = SHOP_OPTIONS_ROW_LIMIT;
    out.cursor = { row: Number(h?.rowCursor ?? 1), col: Number(h?.cursor ?? 0) };
    out.reroll = { cost: safe(() => phase.getRerollCost(scene.lockModifierTiers), -1) };
    out.manage = scene.findModifiers(m => m instanceof PokemonHeldItemModifier && m.isTransferable).length > 0;
    if (scene.findModifier(m => m instanceof LockModifierTiersModifier)) {
      out.lock = !!scene.lockModifierTiers;
    }
  }
  if (d.kind === "party" && h?.partyUiMode != null) {
    if (d.sub === "MODIFIER_TRANSFER" || d.sub === "DISCARD") {
      out.held = party.map(q =>
        (scene.findModifiers(m => m instanceof PokemonHeldItemModifier && m.isTransferable && m.pokemonId === q.id) as any[]).map(m => ({
          name: safe(() => m.type.name, ""),
          count: m.getStackCount(),
          full: safe(() => m.getStackCount() === m.getMaxHeldItemCount(undefined), false),
        })),
      );
    } else if (d.sub !== "CHECK") {
      out.refuse = refusals(party, h.selectFilter);
      if (d.sub === "MOVE_MODIFIER") {
        out.moveRefuse = party.map(q => q.getMoveset().map((m: any) => safe(() => text(h.moveSelectFilter?.(m)), null)));
        out.showPp = !!h.showMovePp;
      } else if (d.sub === "REMEMBER_MOVE_MODIFIER") {
        out.relearn = party.map(q => safe(() => q.getLearnableLevelMoves() as any[], []).map(e => ({ level: e[0], name: allMoves[e[1]]?.name ?? "", info: moveInfo(allMoves[e[1]]) })));
      }
    }
  }
  if (d.kind === "command") {
    const f = Number((d.context as any)?.fieldIndex ?? 0);
    const mon = scene.getPlayerField()[f] as any;
    if (mon) {
      out.moves = mon.getMoveset().map((_: any, i: number) => safe(() => { const [ok, why] = mon.trySelectMove(i, false); return ok ? null : text(why); }, null));
      out.ball = safe(() => ballText(scene), null);
      const foe = scene.getEnemyPokemon(false) as any;
      out.ballStrong = safe(() => (foe?.isBoss() && foe.bossSegmentIndex >= 1 ? i18next.t("battle:noPokeballStrong") : null), null);
      out.balls = [0, 1, 2, 3, 4].map(t => (scene.pokeballCounts as Record<number, number>)[t] ?? 0);
      const trap = safe(() => trapText(scene, mon, true), null);
      out.switchTrap = trap;
      out.run = scene.arena.biomeId === BiomeId.END ? i18next.t("battle:noEscapeForce") : scene.currentBattle.battleType === BattleType.TRAINER ? i18next.t("battle:noEscapeTrainer") : trap;
      const nonFainted = (q: any) => (q.isFainted() ? i18next.t("partyUiHandler:noEnergy", { pokemonName: getPokemonNameWithAffix(q, false) }) : null);
      out.refuse = refusals(party, nonFainted);
    }
  }
  if (d.kind === "catch_full") {
    const c = (scene.getEnemyField().find(e => e.isActive(true)) ?? scene.getEnemyPokemon(false)) as any;
    if (c) {
      out.caught = safe(
        () => ({
          id: c.id, species: c.species.speciesId, name: c.name, level: c.level, hp: c.hp, maxHp: c.getMaxHp(), nature: c.getNature(), ability: c.getAbility().name,
          types: c.getTypes().map((t: number) => enumName(PokemonType, t)), teraType: enumName(PokemonType, c.getTeraType()), stats: [0, 1, 2, 3, 4, 5].map(i => c.getStat(i, false)), items: [], moves:
            c.getMoveset().map((m: any) => ({ id: m.moveId, name: m.getName(), type: enumName(PokemonType, m.getMove().type), category: m.getMove().category, power: m.getMove().power, accuracy: m.getMove().accuracy, pp: m.getMovePp() - m.ppUsed, ppMax: m.getMovePp() })),
        }),
        {},
      );
    }
  }
  return out;
}
