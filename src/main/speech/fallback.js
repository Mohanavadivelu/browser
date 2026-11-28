// @ts-check
'use strict';

// Words neither dictionary has (names, rare words, new coinages). misaki leaves these to eSpeak;
// here they are guessed instead, most reliable first:
//   1. a compound of known words ("lighthousekeeper" = lighthouse + keeper);
//   2. a known word with a common beginning or ending ("unfriendliness", "keeperless");
//   3. English spelling rules, with the stress on the first syllable (or the one before -tion,
//      -ic...).
// The result uses only Kokoro's American phoneme set. Anything still wrong can be fixed in
// Settings > Read aloud > Pronunciations.
const PRIMARY = 'ˈ';
const SECONDARY = 'ˌ';
const VOWEL_PHONEMES = new Set('AIOWYaiuæɑəɛɜɪʊʌɔᵻ');

const PREFIXES = [
  ['under', 'ˌʌndəɹ'], ['over', 'ˌOvəɹ'], ['inter', 'ˌɪntəɹ'], ['super', 'ˌsupəɹ'], ['multi', 'ˌmʌlti'], ['anti', 'ˌænti'],
  ['semi', 'ˌsɛmi'], ['non', 'ˌnɑn'], ['out', 'ˌWt'], ['mis', 'ˌmɪs'], ['dis', 'ˌdɪs'], ['pre', 'ˌpɹi'], ['sub', 'ˌsʌb'],
  ['un', 'ˌʌn'], ['re', 'ˌɹi'],
];
const SUFFIXES = [
  ['ization', 'əzˈAʃən'], ['isation', 'əzˈAʃən'], ['fulness', 'fəlnəs'], ['lessness', 'ləsnəs'], ['iness', 'inəs'], ['ness', 'nəs'],
  ['less', 'ləs'], ['ful', 'fəl'], ['ment', 'mənt'], ['ship', 'ʃɪp'], ['hood', 'hʊd'], ['wards', 'wəɹdz'], ['ward', 'wəɹd'],
  ['able', 'əbəl'], ['ible', 'əbəl'], ['ily', 'əli'], ['ly', 'li'], ['ist', 'ɪst'], ['ism', 'ɪzəm'], ['ize', 'Iz'], ['ise', 'Iz'],
  ['ish', 'ɪʃ'], ['ers', 'əɹz'], ['er', 'əɹ'], ['ology', 'ˈɑləʤi'], ['like', 'lIk'],
];

// Spelling rules: [letters, phonemes], longest first; vowels are worked out separately.
const CONSONANT_RULES = [
  ['tch', 'ʧ'], ['dge', 'ʤ'], ['sch', 'sk'], ['tion', 'ʃən'], ['sion', 'ʒən'], ['cious', 'ʃəs'], ['tious', 'ʃəs'], ['ture', 'ʧəɹ'],
  ['ph', 'f'], ['sh', 'ʃ'], ['ch', 'ʧ'], ['th', 'θ'], ['ck', 'k'], ['ng', 'ŋ'], ['qu', 'kw'], ['wh', 'w'], ['gh', ''],
  ['dg', 'ʤ'], ['x', 'ks'], ['j', 'ʤ'], ['q', 'k'], ['z', 'z'], ['v', 'v'], ['w', 'w'], ['b', 'b'], ['d', 'd'], ['f', 'f'],
  ['h', 'h'], ['k', 'k'], ['l', 'l'], ['m', 'm'], ['n', 'n'], ['p', 'p'], ['r', 'ɹ'], ['t', 't'],
];
const VOWEL_TEAMS = [
  ['eigh', 'A'], ['augh', 'ɔ'], ['ough', 'O'], ['igh', 'I'], ['ee', 'i'], ['ea', 'i'], ['oo', 'u'], ['ou', 'W'], ['ow', 'O'],
  ['oi', 'Y'], ['oy', 'Y'], ['ai', 'A'], ['ay', 'A'], ['au', 'ɔ'], ['aw', 'ɔ'], ['oa', 'O'], ['ie', 'i'], ['ei', 'A'],
  ['ey', 'A'], ['ue', 'u'], ['ew', 'u'], ['ui', 'u'],
];
const LONG = { a: 'A', e: 'i', i: 'I', o: 'O', u: 'u', y: 'I' };
const SHORT = { a: 'æ', e: 'ɛ', i: 'ɪ', o: 'ɑ', u: 'ʌ', y: 'ɪ' };
const R_COLOURED = { a: 'ɑɹ', o: 'ɔɹ', e: 'ɜɹ', i: 'ɜɹ', u: 'ɜɹ', y: 'ɜɹ' };
const isVowelLetter = (c) => c !== '' && 'aeiouy'.includes(c);
// c and g are soft before e, i and y ("city", "gem").
const softens = (c) => c !== '' && 'eiy'.includes(c);

// Splits a word into units: consonant sounds and vowel sounds (each vowel unit is one syllable).
function sounds(word) {
  const units = [];
  let i = 0;
  const at = (k) => word[k] ?? '';
  while (i < word.length) {
    const rest = word.slice(i);
    const c = word[i];
    // A silent final e (after a consonant, in a word with another vowel).
    if (c === 'e' && i === word.length - 1 && i > 1 && !isVowelLetter(at(i - 1)) && /[aeiouy]/.test(word.slice(0, i - 1))) break;
    // -le at the end after a consonant: "able" -> əl.
    if (rest === 'le' && i > 0 && !isVowelLetter(at(i - 1))) {
      units.push({ vowel: true, ps: 'ə', reducible: false }, { vowel: false, ps: 'l' });
      break;
    }
    if (c === 'y' && i === 0) {
      units.push({ vowel: false, ps: 'j' });
      i += 1;
      continue;
    }
    const team = VOWEL_TEAMS.find(([letters]) => rest.startsWith(letters));
    if (team) {
      units.push({ vowel: true, ps: team[1], reducible: false });
      i += team[0].length;
      continue;
    }
    if (isVowelLetter(c)) {
      // y at the end of a word of more than one syllable: "happy" -> i.
      if (c === 'y' && i === word.length - 1 && units.some((u) => u.vowel)) {
        units.push({ vowel: true, ps: 'i', reducible: false });
        i += 1;
        continue;
      }
      if (at(i + 1) === 'r' && !isVowelLetter(at(i + 2))) {
        units.push({ vowel: true, ps: R_COLOURED[c], reducible: c !== 'a' && c !== 'o', letter: c });
        i += at(i + 2) === 'r' ? 3 : 2;
        continue;
      }
      // Long in an open syllable (one consonant, then a vowel) or before a silent final e.
      const next = at(i + 1);
      const after = at(i + 2);
      const open = (next && !isVowelLetter(next) && (isVowelLetter(after) || (after === '' && false))) || next === '';
      const magicE = next && !isVowelLetter(next) && after === 'e' && i + 3 === word.length;
      units.push({ vowel: true, ps: open || magicE ? LONG[c] : SHORT[c], reducible: !(open || magicE), letter: c });
      i += 1;
      continue;
    }
    if (c === 'c' && !/^c[hk]/.test(rest)) {
      units.push({ vowel: false, ps: softens(at(i + 1)) ? 's' : 'k' });
      i += at(i + 1) === 'c' && !softens(at(i + 2)) ? 2 : 1;
      continue;
    }
    if (c === 'g' && !rest.startsWith('gh')) {
      units.push({ vowel: false, ps: softens(at(i + 1)) && i > 0 ? 'ʤ' : 'ɡ' });
      i += at(i + 1) === 'g' ? 2 : 1;
      continue;
    }
    if (c === 's' && !/^s(?:h|ch)/.test(rest) && !rest.startsWith('sion')) {
      units.push({ vowel: false, ps: i > 0 && isVowelLetter(at(i - 1)) && isVowelLetter(at(i + 1)) ? 'z' : 's' });
      i += at(i + 1) === 's' ? 2 : 1;
      continue;
    }
    if (i === 0 && (rest.startsWith('kn') || rest.startsWith('gn') || rest.startsWith('wr') || rest.startsWith('ps'))) {
      units.push({ vowel: false, ps: { k: 'n', g: 'n', w: 'ɹ', p: 's' }[c] });
      i += 2;
      continue;
    }
    if (rest === 'mb') {
      units.push({ vowel: false, ps: 'm' });
      break;
    }
    const rule = CONSONANT_RULES.find(([letters]) => rest.startsWith(letters));
    if (rule) {
      const vowelRule = /[aeiou]/.test(rule[0]);
      units.push({ vowel: vowelRule, ps: rule[1], reducible: false, fixed: vowelRule });
      // A doubled consonant is said once.
      i += rule[0].length;
      if (!vowelRule && rule[0].length === 1 && word[i] === rule[0]) i += 1;
      continue;
    }
    i += 1; // a letter with no sound of its own
  }
  return units;
}

const STRESS_BEFORE = ['tion', 'sion', 'ic', 'ical', 'ity', 'ian', 'ious'];

// The guess from spelling: stress one syllable, reduce the short vowels of the others.
function spell(word) {
  const units = sounds(word);
  const syllables = units.map((u, i) => (u.vowel && u.ps && !u.fixed ? i : -1)).filter((i) => i !== -1);
  if (!syllables.length) return units.map((u) => u.ps).join('') || null;
  let stressed = syllables[0];
  const ending = STRESS_BEFORE.find((suffix) => word.endsWith(suffix));
  if (ending && syllables.length > 2) {
    const endingSyllables = ending === 'ical' ? 2 : 1;
    stressed = syllables[Math.max(0, syllables.length - endingSyllables - 1)];
  }
  return units.map((u, i) => {
    if (i === stressed) return PRIMARY + u.ps;
    if (u.vowel && u.reducible && syllables.length > 1) return u.letter === 'i' || u.letter === 'y' ? 'ɪ' : u.letter === 'e' || u.letter === 'u' || u.letter === 'a' || u.letter === 'o' ? (u.ps.endsWith('ɹ') ? 'əɹ' : 'ə') : u.ps;
    return u.ps;
  }).join('');
}

// Short forms misaki leaves to eSpeak. "St." is a saint before a name and a street after one.
const ABBREVIATIONS = {
  ctrl: 'kəntɹˈOl', esc: 'əskˈAp', alt: 'ˈɔlt', del: 'dᵻlˈit', etc: 'ˌɛtsˈɛTəɹə', mt: 'mˈWnt', approx: 'əpɹˈɑksəmətli',
  dept: 'dᵻpˈɑɹtmənt', govt: 'ɡˈʌvəɹnmənt', jr: 'ʤˈunjəɹ', sr: 'sˈinjəɹ', ave: 'ˈævənˌu', blvd: 'bˈʊləvˌɑɹd', rd: 'ɹˈOd',
};
function abbreviation(text, next) {
  const key = String(text).toLowerCase().replace(/\.+$/, '');
  if (key === 'st') return /^\p{Lu}/u.test(next ?? '') ? 'sənt' : 'stɹˈit';
  return Object.prototype.hasOwnProperty.call(ABBREVIATIONS, key) ? ABBREVIATIONS[key] : null;
}

const demote = (ps) => ps.replaceAll(PRIMARY, SECONDARY);

// The guesses are made in American sounds; British voices use their own set (no æ, O or flap T).
function toBritish(ps) {
  return ps
    .replace(/ɑɹ/g, 'ɑː').replace(/ɔɹ/g, 'ɔː').replace(/ɜɹ/g, 'ɜː').replace(/əɹ(?=$|[^aeiouAIOWYæɑəɛɪʊʌɔᵻ])/g, 'ə')
    .replace(/ɑ/g, 'ɒ').replace(/ɒː/g, 'ɑː').replace(/æ/g, 'a').replace(/O/g, 'Q').replace(/T/g, 't')
    .replace(/i(?!ː)/g, 'iː').replace(/u(?!ː)/g, 'uː').replace(/ᵻ/g, 'ɪ');
}
const hasVowel = (ps) => [...ps].some((c) => VOWEL_PHONEMES.has(c));

function guessWord(text, lexicon) {
  const ps = guessAmerican(text, lexicon);
  if (ps && ps.startsWith(' ')) return ps.slice(1);
  return ps && lexicon.british ? toBritish(ps) : ps;
}

function guessAmerican(text, lexicon) {
  const word = text.toLowerCase().replace(/[‘’]/g, "'");
  if (!/^[a-z']+$/.test(word)) return null;
  // No vowels ("fps", "mmHg"): said letter by letter (already in the voice's own sounds).
  if (!/[aeiouy]/.test(word) && word.length <= 6) {
    const letters = lexicon.getNNP(word.toUpperCase())[0];
    return letters && lexicon.british ? ` ${letters}` : letters;
  }
  // Known pieces come from the voice's own dictionary; they are marked so they aren't converted.
  const known = (piece) => {
    if (piece.length < 3) return null;
    const [ps] = lexicon.getWord(piece, null, null, { futureVowel: null, futureTo: false });
    return ps && hasVowel(ps) ? ps : null;
  };
  // 1. Two known words, the longest first part first.
  for (let cut = word.length - 3; cut >= 3; cut -= 1) {
    const first = known(word.slice(0, cut));
    const second = first && known(word.slice(cut));
    if (first && second) return first + demote(second);
  }
  // 2. A known word with a beginning or an ending.
  for (const [prefix, ps] of PREFIXES) {
    if (!word.startsWith(prefix) || word.length - prefix.length < 3) continue;
    const rest = known(word.slice(prefix.length)) ?? guessSuffixed(word.slice(prefix.length), known);
    if (rest) return ps + rest;
  }
  const suffixed = guessSuffixed(word, known);
  if (suffixed) return suffixed;
  // 3. Spelling rules, with -s, -ed and -ing said as English says them.
  const plain = word.replace(/'/g, '');
  const ending = /^(.{3,}?)(ing|ed|es|s)$/.exec(plain);
  if (ending && !/(ss|us|is)$/.test(plain)) {
    const [, stem, suffix] = ending;
    const base = spell(suffix === 'es' && !/(s|z|x|ch|sh)$/.test(stem) ? `${stem}e` : stem);
    if (base) {
      if (suffix === 'ing') return lexicon.ing(base) ?? `${base}ɪŋ`;
      if (suffix === 'ed') return lexicon.ed(base);
      return lexicon.s(base);
    }
  }
  return spell(plain);
}

function guessSuffixed(word, known) {
  for (const [suffix, ps] of SUFFIXES) {
    if (!word.endsWith(suffix) || word.length - suffix.length < 3) continue;
    const stem = word.slice(0, -suffix.length);
    const base = known(stem) ?? known(`${stem}e`) ?? (stem.endsWith('i') ? known(`${stem.slice(0, -1)}y`) : null) ??
      (stem.length > 3 && stem.at(-1) === stem.at(-2) ? known(stem.slice(0, -1)) : null);
    if (base) return ps.includes(PRIMARY) ? demote(base) + ps : base + ps;
  }
  return null;
}

module.exports = { guessWord, spell, abbreviation, toBritish };
