/**
 * Pokédex page data for the play UI (live PokedexPageUiHandler, opened from a party option menu). UI only: it is plain species
 * data read on request, never part of the observation, never logged, and it touches no run state or RNG.
 * Account-only parts of the live page (caught / unlocked colouring, unlocked natures, ribbons) have no sim equivalent.
 */
import { speciesDataRegistry } from "#app/global-species-data-registry";
import { speciesEggMoves } from "#balance/egg-moves";
import { allAbilities, allMoves, catchableSpecies } from "#data/data-lists";
import { GrowthRate } from "#data/exp";
import { BiomeId } from "#enums/biome-id";
import { BiomePoolTier } from "#enums/biome-pool-tier";
import { PokemonType } from "#enums/pokemon-type";
import type { SpeciesId } from "#enums/species-id";
import { TimeOfDay } from "#enums/time-of-day";
import { getLevelMoves } from "#field/learnsets";
import { enumValueToKey } from "#utils/enums";
import { getDexNumber } from "#utils/pokemon-utils";
import { toCamelCase } from "#utils/strings";
import i18next from "i18next";

const safe = <T>(f: () => T, d: T): T => {
  try {
    return f();
  } catch {
    return d;
  }
};
const typeName = (t: number) => String((PokemonType as any)[t] ?? t);
const ability = (id: number | undefined) => {
  const a = id ? allAbilities[id] : undefined;
  return a ? { name: a.name, description: a.description } : null;
};
/** move info overlay line (live MoveInfoOverlay: type, power, accuracy, PP) */
const moveInfo = (id: number) =>
  safe(
    () => {
      const m: any = allMoves[id];
      return { name: String(m.name), info: `${typeName(m.type)}  Pow ${m.power > 0 ? m.power : "-"}  Acc ${m.accuracy > 0 ? m.accuracy : "-"}  PP ${m.pp}` };
    },
    { name: String(id), info: "" },
  );

export interface DexEntry {
  speciesId: number;
  dexNo: string;
  name: string;
  formIndex: number;
  formName: string;
  category: string;
  types: string[];
  height: number;
  weight: number;
  growthRate: string;
  baseStats: number[];
  baseTotal: number;
  abilities: { name: string; description: string }[];
  hidden: { name: string; description: string } | null;
  passive: { name: string; description: string } | null;
  levelMoves: { level: number; name: string; info: string }[];
  eggMoves: { name: string; info: string }[];
  tmMoves: { name: string; info: string }[];
  biomes: string[];
  prevolutions: { name: string; description: string }[];
  evolutions: { name: string; description: string }[];
  forms: string[];
}

export function dexEntry(speciesId: number, formIndexIn = 0): DexEntry {
  const species = safe(() => speciesDataRegistry.getSpecies(speciesId as SpeciesId), undefined);
  if (!species) {
    throw new Error(`no species ${speciesId}`);
  }
  const formIndex = species.forms.length > 0 && formIndexIn >= 0 && formIndexIn < species.forms.length ? formIndexIn : 0;
  const form: any = species.forms.length > 0 ? species.forms[formIndex] : species;
  const formKey: string = species.forms.length > 0 ? species.forms[formIndex].formKey : "";

  const a1 = form.ability1;
  const a2 = form.ability2 === form.ability1 ? undefined : form.ability2;
  const ah = form.abilityHidden === form.ability1 ? undefined : form.abilityHidden;

  let levelMoves: { level: number; name: string; info: string }[] = [];
  try {
    levelMoves = getLevelMoves({ pokemonSpeciesForm: species, pokemonFormKey: formKey, level: 100, startingLevel: 1, includeDuplicateMoves: true } as any, true, true, true).map(
      (m: any) => ({ level: Number(m[0]), ...moveInfo(m[1]) }),
    );
  } catch {
    // no scene yet (getLevelMoves applies the run's challenges via globalScene; Endless has none): the species' own list
    levelMoves = [...speciesDataRegistry.getLevelMoves(speciesId as SpeciesId, formKey)].sort((x, y) => x[0] - y[0]).map(m => ({ level: Number(m[0]), ...moveInfo(m[1]) }));
  }

  const starterId = safe(() => speciesDataRegistry.getSpeciesData(speciesId as SpeciesId).starter as number, speciesId);
  const eggMoves = ((speciesEggMoves as any)[starterId] ?? []).map(moveInfo);
  // live sorts TM moves by name
  const tmMoves = safe(() => species.getTms(formKey).map(moveInfo), [] as { name: string; info: string }[]).sort((a, b) => (a.name > b.name ? 1 : -1));

  // biomes of the whole evolution line, labelled as the live page does
  const line = new Set<number>([speciesId, ...safe(() => speciesDataRegistry.getPrevolutionChain(speciesId as SpeciesId), []), ...safe(() => speciesDataRegistry.getEvolutionChain(speciesId as SpeciesId), [])]);
  const biomes: string[] = [];
  const seen = new Set<string>();
  for (const sId of line) {
    for (const b of (catchableSpecies as any)[sId] ?? []) {
      const name = safe(() => i18next.t(`biome:${toCamelCase(enumValueToKey(BiomeId, b.biome))}`), String(b.biome));
      const tier = safe(() => i18next.t(`biome:${toCamelCase((BiomePoolTier as any)[b.tier])}`), String(b.tier));
      const all = b.timesOfDay.length === 1 && b.timesOfDay[0] === TimeOfDay.ALL;
      const tods = b.timesOfDay.map((t: number) => safe(() => i18next.t(`biome:${toCamelCase((TimeOfDay as any)[t])}`), String(t))).join(", ");
      const label = `${name} - ${tier}${all ? "" : ` (${tods})`}`;
      if (!seen.has(label)) {
        seen.add(label);
        biomes.push(label);
      }
    }
  }

  const allEvos = safe(() => speciesDataRegistry.getEvolutions(speciesId as SpeciesId) as any[], []);
  const evos = species.forms.length > 0 ? allEvos.filter(e => e.preFormKey === formKey || e.preFormKey === null) : allEvos;
  const evolutions = evos.map(e => ({
    name: safe(() => speciesDataRegistry.getSpecies(e.speciesId).getExpandedSpeciesName(), String(e.speciesId)),
    description: safe(() => String(e.description ?? ""), ""),
  }));
  const prevolutions: { name: string; description: string }[] = [];
  const pre = safe(() => speciesDataRegistry.getPrevolution(speciesId as SpeciesId) as number | undefined, undefined);
  if (pre) {
    const preSpecies = speciesDataRegistry.getSpecies(pre as SpeciesId);
    for (const e of safe(() => speciesDataRegistry.getEvolutions(pre as SpeciesId) as any[], [])) {
      const name = safe(() => preSpecies.getExpandedSpeciesName(), String(pre));
      if (e.speciesId === speciesId && !prevolutions.some(x => x.name === name)) {
        prevolutions.push({ name, description: safe(() => String(e.description ?? ""), "") });
      }
    }
  }
  const forms = safe(
    () => (speciesDataRegistry.getFormChanges(speciesId as SpeciesId) as any[]).filter(f => f.preFormKey === formKey).map(f => {
      const fi = species.forms.findIndex(x => x.formKey === f.formKey);
      return fi >= 0 ? species.getFormNameToDisplay(fi, true) : String(f.formKey);
    }),
    [] as string[],
  );

  return {
    speciesId,
    dexNo: String(safe(() => getDexNumber(speciesId as SpeciesId), speciesId)).padStart(4, "0"),
    name: species.name,
    formIndex,
    formName: formKey ? safe(() => species.getFormNameToDisplay(formIndex, true), "") : "",
    category: safe(() => String(species.category ?? ""), ""),
    types: [form.type1, form.type2].filter((t: number | null | undefined) => t != null).map(typeName),
    height: form.height,
    weight: form.weight,
    growthRate: safe(() => String((GrowthRate as any)[species.growthRate] ?? species.growthRate), ""),
    baseStats: [...form.baseStats],
    baseTotal: form.baseTotal,
    abilities: [ability(a1), ability(a2)].filter(Boolean) as { name: string; description: string }[],
    hidden: ability(ah),
    passive: ability(safe(() => speciesDataRegistry.getPassive(speciesId as SpeciesId, formIndex) as number, 0)),
    levelMoves,
    eggMoves,
    tmMoves,
    biomes,
    prevolutions,
    evolutions,
    forms: [...new Set(forms)],
  };
}
