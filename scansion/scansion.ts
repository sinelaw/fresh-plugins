/// <reference path="./lib/fresh.d.ts" />

// Scansion — a poet's margin.
//
// For every line of verse it shows, in a quiet column to the right of the
// text, how many syllables the line has and which rhyme it belongs to
// (A, B, C…). Rhyming end-words are tinted with their rhyme's colour, so a
// stanza's pattern is visible at a glance, and above each poem a one-line
// header names the form it looks like (haiku, limerick, Shakespearean
// sonnet, villanelle, quatrains in ABAB…) and the usual line length.
//
// It never writes a word for you. It only counts and listens — like
// tapping the beats out on the desk while you draft.
//
// Everything is deterministic and offline: syllables come from spelling
// rules plus a small table of exceptions, rhymes from a spelling-to-sound
// approximation of each line's final stressed vowel and what follows it.

const editor = getEditor();

type RGB = [number, number, number];

const NS = "scansion";
const NS_HEAD = "scansion-head";
const VT_PREFIX = "scansion:";
const MAX_LINES = 5000;
const BAR_MAX = 16;

/** One colour per rhyme letter, cycled. Chosen to read on dark and light. */
const RHYME_COLORS: RGB[] = [
  [236, 122, 132], // A rose
  [110, 190, 245], // B sky
  [140, 210, 120], // C leaf
  [240, 185, 90], // D amber
  [190, 150, 245], // E violet
  [90, 210, 200], // F teal
  [245, 150, 200], // G pink
  [200, 200, 110], // H olive
];
const DIM: RGB = [110, 115, 130];
const OK: RGB = [130, 200, 140];
const OFF: RGB = [235, 165, 80];
const HEAD: RGB = [150, 160, 185];

// ─── Syllables ──────────────────────────────────────────────────────────────

/** Words the spelling rules get wrong, with how many syllables they have
 *  in ordinary speech. Kept small and poetic. */
const SYLLABLE_EXCEPTIONS: Record<string, number> = {
  poem: 2, poems: 2, poet: 2, poets: 2, poetry: 3, quiet: 2, quietly: 3,
  science: 2, lion: 2, lions: 2, being: 2, idea: 3, ideas: 3, area: 3,
  create: 2, created: 3, creation: 3, real: 1, really: 2, react: 2,
  every: 2, everything: 3, everyone: 3, heaven: 2, heavens: 2, fire: 1,
  fires: 1, hour: 1, hours: 1, our: 1, ours: 1, flower: 2, flowers: 2,
  power: 2, powers: 2, tower: 2, towers: 2, shower: 2, showers: 2,
  chaos: 2, violet: 3, violets: 3, violin: 3, piano: 3, radio: 3,
  video: 3, period: 3, diamond: 2, diamonds: 2, naive: 2, cruel: 2,
  fuel: 2, jewel: 2, jewels: 2, dual: 2, duel: 2, ruin: 2, ruins: 2,
  lyre: 1, choir: 1, iron: 2, desire: 2, desires: 2, prayer: 1,
  prayers: 1, layer: 2, player: 2, mayor: 2, aorta: 3, coerce: 2,
  going: 2, doing: 2, seeing: 2, saying: 2, playing: 2, praying: 2,
  dying: 2, lying: 2, crying: 2, flying: 2, trying: 2, sighing: 2,
  sometime: 2, sometimes: 2, someday: 2, somebody: 3, homeless: 2, careless: 2, wholesome: 2, tireless: 2, somewhere: 2, someone: 2, something: 2, anyone: 3,
  evening: 2, evenings: 2, business: 2, family: 3, different: 3,
  beautiful: 3, beauty: 2, usual: 3, usually: 4, actual: 3, actually: 4,
  ocean: 2, oceans: 2, people: 2, little: 2, middle: 2, simple: 2,
  table: 2, apple: 2, whispered: 2, wandered: 2, wondered: 2,
  answered: 2, opened: 2, listened: 2, glistened: 2, happened: 2,
  smiled: 1, aisle: 1, isle: 1, island: 2, wednesday: 2, colonel: 2,
  recipe: 3, simile: 3, apostrophe: 4, epitome: 4, hyperbole: 4,
  anemone: 4, sesame: 3, karaoke: 4, coyote: 3, shoreline: 2, lonely: 2,
  lovely: 2, lifetime: 2, homeward: 2, likely: 2, timeless: 2,
  vehicle: 3, rhythm: 2, rhythms: 2, prism: 2, prisms: 2, chasm: 2,
  heaviness: 3, mediate: 3, radiant: 3, alien: 3, brilliant: 2,
  orion: 3, ruined: 2, eyes: 1, eye: 1, bye: 1, dyed: 1, eyed: 1,
  the: 1, fiery: 3, wildfire: 2, tired: 1, inspired: 2, entire: 2,
};

const VOWELS = "aeiouy";

function clean(word: string): string {
  return word.toLowerCase().replace(/[’']/g, "").replace(/[^a-z]/g, "");
}

/** Approximate syllable count of one English word. */
function syllables(raw: string): number {
  const w = clean(raw);
  if (!w) return 0;
  if (w in SYLLABLE_EXCEPTIONS) return SYLLABLE_EXCEPTIONS[w];
  // Possessive / plural of a known word: "poem's", "lions'".
  if (w.endsWith("s") && w.slice(0, -1) in SYLLABLE_EXCEPTIONS) {
    return SYLLABLE_EXCEPTIONS[w.slice(0, -1)];
  }
  if (w.length <= 3) return /[aeiouy]/.test(w) ? 1 : (w.length > 0 ? 1 : 0);

  let s = w;
  // "y" at the start is a consonant ("yes", "young").
  if (s[0] === "y") s = "_" + s.slice(1);
  const groups = s.match(/[aeiouy]+/g) || [];
  let n = groups.length;

  const isV = (c: string | undefined) => c !== undefined && VOWELS.includes(c);
  const end = s.length;
  const c1 = s[end - 1];
  const c2 = s[end - 2];
  const c3 = s[end - 3];

  // Silent final e: "stone", "hope" — but "table", "the" keep theirs.
  if (c1 === "e" && !isV(c2) && n > 1 && !(c2 === "l" && !isV(c3))) n--;
  // Silent -es: "stones", "hopes" — but not "roses", "boxes", "places", "pages".
  else if (s.endsWith("es") && n > 1 && !isV(c3) && !"sxzcg".includes(c3 ?? "") &&
    !s.endsWith("ches") && !s.endsWith("shes") && !(c3 === "l" && !isV(s[end - 4]))) n--;
  // Silent -ed: "walked", "dreamed" — but not "wanted", "faded".
  else if (s.endsWith("ed") && n > 1 && c3 !== "t" && c3 !== "d") n--;

  // Silent e inside common suffixes: "lonely", "careless", "statement".
  if (/[^aeiouy]e(ly|ment|ful|less|ness)$/.test(s) && n > 2) n--;
  // Vowel + "ing" merged into one group: "being", "seeing".
  if (s.endsWith("ing") && isV(c3 === undefined ? undefined : s[end - 4]) && s.length > 4) n++;
  // Common two-vowel hiatus spellings: "-ia-", "-io-" not after t/s/c ("nation").
  const hiatus = s.match(/(?<![tscxgl])i[ao](?![un])/g);
  if (hiatus) n += hiatus.length;
  // "-ism", "-asm": "prism" has two beats.
  if (/[^aeiouy][sz]m$/.test(s)) n++;
  return Math.max(1, n);
}

// ─── Rhyme keys ─────────────────────────────────────────────────────────────

/** Words whose spelling lies about their sound, respelled so the generic
 *  rules below hear them right. */
const RESPELL: Record<string, string> = {
  love: "luv", loves: "luvz", dove: "duv", above: "abuv", glove: "gluv",
  come: "cum", some: "sum", become: "becum", done: "dun", none: "nun",
  one: "wun", won: "wun", sun: "sun", son: "sun", gone: "gon",
  shone: "shon", said: "sed", says: "sez", been: "bin", again: "agen", hour: "hower", our: "ower",
  eye: "i", eyes: "ize", buy: "bi", by: "bi", bye: "bi", die: "di",
  lie: "li", tie: "ti", pie: "pi", sky: "ski", high: "hi", sigh: "si",
  thigh: "thi", heart: "hart", hearth: "harth", great: "grate",
  break: "brake", steak: "stake", there: "thair", where: "whair",
  their: "thair", theyre: "thair", were: "wur", word: "wurd",
  words: "wurdz", world: "wurld", work: "wurk", worth: "wurth",
  heard: "hurd", learn: "lurn", earth: "urth", dead: "ded", head: "hed",
  bread: "bred", read: "reed", lead: "leed", spread: "spred",
  thread: "thred", dread: "dred", fled: "fled", death: "deth",
  breath: "breth", friend: "frend", friends: "frendz",
  now: "nau", how: "hau", cow: "kau", vow: "vau", allow: "alau",
  brow: "brau", plough: "plau", bough: "bau", wow: "wau", somehow: "sumhau",
  though: "tho", although: "altho", through: "thru",
  rough: "ruf", tough: "tuf", enough: "enuf", cough: "kof",
  thought: "thot", bought: "bot", brought: "brot", caught: "kot",
  taught: "tot", fought: "fot", sought: "sot", ought: "ot",
  you: "yu", do: "du", to: "tu", too: "tu", two: "tu", who: "hu",
  shoe: "shu", move: "muv", prove: "pruv",
  lose: "luz", whose: "huz", blood: "blud", flood: "flud", good: "gud",
  wood: "wud", stood: "stud", could: "kud", would: "wud", should: "shud",
  door: "dor", floor: "flor", more: "mor", four: "for", pour: "por",
  your: "yor", tour: "tor", war: "wor", warm: "worm_", swarm: "sworm_",
  give: "giv", live: "liv", have: "hav", are: "ar", eyesight: "isite",
  night: "nite", light: "lite", bright: "brite", flight: "flite",
  sight: "site", might: "mite", fight: "fite", right: "rite",
  tight: "tite", height: "hite", weight: "wate", eight: "ate",
  sleigh: "slay", neigh: "nay", weigh: "way", they: "thay",
  obey: "obay", grey: "gray", prey: "pray", key: "kee", ocean: "oshun",
  heaven: "hevun", seven: "sevun", even: "eevun", woman: "wumun",
  women: "wimin", only: "oanly", pretty: "pritty", busy: "bizzy",
  sew: "so", sow: "so", blow: "blo", flow: "flo", glow: "glo",
  grow: "gro", know: "no", low: "lo", show: "sho", slow: "slo",
  snow: "sno", throw: "thro", below: "belo", tomorrow: "tomorro",
  sorrow: "sorro", shadow: "shado", window: "windo", widow: "wido",
  meadow: "medo", pillow: "pillo", willow: "willo", follow: "follo",
  hollow: "hollo", swallow: "swallo", yellow: "yello", fellow: "fello",
  mellow: "mello", arrow: "arro", narrow: "narro", sparrow: "sparro",
};

/** Map a vowel spelling (with whether it is "long" by position) to a
 *  coarse sound class. */
function nucleus(v: string, long: boolean, final: boolean, multi: boolean): string {
  switch (v) {
    case "a": return long ? "A" : "a";
    case "e": return long || final ? "E" : "e";
    case "i": return long ? "I" : "i";
    case "o": return long || final ? "O" : "o";
    case "u": return long ? "U" : "u";
    case "y": return final && multi ? "E" : "I";
    case "ai": case "ay": case "ei": case "ey": case "eigh": case "aye": return final && v === "ey" && multi ? "E" : "A";
    case "ee": case "ea": case "ie": case "ei_": case "eo": return "E";
    case "igh": case "ye": case "uy": return "I";
    case "oa": case "oe": case "ow": case "ou": case "eau": return v === "ou" && !final ? "AU" : "O";
    case "oo": case "ew": case "ue": case "ui": case "eu": return "U";
    case "oi": case "oy": return "OY";
    case "au": case "aw": return "AW";
    default: return v.toUpperCase();
  }
}

function normCoda(c: string): string {
  return c
    .replace(/gh/g, "")
    .replace(/tch/g, "ch")
    .replace(/ck/g, "k")
    .replace(/ph/g, "f")
    .replace(/mb$/, "m")
    .replace(/gn$/, "n")
    .replace(/dge$/, "j")
    .replace(/c/g, "k")
    .replace(/s/g, "z")
    .replace(/(.)\1+/g, "$1");
}

/** Rhyme of a single stressed tail: nucleus + coda. */
function tailKey(w: string, multi: boolean): string {
  if (!w) return "";
  // Collect the last vowel group (y counts as a vowel except before a vowel).
  let i = w.length - 1;
  // Trailing silent e (magic e) — "fate", "rose", "page".
  let magic = false;
  let core = w;
  if (core.length > 2 && core.endsWith("e") && !VOWELS.includes(core[core.length - 2]) &&
    /[aeiouy]/.test(core.slice(0, -2))) {
    magic = true;
    core = core.slice(0, -1);
    i = core.length - 1;
  }
  // r-coloured endings first: they behave as their own vowel classes.
  const r = core.match(/(ear|eer|ere|ier|air|are|ar|er|ir|ur|yr|or|oar|our|oor)([^aeiouy]*)$/);
  if (r && !magic) {
    const cls: Record<string, string> = {
      ear: "EER", eer: "EER", ier: "EER", ere: "EER", air: "AIR", are: "AIR",
      ar: "AR", er: "ER", ir: "ER", ur: "ER", yr: "ER", or: "OR", oar: "OR",
      our: "OR", oor: "OR",
    };
    return cls[r[1]] + "|" + normCoda(r[2]);
  }
  if (magic && /(are|ere|ire|ore|ure)$/.test(core + "e")) {
    const m = (core + "e").match(/(are|ere|ire|ore|ure)$/)![1];
    const cls: Record<string, string> = { are: "AIR", ere: "EER", ire: "IRE", ore: "OR", ure: "UR" };
    return cls[m] + "|";
  }
  // Coda: trailing consonants (treat "gh" as part of the vowel spelling).
  let j = i;
  while (j >= 0 && !VOWELS.includes(core[j])) j--;
  // "y" directly before a vowel is a consonant, so it can't end the group.
  let coda = core.slice(j + 1);
  let k = j;
  while (k >= 0 && VOWELS.includes(core[k])) k--;
  let vow = core.slice(k + 1, j + 1);
  if (vow.length > 1 && vow[0] === "y" && k >= -1) vow = vow.slice(1); // "you" handled by RESPELL
  if (coda.startsWith("gh")) { vow += "gh"; coda = coda.slice(2); }
  if (coda.startsWith("w") && vow) { vow += "w"; coda = coda.slice(1); }
  if (vow === "ie" && !multi) vow = "ye";
  // "child", "mind", "gold", "bolt": long vowels before these clusters.
  const lengthened = (vow === "i" && /^(ld|nd)$/.test(coda)) || (vow === "o" && /^(ld|lt)$/.test(coda));
  if (vow === "i" && coda === "" && w.endsWith("igh")) vow = "igh";
  if (vow === "ei" && coda === "" && w.endsWith("eigh")) vow = "eigh";
  const final = coda === "" && !magic;
  // Single-letter vowel at end of the word (open syllable) is long: "go", "me".
  const long = magic || lengthened || (final && vow.length === 1);
  if (vow === "") return normCoda(coda);
  return nucleus(vow, long, final, multi) + "|" + normCoda(coda);
}

const WEAK_SUFFIXES: [RegExp, string][] = [
  [/(tion|sion|cian|tian)s?$/, "+shun"],
  [/ing$/, "+ing"],
  [/ness$/, "+nes"],
  [/less$/, "+les"],
  [/ly$/, "+lE"],
  [/([^aeiouy])y$/, "+E"],
  [/([^aeiouy])er$/, "+er"],
  [/([^aeiouy])(?:le|el|al)$/, "+l"],
];

/** A key such that two words rhyme (approximately) iff their keys match. */
function rhymeKey(raw: string): string {
  let w = clean(raw);
  if (!w) return "";
  if (w in RESPELL) w = RESPELL[w];
  else if (w.endsWith("s") && w.length > 3 && !w.endsWith("ss")) {
    // Plural / third person: rhyme of the stem plus a final "z".
    const stem = w.endsWith("ies") && syllables(w) > 1 ? w.slice(0, -3) + "y"
      : w.endsWith("es") && /(ch|sh|x|ss|z)es$/.test(w) ? w.slice(0, -2) : w.slice(0, -1);
    if (stem in RESPELL || /[^aeiou]e$|[aeiouy]$/.test(stem) || stem.endsWith("ie")) return rhymeKey(stem) + "z";
  }
  // Silent -ed: rhyme of the stem plus a final "d" ("dimmed" ~ "untrimmed",
  // "smiled" ~ "mild").
  if (w.length > 4 && /[^aeioutd]ed$/.test(w)) {
    let stem = w.slice(0, -2);
    if (/([^aeiouy])\1$/.test(stem)) stem = stem.slice(0, -1);
    else if (/(^|[^aeiouy])[aeiou][^aeiouywx]$/.test(stem)) stem += "e";
    return rhymeKey(stem) + "d";
  }
  const n = syllables(w);
  if (n >= 2) {
    for (const [re, tag] of WEAK_SUFFIXES) {
      const m = w.match(re);
      if (!m) continue;
      // Stem keeps the consonant the regex captured ("happ|y", "summ|er").
      const cut = m[1] && /^[^aeiouy]$/.test(m[1]) ? m.index! + 1 : m.index!;
      const stem = w.slice(0, cut);
      if (!/[aeiouy]/.test(stem)) break;
      // Open stem before -tion is long: "na|tion", "mo|tion".
      const st = tag === "+shun" && VOWELS.includes(stem[stem.length - 1]) ? stem + "_" : stem;
      return tailKey(st.replace(/_$/, "e"), true) + tag;
    }
  }
  return tailKey(w, n >= 2);
}

// ─── Analysis ───────────────────────────────────────────────────────────────

interface VerseLine {
  idx: number; // line number
  start: number; // byte offset of the line start
  end: number; // byte offset of the line end (before \n)
  lastChar: number; // byte offset of the line's last character
  width: number; // display width (chars)
  syl: number;
  lastWord: string;
  lastStart: number; // byte offsets of the last word
  lastEnd: number;
  key: string;
  letter: string;
  group: number; // rhyme group index within its poem
  stanza: number;
}

interface Poem {
  lines: VerseLine[];
  headerAt: number; // byte offset to hang the header above
  form: string;
  scheme: string; // letters, stanzas separated by spaces
  groupSizes: number[];
  modeSyl: number;
}

const WORD_RE = /[A-Za-zÀ-ɏ]+(?:['’][A-Za-z]+)*/g;
const SEPARATOR_RE = /^\s*(?:-{3,}|\*{3,}|_{3,}|(?:\*\s*){3,}|~{3,}|#.*|={3,})\s*$/;

function letterFor(i: number): string {
  if (i < 26) return String.fromCharCode(65 + i);
  return String.fromCharCode(65 + (i % 26)) + String(Math.floor(i / 26));
}

function analyze(text: string): Poem[] | null {
  const blen = (s: string) => editor.utf8ByteLength(s);
  const rawLines = text.split("\n");
  if (rawLines.length > MAX_LINES) return null;
  const poems: Poem[] = [];
  let cur: Poem | null = null;
  let stanza = 0;
  let blankRun = 0;
  let off = 0;
  let inFront = rawLines[0]?.trim() === "---";
  for (let idx = 0; idx < rawLines.length; idx++) {
    const line = rawLines[idx].replace(/\r$/, "");
    const lineStart = off;
    off += blen(rawLines[idx]) + 1;
    // YAML front matter.
    if (inFront) {
      if (idx > 0 && line.trim() === "---") inFront = false;
      continue;
    }
    if (line.trim() === "") {
      blankRun++;
      if (cur) stanza++;
      // Three blank lines in a row end a poem.
      if (blankRun >= 3) cur = null;
      continue;
    }
    if (SEPARATOR_RE.test(line)) {
      cur = null;
      blankRun = 0;
      continue;
    }
    const words = [...line.matchAll(WORD_RE)];
    if (words.length === 0) continue;
    if (!cur) {
      cur = { lines: [], headerAt: lineStart, form: "", scheme: "", groupSizes: [], modeSyl: 0 };
      poems.push(cur);
      stanza = 0;
    } else if (blankRun > 0 && cur.lines.length > 0) {
      // stanza already advanced above (once per blank line); collapse
    }
    blankRun = 0;
    const last = words[words.length - 1];
    const before = line.slice(0, last.index!);
    const lastStart = lineStart + blen(before);
    let syl = 0;
    for (const m of words) syl += syllables(m[0]);
    cur.lines.push({
      idx,
      start: lineStart,
      end: lineStart + blen(line),
      lastChar: lineStart + blen(line) - blen([...line].pop() ?? ""),
      width: [...line].length,
      syl,
      lastWord: last[0],
      lastStart,
      lastEnd: lastStart + blen(last[0]),
      key: rhymeKey(last[0]),
      letter: "",
      group: -1,
      stanza,
    });
  }
  for (const p of poems) finishPoem(p);
  return poems;
}

function finishPoem(p: Poem): void {
  // Normalise stanza numbers to 0..k.
  const sMap = new Map<number, number>();
  for (const l of p.lines) {
    if (!sMap.has(l.stanza)) sMap.set(l.stanza, sMap.size);
    l.stanza = sMap.get(l.stanza)!;
  }
  // Letters in order of first appearance.
  const keyToGroup = new Map<string, number>();
  for (const l of p.lines) {
    const k = l.key || "#" + l.idx;
    if (!keyToGroup.has(k)) {
      keyToGroup.set(k, keyToGroup.size);
      p.groupSizes.push(0);
    }
    l.group = keyToGroup.get(k)!;
    p.groupSizes[l.group]++;
    l.letter = letterFor(l.group);
  }
  const parts: string[] = [];
  let s = -1;
  for (const l of p.lines) {
    if (l.stanza !== s) {
      parts.push("");
      s = l.stanza;
    }
    parts[parts.length - 1] += l.letter;
  }
  p.scheme = parts.join(" ");
  // Most common syllable count.
  const counts = new Map<number, number>();
  for (const l of p.lines) counts.set(l.syl, (counts.get(l.syl) ?? 0) + 1);
  let best = 0;
  let bestN = 0;
  for (const [syl, n] of counts) if (n > bestN || (n === bestN && syl > best)) { best = syl; bestN = n; }
  p.modeSyl = best;
  p.form = detectForm(p);
}

/** Pattern of letters with letters renamed by first appearance. */
function canon(letters: string[]): string {
  const m = new Map<string, string>();
  return letters.map((c) => {
    if (!m.has(c)) m.set(c, letterFor(m.size));
    return m.get(c)!;
  }).join("");
}

function near(n: number, target: number, slack: number): boolean {
  return Math.abs(n - target) <= slack;
}

function detectForm(p: Poem): string {
  const L = p.lines;
  const n = L.length;
  const letters = L.map((l) => l.letter);
  const flat = canon(letters);
  const syl = L.map((l) => l.syl);
  const stanzaSizes: number[] = [];
  for (const l of L) stanzaSizes[l.stanza] = (stanzaSizes[l.stanza] ?? 0) + 1;
  const allNear = (t: number, slack: number) => syl.filter((x) => near(x, t, slack)).length >= Math.ceil(n * 0.7);

  if (n === 3 && near(syl[0], 5, 0) && near(syl[1], 7, 0) && near(syl[2], 5, 0)) return "form.haiku";
  if (n === 3 && near(syl[0], 5, 1) && near(syl[1], 7, 1) && near(syl[2], 5, 1)) return "form.haiku_near";
  if (n === 5 && syl.join(",") === "5,7,5,7,7") return "form.tanka";
  if (n === 5 && /^AAB[BC]A$/.test(flat) && syl[2] < syl[0] && syl[3] < syl[4]) return "form.limerick";
  if (n === 14) {
    if (/^ABABCDCDEFEFGG$/.test(flat)) return "form.sonnet_shakespeare";
    if (/^ABBAABBA/.test(flat)) return "form.sonnet_petrarch";
    if (/^ABABBCBCCDCDEE$/.test(flat)) return "form.sonnet_spenser";
    if (/GG$|[A-Z]{12}([A-Z])\1$/.test(flat) && allNear(10, 2)) return "form.sonnet_loose";
    return allNear(10, 2) ? "form.fourteen_pentameter" : "form.fourteen";
  }
  if (n === 19 && stanzaSizes.length === 6 && /^ABA(ABA){4}ABAA$/.test(flat)) return "form.villanelle";
  if (n === 19 && stanzaSizes.length === 6) return "form.villanelle_loose";
  // Terza rima: ABA BCB CDC …
  if (n >= 6 && stanzaSizes.every((s, i) => s === 3 || (i === stanzaSizes.length - 1 && s <= 2))) {
    let ok = true;
    for (let i = 0; i + 4 < n && ok; i += 3) ok = letters[i + 1] === letters[i + 3] && letters[i] === letters[i + 2];
    if (ok) return "form.terza_rima";
  }
  // Uniform quatrains / couplets.
  const groups: string[] = [];
  let idx = 0;
  for (const s of stanzaSizes) {
    groups.push(canon(letters.slice(idx, idx + s)));
    idx += s;
  }
  const allSame = (pat: RegExp) => groups.length >= 1 && groups.every((g) => pat.test(g));
  if (stanzaSizes.every((s) => s === 4)) {
    if (allSame(/^ABAB$/)) return "form.quatrains_abab";
    if (allSame(/^A[BC]A?[BCD]?$/) && groups.every((g) => g[1] === g[3] || /^ABCB$/.test(g))) {
      if (groups.every((g) => /^ABCB$/.test(g))) return "form.ballad";
    }
    if (allSame(/^ABBA$/)) return "form.quatrains_abba";
    if (allSame(/^AABB$/)) return "form.quatrains_aabb";
    return "form.quatrains";
  }
  if (n >= 4 && n % 2 === 0 && /^(?:(.)\1)+$/.test(letters.join("").replace(/(.)(?=.)/g, "$1").replace(/[\s]/g, "")) &&
    canon(letters) === Array.from({ length: n / 2 }, (_, i) => letterFor(i) + letterFor(i)).join("")) {
    return allNear(10, 1) ? "form.heroic_couplets" : "form.couplets";
  }
  const rhymed = p.groupSizes.filter((g) => g >= 2).reduce((a, b) => a + b, 0);
  if (n >= 4 && rhymed <= n * 0.25) return allNear(10, 1) ? "form.blank_verse" : "form.free_verse";
  return "form.rhymed_verse";
}

// ─── Painting ───────────────────────────────────────────────────────────────

const enabled = new Set<number>();
const runs = new Map<number, number>();
const lastPoems = new Map<number, Poem[]>();

function color(i: number): RGB {
  return RHYME_COLORS[i % RHYME_COLORS.length];
}

function clear(bufferId: number): void {
  editor.clearNamespace(bufferId, NS);
  editor.clearLineIndicators(bufferId, NS);
  editor.removeVirtualTextsByPrefix(bufferId, VT_PREFIX);
  editor.clearVirtualTextNamespace(bufferId, NS_HEAD);
}

function syllableColor(p: Poem, l: VerseLine, form: string): RGB {
  if (form === "form.haiku" || form === "form.haiku_near") {
    const want = [5, 7, 5][p.lines.indexOf(l)];
    return l.syl === want ? OK : OFF;
  }
  if (form === "form.tanka") {
    const want = [5, 7, 5, 7, 7][p.lines.indexOf(l)];
    return l.syl === want ? OK : OFF;
  }
  if (form === "form.limerick") {
    // Long lines 1, 2, 5 (7–10 syllables); short lines 3, 4 (4–7).
    const i = p.lines.indexOf(l);
    const [lo, hi] = i === 2 || i === 3 ? [4, 7] : [7, 10];
    return l.syl >= lo && l.syl <= hi ? DIM : OFF;
  }
  if (form.startsWith("form.sonnet") || form === "form.fourteen_pentameter" ||
    form === "form.heroic_couplets" || form === "form.blank_verse") {
    return Math.abs(l.syl - 10) >= 2 ? OFF : DIM;
  }
  if (p.lines.length < 3) return DIM;
  return Math.abs(l.syl - p.modeSyl) >= 2 ? OFF : DIM;
}

function headerText(p: Poem): string {
  const avg = p.lines.reduce((a, l) => a + l.syl, 0) / Math.max(1, p.lines.length);
  const parts = [
    editor.t(p.form),
    editor.t("head.lines", { n: String(p.lines.length) }),
    p.scheme.length <= 40 ? p.scheme : p.scheme.slice(0, 39) + "…",
    editor.t("head.syllables", { n: avg.toFixed(1) }),
  ];
  return "❦ " + parts.join("  ·  ");
}

async function refresh(bufferId: number): Promise<void> {
  if (!enabled.has(bufferId)) return;
  const run = (runs.get(bufferId) ?? 0) + 1;
  runs.set(bufferId, run);
  const info = editor.getBufferInfo(bufferId);
  if (!info) return;
  const text = await editor.getBufferText(bufferId);
  if (runs.get(bufferId) !== run || !enabled.has(bufferId)) return;
  const poems = analyze(text);
  clear(bufferId);
  if (poems === null) {
    enabled.delete(bufferId);
    lastPoems.delete(bufferId);
    editor.setStatus(editor.t("status.too_long", { n: String(MAX_LINES) }));
    return;
  }
  lastPoems.set(bufferId, poems);
  if (poems.length === 0) return;
  const cfg = (editor.getPluginConfig() ?? {}) as { column?: number; headers?: boolean; tint?: boolean; bars?: boolean };
  const labelWidth = 3 + (cfg.bars === false ? 0 : BAR_MAX + 2);
  for (const p of poems) {
    let widest = 0;
    for (const l of p.lines) widest = Math.max(widest, l.width);
    const column = cfg.column && cfg.column > 0 ? cfg.column : Math.min(widest + 4, 100) + labelWidth;
    if (cfg.headers !== false && p.lines.length >= 2) {
      editor.addVirtualLine(bufferId, p.headerAt, headerText(p), {
        fg: HEAD,
        textOverlays: [{ start: 0, end: editor.utf8ByteLength("❦"), fg: [236, 122, 132] }],
      }, true, NS_HEAD, 0);
    }
    for (const l of p.lines) {
      const rhymes = p.groupSizes[l.group] >= 2;
      const rc = rhymes ? color(l.group) : DIM;
      const shown = Math.min(l.syl, BAR_MAX);
      const bar = cfg.bars === false ? "" : " " + "▪".repeat(shown) + (l.syl > BAR_MAX ? "+" : " ").padEnd(BAR_MAX - shown + 1, " ");
      const num = String(l.syl).padStart(3, " ") + bar;
      const pad = Math.max(column, l.width + 2 + labelWidth);
      editor.setLineIndicator(bufferId, l.idx, NS, l.letter.slice(0, 1), rc[0], rc[1], rc[2], 50);
      // Anchored after the last character rather than before the newline,
      // so the final line of a file without a trailing newline gets one too.
      editor.addVirtualTextStyled(bufferId, `${VT_PREFIX}${l.idx}`, l.lastChar, num, {
        fg: syllableColor(p, l, p.form),
        padToColumn: pad,
      }, false);
      if (rhymes && cfg.tint !== false) {
        editor.addOverlay(bufferId, NS, l.lastStart, l.lastEnd, { fg: rc, underline: true });
      }
    }
  }
}

function poemAtCursor(bufferId: number): Poem | null {
  const poems = lastPoems.get(bufferId) ?? [];
  const pos = editor.getCursorPosition();
  let found: Poem | null = null;
  for (const p of poems) if (p.lines.length && p.lines[0].start <= pos) found = p;
  return found ?? poems[0] ?? null;
}

// ─── Wiring ─────────────────────────────────────────────────────────────────

function autoExtensions(): string[] {
  const cfg = (editor.getPluginConfig() ?? {}) as { extensions?: string[] };
  return cfg.extensions ?? [".poem", ".poems", ".verse", ".lyrics", ".lyric", ".haiku", ".sonnet"];
}

function maybeAuto(bufferId: number): void {
  const info = editor.getBufferInfo(bufferId);
  if (!info || info.is_virtual || !info.path) return;
  const lower = info.path.toLowerCase();
  if (autoExtensions().some((e) => lower.endsWith(e.toLowerCase())) && !enabled.has(bufferId)) {
    enabled.add(bufferId);
    void refresh(bufferId);
  }
}

editor.on("buffer_modified", (d) => {
  if (enabled.has(d.buffer_id)) void refresh(d.buffer_id);
});
editor.on("after_file_open", (d) => maybeAuto(d.buffer_id));
editor.on("buffer_activated", (d) => maybeAuto(d.buffer_id));
editor.on("buffer_closed", (d) => {
  enabled.delete(d.buffer_id);
  runs.delete(d.buffer_id);
  lastPoems.delete(d.buffer_id);
});
editor.on("config_changed", () => {
  for (const id of enabled) void refresh(id);
});

registerHandler("scansion_toggle", async () => {
  const id = editor.getActiveBufferId();
  if (enabled.has(id)) {
    enabled.delete(id);
    clear(id);
    editor.setStatus(editor.t("status.off"));
    return;
  }
  enabled.add(id);
  await refresh(id);
  if (!enabled.has(id)) return; // too long; refresh said so
  const poems = lastPoems.get(id) ?? [];
  if (poems.length === 0) editor.setStatus(editor.t("status.no_verse"));
  else editor.setStatus(editor.t("status.on", { n: String(poems.length) }));
});

registerHandler("scansion_describe", async () => {
  const id = editor.getActiveBufferId();
  if (!enabled.has(id)) {
    enabled.add(id);
    await refresh(id);
  }
  const p = poemAtCursor(id);
  if (!p) {
    editor.setStatus(editor.t("status.no_verse"));
    return;
  }
  const counts = p.lines.map((l) => l.syl).join("-");
  editor.setStatus(editor.t("status.describe", {
    form: editor.t(p.form),
    scheme: p.scheme,
    counts: counts.length <= 60 ? counts : counts.slice(0, 59) + "…",
  }));
});

registerHandler("scansion_rhymes_here", async () => {
  const id = editor.getActiveBufferId();
  if (!enabled.has(id)) {
    enabled.add(id);
    await refresh(id);
  }
  const pos = editor.getCursorPosition();
  const poems = lastPoems.get(id) ?? [];
  for (const p of poems) {
    const l = p.lines.find((x) => pos >= x.start && pos <= x.end);
    if (!l) continue;
    const mates = p.lines.filter((x) => x.group === l.group && x !== l).map((x) => x.lastWord);
    editor.setStatus(mates.length
      ? editor.t("status.rhymes", { word: l.lastWord, letter: l.letter, mates: [...new Set(mates)].join(", ") })
      : editor.t("status.orphan", { word: l.lastWord, letter: l.letter }));
    return;
  }
  editor.setStatus(editor.t("status.not_on_verse"));
});

editor.registerCommand("%cmd.toggle", "%cmd.toggle_desc", "scansion_toggle", null);
editor.registerCommand("%cmd.describe", "%cmd.describe_desc", "scansion_describe", null);
editor.registerCommand("%cmd.rhymes", "%cmd.rhymes_desc", "scansion_rhymes_here", null);

editor.defineConfigStringArray("extensions", {
  default: [".poem", ".poems", ".verse", ".lyrics", ".lyric", ".haiku", ".sonnet"],
  description: "File extensions that open with the verse margin already on.",
});
editor.defineConfigInteger("column", {
  default: 0,
  description: "Column where the syllable/rhyme margin ends. 0 = just right of the longest line.",
});
editor.defineConfigBoolean("headers", {
  default: true,
  description: "Show a one-line header above each poem naming its form and rhyme scheme.",
});
editor.defineConfigBoolean("bars", {
  default: true,
  description: "Draw a small bar of beats (one block per syllable) next to each count, so the poem's line lengths show as a shape.",
});
editor.defineConfigBoolean("tint", {
  default: true,
  description: "Tint rhyming end-words with their rhyme's colour.",
});

for (const b of editor.listBuffers()) if (!b.is_virtual) maybeAuto(b.id);
editor.debug("Scansion plugin loaded");
