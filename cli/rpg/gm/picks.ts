/**
 * `rpg gm picks <session> camp|turn|ask` — a page of choices for the player:
 * one card a PC with every option the rules and their sheet allow, party-wide
 * questions, and a "Copy picks" button whose text the player pastes back.
 *
 * The owner asks for the same few pages again and again (a round's actions in
 * a fight, what each PC does while the party rests, questions a scene leaves
 * open); this builds them from the vault instead of by hand:
 *
 * - `camp`: the long rest's light activities (the vault's Long Rest rule),
 *   every Campcraft activity found under a "Campcraft Activities" folder (one
 *   a long rest), its check worked out with the PC's own bonus and marked when
 *   the PC lacks what it requires (a tool, a settlement, a Contact), the PC's
 *   ritual spells, and the sheet's features that offer a choice on a long rest.
 * - `turn`: a round in a fight: movement, the action (attacks, prepared spells,
 *   the basic actions), a target from the log's foes, the bonus action, the
 *   reaction (from `rpg gm reactions`), words said, notes.
 * - `ask`: nothing but what `--spec` gives.
 *
 * `--spec <file.json>` lays a hand-written overlay on any of them: questions
 * for the scene, fields for a PC, notes, reference cards (`PicksOverlay`).
 * `--json` prints the spec instead of the page, to read or to start an overlay.
 */

import type { Ctx } from "../app";
import { characterSheet, type CharacterSheet } from "../commands/character";
import { logState, type LogState } from "../commands/log";
import { fencesOf } from "../fences";
import { partyReactions } from "./reactions";
import { parse as parseYaml } from "yaml";

export type PicksKind = "camp" | "turn" | "ask";

export interface PickOption {
  label: string;
  /** What it does, in a line or two. `**bold**` is kept. */
  detail?: string;
  /** Why it cannot be chosen now ("needs Cook's Utensils"): shown greyed, still pickable. */
  blocked?: string;
  recommended?: boolean;
}

export interface PickField {
  id: string;
  label: string;
  /** The label in what Copy picks writes, when the label is long. */
  short?: string;
  /** one: a single choice; many: any of them; text: words. */
  kind: "one" | "many" | "text";
  options?: PickOption[];
  /** Offer "Other" with words of the player's own (one and many). */
  free?: boolean;
  help?: string;
  placeholder?: string;
  /** The option picked (or text written) before the player touches it; for `many`, options joined by "|". */
  default?: string;
}

export interface PickPc {
  id: string;
  name: string;
  /** A line of numbers (HP, AC, slots…). `**bold**` is kept. */
  stats?: string;
  tip?: string;
  fields: PickField[];
}

export interface PickSection {
  title: string;
  note?: string;
  items: Array<{ name: string; detail?: string; tag?: string }>;
}

export interface PicksSpec {
  kind: PicksKind;
  title: string;
  subtitle?: string;
  intro?: string[];
  pcs: PickPc[];
  questions: PickField[];
  sections: PickSection[];
  /** The first line of what Copy picks writes. */
  copyHeader: string;
}

/** What `--spec` may lay on a built spec. */
export interface PicksOverlay {
  title?: string;
  subtitle?: string;
  intro?: string[];
  /** Added after the built ones (a section of the same title is replaced). */
  sections?: PickSection[];
  /** Added before the built ones (a question of the same id is replaced where it stands). */
  questions?: PickField[];
  /** Built party questions to leave out, by id (camp: food, fire). */
  dropQuestions?: string[];
  /** By PC name (any case): fields replaced by id or added at the top of the card; `drop` removes built fields by id. */
  pcs?: Record<string, { stats?: string; tip?: string; fields?: PickField[]; drop?: string[] }>;
  copyHeader?: string;
}

// ---------------------------------------------------------------- Campcraft

export interface CampActivity {
  name: string;
  source: string;
  summary: string;
  requirement?: string;
  checks: Array<{ dc: number; ability: string; skill?: string }>;
}

const ABILITY: Record<string, string> = {
  strength: "STR",
  dexterity: "DEX",
  constitution: "CON",
  intelligence: "INT",
  wisdom: "WIS",
  charisma: "CHA",
};

const titleCase = (s: string) => s.replace(/(^|\s)([a-z])/g, (_, sp: string, c: string) => sp + c.toUpperCase());

const sentences = (s: string) => s.split(/(?<=[.!?])\s+(?=[A-Z*_])/);

/** Prose of a note with its tables, pictures, properties and block headers taken out. */
function proseOf(text: string): string {
  const out: string[] = [];
  let skip = false;
  let header = false;
  for (const line of text.replace(/^---\n[\s\S]*?\n---\n/, "").split("\n")) {
    const fence = line.match(/^(`{3,})\s*(.*)$/);
    if (fence) {
      if (skip) skip = false;
      else if (/^rpg (table|stat|item|spell|feature|map)/.test(fence[2])) skip = true;
      header = /^rpg rule\./.test(fence[2]);
      continue;
    }
    if (skip) continue;
    if (header) {
      if (line.trim() === "---") header = false;
      if (/^[\w-]+:/.test(line) || line.trim() === "---") continue;
      header = false;
    }
    if (/^\s*(\||!\[\[|`@)/.test(line)) continue;
    out.push(line);
  }
  return out.join("\n");
}

/** The Campcraft activities a note describes, one a heading with prose under it. */
export function campActivitiesOf(text: string, source: string): CampActivity[] {
  const found: CampActivity[] = [];
  const chunks = proseOf(text)
    .split(/^#{1,4} /m)
    .slice(1);
  for (const chunk of chunks) {
    const [head, ...rest] = chunk.split("\n");
    const body = rest.join(" ").replace(/\s+/g, " ").trim();
    const name = titleCase(head.trim().replace(/^\d+\.\s*/, ""));
    if (body.length < 80 || /^the gm\b/i.test(body)) continue;
    const req = body.match(/\*\*Requirements?:?\*\*:?\s*([^.]*\.)/i)?.[1]?.trim();
    const prose = body.replace(/\*\*Requirements?:?\*\*:?\s*[^.]*\.\s*/i, "");
    const checks: CampActivity["checks"] = [];
    for (const m of prose.matchAll(
      /\*\*DC (\d+) (Strength|Dexterity|Constitution|Intelligence|Wisdom|Charisma)\b(?:\*\*)?(?: or \*\*\w+)?\s*\(?([^)*]*)/g
    )) {
      const skill = m[3].replace(/\*\*/g, "").split(",")[0].trim();
      const c = { dc: Number(m[1]), ability: ABILITY[m[2].toLowerCase()], ...(skill ? { skill } : {}) };
      if (!checks.some((x) => x.dc === c.dc && x.ability === c.ability && x.skill === c.skill)) checks.push(c);
    }
    const summary = sentences(prose.replace(/\*+|(?<!\w)_|_(?!\w)/g, ""))
      .slice(0, 3)
      .join(" ");
    found.push({
      name,
      source,
      summary: summary.length > 340 ? `${summary.slice(0, 339)}…` : summary,
      ...(req ? { requirement: req } : {}),
      checks,
    });
  }
  return found;
}

/** Every Campcraft activity under a folder named "… Campcraft Activities" in the session's system. */
export function campActivities(ctx: Ctx, under: string): CampActivity[] {
  const files = ctx.vault
    .getMarkdownFiles()
    .filter((f) => f.path.startsWith(`${under}/`) && /campcraft activities\//i.test(f.path))
    .sort((a, b) => a.path.localeCompare(b.path));
  const all: CampActivity[] = [];
  for (const f of files)
    for (const a of campActivitiesOf(ctx.vault.readSync(f), f.path))
      if (!all.some((x) => x.name.toLowerCase() === a.name.toLowerCase())) all.push(a);
  return all.sort((a, b) => a.name.localeCompare(b.name));
}

const toolKey = (s: string) =>
  s
    .toLowerCase()
    .replace(/\[\[|\]\]/g, "")
    .replace(/[’']s\b/g, "")
    .replace(/\b(tools?|supplies|utensils|kit|set)\b/g, "")
    .replace(/[^a-z ]/g, " ")
    .trim()
    .split(/\s+/)[0] ?? "";

const TOOLISH = /(tools?|supplies|utensils|kit|gaming set|instrument)\b/i;

/** Why a PC cannot take an activity now, or undefined. */
export function blockedFor(a: CampActivity, tools: string[], where: "wild" | "settlement"): string | undefined {
  const req = a.requirement ?? "";
  if (/settlement|village|town|city/i.test(req) && where !== "settlement") return "needs a settlement";
  if (/\bcontact\b/i.test(req)) return "needs a Contact you can reach";
  if (/proficien/i.test(req)) {
    const named = req
      .replace(/^.*?proficiency (with|in)\s+/i, "")
      .split(/,\s*|\s+or\s+|\s+and\s+/)
      .map((t) => t.replace(/[.,]$/, "").trim())
      .filter((t) => TOOLISH.test(t) && /^[A-Z]/.test(t));
    if (named.length && !named.some((t) => tools.map(toolKey).includes(toolKey(t))))
      return `needs ${named.join(" or ")}`;
  }
  return undefined;
}

const signed = (n: number) => (n >= 0 ? `+${n}` : `${n}`);

/** A check in words with the PC's bonus: "DC 14 WIS (Survival), you +6". */
export function checkFor(c: CampActivity["checks"][number], sheet: CharacterSheet): string {
  const ab = sheet.abilities.find((a) => a.ability.toUpperCase().startsWith(c.ability));
  let bonus = ab?.modifier;
  let tag = c.skill ? `${c.ability} (${c.skill})` : c.ability;
  if (c.skill) {
    const sk = sheet.skills.find((s) => s.skill.toLowerCase() === c.skill!.toLowerCase());
    if (sk?.modifier !== undefined) bonus = sk.modifier;
    else if (TOOLISH.test(c.skill)) {
      const has = (sheet.traits["Tools"] ?? []).map(toolKey).includes(toolKey(c.skill));
      if (has && bonus !== undefined) bonus += sheet.proficiencyBonus ?? 0;
      if (!has) tag += ", not proficient";
    }
  }
  return `DC ${c.dc} ${tag}${bonus !== undefined ? `, you ${signed(bonus)}` : ""}`;
}

// ---------------------------------------------------------------- sheets

/** The sentences of a feature that offer a choice on a long rest (Amalgam's swap, a changed spell list). */
export function longRestChoices(text: string): string[] {
  return (
    sentences(text.replace(/#+\s+/g, ". ").replace(/\*\*/g, "").replace(/\s+/g, " "))
      .filter((s) => /long rest/i.test(s))
      .filter((s) => /\b(you can|you may|choose|switch|swap|replace|change)\b/i.test(s))
      // A use that comes back on a rest is a recovery, not a choice made while resting.
      .filter(
        (s) =>
          !/\b(regain|recover|can't|cannot|once per|once until|until you finish|before you can use|between rests|must (complete|finish))\b/i.test(
            s
          )
      )
      .map((s) =>
        s
          .replace(/^[.\s]+/, "")
          .replace(/(\.\s*)+$/, ".")
          .trim()
      )
  );
}

function spellYaml(ctx: Ctx, name: string, from: string): Record<string, unknown> | null {
  const note = ctx.vault.resolveLink(name, from);
  if (!note) return null;
  const body = fencesOf(ctx.vault.readSync(note), "spell")[0];
  if (body === undefined) return null;
  try {
    return (parseYaml(body.split(/\n---\n/)[0]) ?? {}) as Record<string, unknown>;
  } catch {
    return null;
  }
}

/** The PC's ritual spells: the ritual book's, and prepared spells whose note says ritual. */
function ritualsOf(ctx: Ctx, sheet: CharacterSheet): PickOption[] {
  const out: PickOption[] = [];
  for (const list of sheet.spells) {
    for (const names of Object.values(list.rituals))
      for (const n of names) out.push({ label: n, detail: "from the ritual book" });
    for (const names of Object.values(list.prepared))
      for (const n of names) {
        const y = spellYaml(ctx, n, sheet.note);
        if (y && (y.ritual === true || /ritual/i.test(String(y.casting ?? "")) || /ritual/i.test(String(y.tags ?? ""))))
          out.push({ label: n, detail: "prepared, cast as a ritual (10 minutes more)" });
      }
  }
  return out.filter((o, i) => out.findIndex((x) => x.label === o.label) === i);
}

function statsLine(sheet: CharacterSheet, p: LogState["party"][number] | undefined): string {
  const hp = p?.hp ?? sheet.hitPoints;
  const bits = [`AC **${sheet.armorClass ?? "?"}**`, hp ? `HP **${hp.current}/${hp.max}**` : ""];
  for (const c of sheet.casters) {
    const open = c.slots.map((n, i) => (n ? `${n}×${i + 1}` : "")).filter(Boolean);
    if (open.length) bits.push(`slots at full: ${open.join(" ")}`);
  }
  const spent = (p?.spent ?? []).filter((s) => s.change < 0);
  if (spent.length) bits.push(`spent this log: ${spent.map((s) => `${s.resource} ${s.change}`).join(", ")}`);
  if (p?.conditions.length) bits.push(`**${p.conditions.join(", ")}**`);
  return bits.filter(Boolean).join(" · ");
}

const idOf = (name: string) =>
  name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "");

// ---------------------------------------------------------------- camp

export async function campSpec(ctx: Ctx, ref: string, o: { where?: "wild" | "settlement" } = {}): Promise<PicksSpec> {
  const file = ctx.note(ref);
  const state = await logState(ctx, ref, Number.MAX_SAFE_INTEGER);
  const root = file.path.split("/")[0];
  const activities = campActivities(ctx, root);
  const where = o.where ?? "wild";
  const pcs: PickPc[] = [];
  for (const p of state.party) {
    const sheet = await characterSheet(ctx, p.note);
    const tools = sheet.traits["Tools"] ?? [];
    const campcraft: PickOption[] = activities.map((a) => {
      const blocked = blockedFor(a, tools, where);
      const checks = a.checks.map((c) => checkFor(c, sheet));
      return {
        label: a.name,
        detail: [
          a.requirement ? `**Requires:** ${a.requirement}` : "",
          checks.length ? `**Check:** ${checks.join("; ")}.` : "",
          a.summary,
        ]
          .filter(Boolean)
          .join(" "),
        ...(blocked ? { blocked } : {}),
      };
    });
    const choices = sheet.features.flatMap((src) =>
      src.features.flatMap((f) =>
        longRestChoices(f.text ?? "").map((s) => ({ label: f.name.replace(/^__auto_\d+$/, src.source), detail: s }))
      )
    );
    const rituals = ritualsOf(ctx, sheet);
    const light: PickOption[] = [
      {
        label: "Study a magic item for an hour",
        detail:
          "Learn all its properties and how to use them, in direct contact with it; part of a short or long rest (Identifying Magic Items). Say which item.",
      },
      {
        label: "Talk by the fire",
        detail:
          "Share a story, a goal, the day's events (Around the Campfire); a bond may grow from it. Say with whom.",
      },
      { label: "Read or write", detail: "A book, a map, a letter, a journal." },
      { label: "Eat and drink", detail: "A ration and water. Say whose ration feeds anyone else." },
      ...(rituals.length
        ? [
            {
              label: "Cast a ritual",
              detail: `Light enough for a rest when it is short: ${rituals.map((r) => r.label).join(", ")}.`,
            },
          ]
        : []),
      ...choices.map((c) => ({ label: `Use ${c.label}`, detail: c.detail })),
      { label: "Just sleep", detail: "Nothing beyond the watch." },
    ];
    const fields: PickField[] = [
      {
        id: "light",
        label: "Light activity (up to 2 hours of the rest, watch included)",
        kind: "many",
        options: light,
        free: true,
      },
      {
        id: "campcraft",
        label: "Campcraft activity (one a long rest)",
        kind: "one",
        options: [{ label: "None", detail: "Rest only." }, ...campcraft],
        free: true,
        default: "None",
        help: activities.length ? undefined : "No Campcraft activities were found in this vault.",
      },
      ...(rituals.length ? [{ id: "ritual", label: "Ritual spells", kind: "many" as const, options: rituals }] : []),
      {
        id: "item",
        label: "The item studied, the person talked with, the gear worked on",
        kind: "text",
        placeholder: "the oak-leaf brooch; Tisk; my glaive…",
      },
      { id: "says", label: "Says (optional)", kind: "text", placeholder: "words spoken by the fire" },
      {
        id: "note",
        label: "Notes",
        kind: "text",
        placeholder: "when during the rest, an order of things, anything else",
      },
    ];
    pcs.push({
      id: idOf(p.name),
      name: p.name,
      stats: statsLine(sheet, p),
      tip: `Tools: ${tools.map((t) => t.replace(/\[\[|\]\]/g, "")).join(", ") || "none"}.`,
      fields,
    });
  }
  return {
    kind: "camp",
    title: `The long rest: ${state.scenes[state.scenes.length - 1]?.context ?? file.basename}`,
    subtitle: file.basename,
    intro: [
      "Each card is one PC: any light activities, at most one Campcraft activity, and words for what the choice needs. Greyed options need something the PC lacks; they can still be picked if you think it applies.",
      "A long rest is at least 8 hours of sleep or light activity: reading, talking, eating, or standing watch, no more than 2 hours. An hour or more of strenuous activity (walking, fighting, casting spells) starts it over.",
      "At the end of a long rest each PC regains all lost HP, half their maximum Hit Dice (minimum 1), their spell slots, and what their features say returns on a long rest.",
    ],
    pcs,
    questions: [
      { id: "food", label: "Food and water", kind: "text", placeholder: "whose rations; who shares with whom" },
      { id: "fire", label: "Anything said or done around the fire, all together", kind: "text" },
    ],
    sections: [],
    copyHeader: "Camp picks",
  };
}

// ---------------------------------------------------------------- turn

export async function turnSpec(ctx: Ctx, ref: string): Promise<PicksSpec> {
  const file = ctx.note(ref);
  const state = await logState(ctx, ref, Number.MAX_SAFE_INTEGER);
  const rx = await partyReactions(ctx, ref);
  // Foes only while a fight is open: a closed fight's foes are history.
  const foes = state.combat?.open ? state.foes.filter((f) => f.state !== "dead" && f.state !== "down") : [];
  const targets: PickOption[] = [
    { label: "—" },
    ...foes.map((f) => ({
      label: f.name,
      detail:
        [f.current !== undefined ? `HP ${f.current}${f.max ? `/${f.max}` : ""}` : "", ...(f.conditions ?? [])]
          .filter(Boolean)
          .join(" · ") || undefined,
    })),
    { label: "An ally" },
    { label: "A square or area" },
  ];
  const pcs: PickPc[] = [];
  for (const p of state.party) {
    const sheet = await characterSheet(ctx, p.note);
    type A = { name?: string; bucket?: string; summary?: string; damage?: string; range?: string };
    const acts = sheet.actions as A[];
    const line = (a: A): PickOption => ({
      label: a.name!,
      detail: [a.damage, a.range, a.summary].filter(Boolean).join(" · ") || undefined,
    });
    // A spell's own casting time says where it goes: a bonus-action spell is not an action, a reaction spell is a reaction.
    const casting = (a: A) => String(spellYaml(ctx, a.name!, sheet.note)?.casting ?? "");
    const spellAt = new Map(acts.filter((a) => a.name).map((a) => [a.name!, casting(a)]));
    const action = acts
      .filter((a) => a.name && (a.bucket === "attack" || a.bucket === "action" || a.bucket === "spell"))
      .filter((a) => !/bonus action|reaction/i.test(spellAt.get(a.name!) ?? ""))
      .map(line);
    const bonus: PickOption[] = [
      { label: "—" },
      ...acts
        .filter((a) => a.name && (a.bucket === "bonus" || /bonus action/i.test(spellAt.get(a.name!) ?? "")))
        .map(line),
      ...(sheet.traits["Bonus Actions"] ?? []).map((t) => ({ label: t.replace(/\[\[|\]\]/g, "") })),
      ...(sheet.traits["Martial Actions"] ?? []).map((t) => ({
        label: `${t.replace(/\[\[|\]\]/g, "")} (martial action)`,
      })),
    ];
    const mine = rx.pcs.find((r) => r.name === p.name)?.reactions ?? [];
    const reaction: PickOption[] = [
      { label: "Keep it; ask me if it triggers", recommended: true },
      ...mine.map((r) => ({ label: r.name, detail: r.trigger })),
      { label: "Don't use it" },
    ];
    pcs.push({
      id: idOf(p.name),
      name: p.name,
      stats: statsLine(sheet, p),
      fields: [
        { id: "move", label: "Movement", kind: "text", placeholder: "stay, or where to" },
        { id: "action", label: "Action", kind: "one", options: action, free: true },
        { id: "target", label: "Target", kind: "one", options: targets, default: "—" },
        {
          id: "bonus",
          label: "Bonus action",
          kind: "one",
          options: bonus.filter((o, i) => bonus.findIndex((x) => x.label === o.label) === i),
          free: true,
          default: "—",
        },
        {
          id: "reaction",
          label: "Reaction",
          kind: "one",
          options: reaction,
          default: "Keep it; ask me if it triggers",
        },
        { id: "says", label: "Says (optional)", kind: "text" },
        {
          id: "note",
          label: "Notes",
          kind: "text",
          placeholder: "the trigger of a readied action, an order of things",
        },
      ],
    });
  }
  const order = state.combat?.order ?? [];
  return {
    kind: "turn",
    title: `Round ${state.combat?.round ?? "?"}: ${state.scenes[state.scenes.length - 1]?.context ?? file.basename}`,
    subtitle: file.basename,
    intro: order.length
      ? [`Order: ${order.map((o) => `${o.name}${o.init !== undefined ? ` (${o.init})` : ""}`).join(", ")}.`]
      : [],
    pcs,
    questions: [],
    sections: foes.length
      ? [
          {
            title: "Foes",
            items: foes.map((f) => ({
              name: f.name,
              detail: [
                f.current !== undefined ? `HP ${f.current}${f.max ? `/${f.max}` : ""}` : "",
                ...(f.conditions ?? []),
              ]
                .filter(Boolean)
                .join(" · "),
            })),
          },
        ]
      : [],
    copyHeader: `Round ${state.combat?.round ?? "?"} picks`,
  };
}

export async function askSpec(ctx: Ctx, ref: string): Promise<PicksSpec> {
  const file = ctx.note(ref);
  return {
    kind: "ask",
    title: "Questions",
    subtitle: file.basename,
    pcs: [],
    questions: [],
    sections: [],
    copyHeader: "Picks",
  };
}

// ---------------------------------------------------------------- overlay

/** `add` laid on `base`: one of the same id replaces it where it stands, a new one goes first (or last). */
const byId = <T extends { id: string }>(base: T[], add: T[] = [], newFirst = false) => {
  const out = [...base];
  const fresh: T[] = [];
  for (const x of add) {
    const i = out.findIndex((y) => y.id === x.id);
    if (i >= 0) out[i] = x;
    else fresh.push(x);
  }
  return newFirst ? [...fresh, ...out] : [...out, ...fresh];
};

export function applyOverlay(spec: PicksSpec, o: PicksOverlay): PicksSpec {
  const sections = [...spec.sections];
  for (const s of o.sections ?? []) {
    const i = sections.findIndex((x) => x.title === s.title);
    if (i >= 0) sections[i] = s;
    else sections.push(s);
  }
  const pcs = spec.pcs.map((pc) => {
    const key = Object.keys(o.pcs ?? {}).find((k) => k.toLowerCase() === pc.name.toLowerCase() || idOf(k) === pc.id);
    if (!key) return pc;
    const x = o.pcs![key];
    return {
      ...pc,
      ...(x.stats ? { stats: x.stats } : {}),
      ...(x.tip ? { tip: x.tip } : {}),
      // What the scene asks of this PC comes before the usual fields.
      fields: byId(
        pc.fields.filter((f) => !(x.drop ?? []).includes(f.id)),
        x.fields,
        true
      ),
    };
  });
  for (const [name, x] of Object.entries(o.pcs ?? {}))
    if (!pcs.some((p) => p.name.toLowerCase() === name.toLowerCase() || p.id === idOf(name)))
      pcs.push({ id: idOf(name), name, stats: x.stats, tip: x.tip, fields: x.fields ?? [] });
  return {
    ...spec,
    title: o.title ?? spec.title,
    subtitle: o.subtitle ?? spec.subtitle,
    intro: [...(spec.intro ?? []), ...(o.intro ?? [])],
    sections,
    questions: byId(
      spec.questions.filter((q) => !(o.dropQuestions ?? []).includes(q.id)),
      o.questions,
      true
    ),
    pcs,
    copyHeader: o.copyHeader ?? spec.copyHeader,
  };
}
