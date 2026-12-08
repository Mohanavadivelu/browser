'use strict';

// English text to Kokoro phonemes: a JavaScript port of misaki's English G2P (misaki/en.py,
// Apache 2.0, by hexgrad), with its American and British dictionaries. Two parts differ:
// spaCy's tokenizer and part-of-speech tagger are replaced by a small tokenizer and a tagger that
// looks at the word before (enough for "to read" / "was read", "a record" / "to record"), and
// words in neither dictionary go to `fallback.js` (compounds, then spelling rules) instead of
// eSpeak.
const fs = require('node:fs');
const path = require('node:path');
const numbers = require('./numbers');
const { guessWord, abbreviation, toBritish } = require('./fallback');

const DATA = path.join(__dirname, 'data');

// ---------- From misaki ----------
const DIPHTHONGS = new Set('AIOQWYʤʧ');
const stressWeight = (ps) => (ps ? [...ps].reduce((n, c) => n + (DIPHTHONGS.has(c) ? 2 : 1), 0) : 0);

const SUBTOKEN_REGEX = /^['‘’]+|\p{Lu}(?=\p{Lu}\p{Ll})|(?:^-)?(?:\d?[,.]?\d)+|[-_]+|['‘’]{2,}|\p{L}*?(?:['‘’]\p{L})*?\p{Ll}(?=\p{Lu})|\p{L}+(?:['‘’]\p{L})*|[^-_\p{L}'‘’\d]|['‘’]+$/gu;
const subtokenize = (word) => [...word.matchAll(SUBTOKEN_REGEX)].map((match) => match[0]);
const LINK_REGEX = /\[([^\]]+)\]\(([^)]*)\)/g;

const SUBTOKEN_JUNKS = new Set("',-._‘’/");
const PUNCTS = new Set(';:,.!?—…"“”');
const NON_QUOTE_PUNCTS = new Set([...PUNCTS].filter((p) => !'"“”'.includes(p)));
const PUNCT_TAGS = new Set(['.', ',', '-LRB-', '-RRB-', '``', '""', "''", ':', '$', '#', 'NFP']);
const PUNCT_TAG_PHONEMES = { '-LRB-': '(', '-RRB-': ')', '``': '“', '""': '”', "''": '”' };
const LEXICON_ORDS = new Set([39, 45, ...Array.from({ length: 26 }, (_, i) => 65 + i), ...Array.from({ length: 26 }, (_, i) => 97 + i)]);
const CONSONANTS = new Set('bdfhjklmnpstvwzðŋɡɹɾʃʒʤʧθ');
const US_TAUS = new Set('AIOWYiuæɑəɛɪɹʊʌ');
const CURRENCIES = { $: ['dollar', 'cent'], '£': ['pound', 'pence'], '€': ['euro', 'cent'] };
const ORDINALS = new Set(['st', 'nd', 'rd', 'th']);
const ADD_SYMBOLS = { '.': 'dot', '/': 'slash' };
const SYMBOLS = { '%': 'percent', '&': 'and', '+': 'plus', '@': 'at' };
const PRIMARY = 'ˈ';
const SECONDARY = 'ˌ';
const STRESSES = new Set([SECONDARY, PRIMARY]);
const VOWELS = new Set('AIOQWYaiuæɑɒɔəɛɜɪʊʌᵻ');

const isAlpha = (text) => text.length > 0 && /^\p{L}+$/u.test(text);
const isDigit = (text) => /^[0-9]+$/.test(text);
const lower = (text) => text.toLowerCase();
const upper = (text) => text.toUpperCase();
const capitalize = (text) => (text ? text[0].toUpperCase() + text.slice(1).toLowerCase() : text);
const hasAny = (text, set) => [...text].some((c) => set.has(c));

function applyStress(ps, stress) {
  const restress = (value) => {
    const ips = [...value].map((p, i) => [i, p]);
    for (const [i, p] of ips.slice()) {
      if (!STRESSES.has(p)) continue;
      const next = ips.slice(i).find(([, v]) => VOWELS.has(v));
      if (next) ips[i] = [next[0] - 0.5, p];
    }
    return ips.sort((a, b) => a[0] - b[0]).map(([, p]) => p).join('');
  };
  if (stress === null || stress === undefined || ps === null || ps === undefined) return ps;
  if (stress < -1) return ps.replaceAll(PRIMARY, '').replaceAll(SECONDARY, '');
  if (stress === -1 || ((stress === 0 || stress === -0.5) && ps.includes(PRIMARY))) return ps.replaceAll(SECONDARY, '').replaceAll(PRIMARY, SECONDARY);
  if ([0, 0.5, 1].includes(stress) && !hasAny(ps, STRESSES)) {
    if (!hasAny(ps, VOWELS)) return ps;
    return restress(SECONDARY + ps);
  }
  if (stress >= 1 && !ps.includes(PRIMARY) && ps.includes(SECONDARY)) return ps.replaceAll(SECONDARY, PRIMARY);
  if (stress > 1 && !hasAny(ps, STRESSES)) {
    if (!hasAny(ps, VOWELS)) return ps;
    return restress(PRIMARY + ps);
  }
  return ps;
}

function parentTag(tag) {
  if (tag === null || tag === undefined) return tag;
  if (tag.startsWith('VB')) return 'VERB';
  if (tag.startsWith('NN')) return 'NOUN';
  if (tag.startsWith('ADV') || tag.startsWith('RB')) return 'ADV';
  if (tag.startsWith('ADJ') || tag.startsWith('JJ')) return 'ADJ';
  return tag;
}

function growDictionary(dictionary) {
  const grown = {};
  for (const [key, value] of Object.entries(dictionary)) {
    if (key.length < 2) continue;
    if (key === lower(key)) {
      if (key !== capitalize(key)) grown[capitalize(key)] = value;
    } else if (key === capitalize(key)) {
      grown[lower(key)] = value;
    }
  }
  return Object.assign(grown, dictionary);
}

const has = (object, key) => Object.prototype.hasOwnProperty.call(object, key);

class Lexicon {
  constructor(british) {
    this.british = british;
    this.capStresses = [0.5, 2];
    const read = (name) => JSON.parse(fs.readFileSync(path.join(DATA, `${british ? 'gb' : 'us'}_${name}.json`), 'utf8'));
    this.golds = growDictionary(read('gold'));
    this.silvers = growDictionary(read('silver'));
  }

  gold(word) { return has(this.golds, word) ? this.golds[word] : undefined; }

  silver(word) { return has(this.silvers, word) ? this.silvers[word] : undefined; }

  getNNP(word) {
    const ps = [...word].filter((c) => isAlpha(c)).map((c) => this.gold(upper(c)));
    if (ps.some((p) => p === undefined || typeof p !== 'string')) return [null, null];
    const joined = applyStress(ps.join(''), 0);
    const at = joined.lastIndexOf(SECONDARY);
    return [at === -1 ? joined : `${joined.slice(0, at)}${PRIMARY}${joined.slice(at + 1)}`, 3];
  }

  getSpecialCase(word, tag, stress, ctx) {
    const stripped = word.replace(/^\.+|\.+$/g, '');
    if (tag === 'ADD' && has(ADD_SYMBOLS, word)) return this.lookup(ADD_SYMBOLS[word], null, -0.5, ctx);
    if (has(SYMBOLS, word)) return this.lookup(SYMBOLS[word], null, null, ctx);
    if (stripped.includes('.') && isAlpha(word.replaceAll('.', '')) && Math.max(...word.split('.').map((part) => part.length)) < 3) return this.getNNP(word);
    if (word === 'a' || word === 'A') return [tag === 'DT' ? 'ɐ' : 'ˈA', 4];
    if (['am', 'Am', 'AM'].includes(word)) {
      if (tag?.startsWith('NN')) return this.getNNP(word);
      if (ctx.futureVowel === null || word !== 'am' || (stress && stress > 0)) return [this.gold('am'), 4];
      return ['ɐm', 4];
    }
    if (['an', 'An', 'AN'].includes(word)) {
      if (word === 'AN' && tag?.startsWith('NN')) return this.getNNP(word);
      return ['ɐn', 4];
    }
    if (word === 'I' && tag === 'PRP') return [`${SECONDARY}I`, 4];
    if (['by', 'By', 'BY'].includes(word) && parentTag(tag) === 'ADV') return ['bˈI', 4];
    if (word === 'to' || word === 'To' || (word === 'TO' && (tag === 'TO' || tag === 'IN'))) {
      return [ctx.futureVowel === null ? this.gold('to') : ctx.futureVowel ? 'tʊ' : 'tə', 4];
    }
    if (word === 'in' || word === 'In' || (word === 'IN' && tag !== 'NNP')) {
      return [`${ctx.futureVowel === null || tag !== 'IN' ? PRIMARY : ''}ɪn`, 4];
    }
    if (word === 'the' || word === 'The' || (word === 'THE' && tag === 'DT')) return [ctx.futureVowel === true ? 'ði' : 'ðə', 4];
    if (tag === 'IN' && /^vs\.?$/i.test(word)) return this.lookup('versus', null, null, ctx);
    if (['used', 'Used', 'USED'].includes(word)) {
      const used = this.gold('used');
      return [(tag === 'VBD' || tag === 'JJ') && ctx.futureTo ? used.VBD : used.DEFAULT, 4];
    }
    return [null, null];
  }

  isKnown(word, tag) {
    if (this.gold(word) !== undefined || has(SYMBOLS, word) || this.silver(word) !== undefined) return true;
    if (!isAlpha(word) || ![...word].every((c) => LEXICON_ORDS.has(c.charCodeAt(0)))) return false;
    if (word.length === 1) return true;
    if (word === upper(word) && this.gold(lower(word)) !== undefined) return true;
    return word.slice(1) === upper(word.slice(1));
  }

  lookup(word, tag, stress, ctx) {
    let isNNP = null;
    if (word === upper(word) && this.gold(word) === undefined) {
      word = lower(word);
      isNNP = tag === 'NNP';
    }
    let ps = this.gold(word);
    let rating = 4;
    if (ps === undefined && !isNNP) {
      ps = this.silver(word);
      rating = 3;
    }
    if (ps !== null && typeof ps === 'object') {
      let use = tag;
      if (ctx && ctx.futureVowel === null && has(ps, 'None')) use = 'None';
      else if (!has(ps, use)) use = parentTag(use);
      ps = has(ps, use) ? ps[use] : ps.DEFAULT;
    }
    if (ps === undefined || ps === null || (isNNP && !ps.includes(PRIMARY))) {
      const [nnp, nnpRating] = this.getNNP(word);
      if (nnp !== null) return [nnp, nnpRating];
    }
    if (ps === undefined) ps = null;
    return [applyStress(ps, stress), rating];
  }

  s(stem) {
    if (!stem) return null;
    const last = stem.at(-1);
    if ('ptkfθ'.includes(last)) return `${stem}s`;
    if ('szʃʒʧʤ'.includes(last)) return `${stem}${this.british ? 'ɪ' : 'ᵻ'}z`;
    return `${stem}z`;
  }

  stemS(word, tag, stress, ctx) {
    if (word.length < 3 || !word.endsWith('s')) return [null, null];
    let stem;
    if (!word.endsWith('ss') && this.isKnown(word.slice(0, -1), tag)) stem = word.slice(0, -1);
    else if ((word.endsWith("'s") || (word.length > 4 && word.endsWith('es') && !word.endsWith('ies'))) && this.isKnown(word.slice(0, -2), tag)) stem = word.slice(0, -2);
    else if (word.length > 4 && word.endsWith('ies') && this.isKnown(`${word.slice(0, -3)}y`, tag)) stem = `${word.slice(0, -3)}y`;
    else return [null, null];
    const [ps, rating] = this.lookup(stem, tag, stress, ctx);
    return [this.s(ps), rating];
  }

  ed(stem) {
    if (!stem) return null;
    const last = stem.at(-1);
    if ('pkfθʃsʧ'.includes(last)) return `${stem}t`;
    if (last === 'd') return `${stem}${this.british ? 'ɪ' : 'ᵻ'}d`;
    if (last !== 't') return `${stem}d`;
    if (this.british || stem.length < 2) return `${stem}ɪd`;
    if (US_TAUS.has(stem.at(-2))) return `${stem.slice(0, -1)}ɾᵻd`;
    return `${stem}ᵻd`;
  }

  stemEd(word, tag, stress, ctx) {
    if (word.length < 4 || !word.endsWith('d')) return [null, null];
    let stem;
    if (!word.endsWith('dd') && this.isKnown(word.slice(0, -1), tag)) stem = word.slice(0, -1);
    else if (word.length > 4 && word.endsWith('ed') && !word.endsWith('eed') && this.isKnown(word.slice(0, -2), tag)) stem = word.slice(0, -2);
    else return [null, null];
    const [ps, rating] = this.lookup(stem, tag, stress, ctx);
    return [this.ed(ps), rating];
  }

  ing(stem) {
    if (!stem) return null;
    if (this.british) {
      if ('əː'.includes(stem.at(-1))) return null;
    } else if (stem.length > 1 && stem.at(-1) === 't' && US_TAUS.has(stem.at(-2))) {
      return `${stem.slice(0, -1)}ɾɪŋ`;
    }
    return `${stem}ɪŋ`;
  }

  stemIng(word, tag, stress, ctx) {
    if (word.length < 5 || !word.endsWith('ing')) return [null, null];
    let stem;
    if (word.length > 5 && this.isKnown(word.slice(0, -3), tag)) stem = word.slice(0, -3);
    else if (this.isKnown(`${word.slice(0, -3)}e`, tag)) stem = `${word.slice(0, -3)}e`;
    else if (word.length > 5 && /([bcdgklmnprstvxz])\1ing$|cking$/.test(word) && this.isKnown(word.slice(0, -4), tag)) stem = word.slice(0, -4);
    else return [null, null];
    const [ps, rating] = this.lookup(stem, tag, stress, ctx);
    return [this.ing(ps), rating];
  }

  getWord(word, tag, stress, ctx) {
    const [special, specialRating] = this.getSpecialCase(word, tag, stress, ctx);
    if (special !== null) return [special, specialRating];
    const wl = lower(word);
    if (word.length > 1 && isAlpha(word.replaceAll("'", '')) && word !== lower(word) && (tag !== 'NNP' || word.length > 7) &&
      this.gold(word) === undefined && this.silver(word) === undefined && (word === upper(word) || word.slice(1) === lower(word.slice(1))) &&
      (this.gold(wl) !== undefined || this.silver(wl) !== undefined || [this.stemS, this.stemEd, this.stemIng].some((fn) => fn.call(this, wl, tag, stress, ctx)[0]))) {
      word = wl;
    }
    if (this.isKnown(word, tag)) return this.lookup(word, tag, stress, ctx);
    if (word.endsWith("s'") && this.isKnown(`${word.slice(0, -2)}'s`, tag)) return this.lookup(`${word.slice(0, -2)}'s`, tag, stress, ctx);
    if (word.endsWith("'") && this.isKnown(word.slice(0, -1), tag)) return this.lookup(word.slice(0, -1), tag, stress, ctx);
    const s = this.stemS(word, tag, stress, ctx);
    if (s[0] !== null) return s;
    const ed = this.stemEd(word, tag, stress, ctx);
    if (ed[0] !== null) return ed;
    const ing = this.stemIng(word, tag, stress === null ? 0.5 : stress, ctx);
    if (ing[0] !== null) return ing;
    return [null, null];
  }

  static isCurrency(word) {
    if (!word.includes('.')) return true;
    if (word.split('.').length > 2) return false;
    return word.split('.')[1].length < 3;
  }

  getNumber(word, currency, isHead, numFlags) {
    const suffixMatch = /[a-z']+$/.exec(word);
    const suffix = suffixMatch ? suffixMatch[0] : null;
    if (suffix) word = word.slice(0, -suffix.length);
    const result = [];
    if (word.startsWith('-')) {
      result.push(this.lookup('minus', null, null, null));
      word = word.slice(1);
    }
    const extendNum = (num, first = true, escape = false) => {
      const splits = (escape ? num : numbers.cardinal(BigInt(num))).split(/[^a-z]+/);
      splits.forEach((w, i) => {
        if (w !== 'and' || numFlags.includes('&')) {
          if (first && i === 0 && splits.length > 1 && w === 'one' && numFlags.includes('a')) result.push(['ə', 4]);
          else if (w) result.push(this.lookup(w, null, w === 'point' ? -2 : null, null));
        } else if (w === 'and' && numFlags.includes('n') && result.length) {
          result[result.length - 1] = [`${result.at(-1)[0]}ən`, result.at(-1)[1]];
        }
      });
    };
    if (isDigit(word) && ORDINALS.has(suffix)) {
      extendNum(numbers.ordinal(BigInt(word)), true, true);
    } else if (!result.length && word.length === 4 && !has(CURRENCIES, currency ?? '') && isDigit(word)) {
      extendNum(numbers.year(Number(word)), true, true);
    } else if (!isHead && !word.includes('.')) {
      const num = word.replaceAll(',', '');
      if (num[0] === '0' || num.length > 3) {
        for (const digit of num) extendNum(digit, false);
      } else if (num.length === 3 && !num.endsWith('00')) {
        extendNum(num[0]);
        if (num[1] === '0') {
          result.push(this.lookup('O', null, -2, null));
          extendNum(num[2], false);
        } else {
          extendNum(num.slice(1), false);
        }
      } else {
        extendNum(num);
      }
    } else if (word.split('.').length > 2 || !isHead) {
      let first = true;
      for (const num of word.replaceAll(',', '').split('.')) {
        if (!num) {
          // nothing
        } else if (num[0] === '0' || (num.length !== 2 && [...num.slice(1)].some((n) => n !== '0'))) {
          for (const digit of num) extendNum(digit, false);
        } else {
          extendNum(num, first);
        }
        first = false;
      }
    } else if (has(CURRENCIES, currency ?? '') && Lexicon.isCurrency(word)) {
      const rawParts = word.replaceAll(',', '').split('.').slice(0, 2);
      const parsePart = (part, i) => {
        if (!part) return 0n;
        const normalized = i === 1 && part.length === 1 ? `${part}0` : part;
        return /^\d+$/.test(normalized) ? BigInt(normalized) : 0n;
      };
      let pairs = rawParts.map((num, i) => [parsePart(num, i), CURRENCIES[currency][i]]);
      if (pairs.length > 1) {
        if (pairs[1][0] === 0n) pairs = pairs.slice(0, 1);
        else if (pairs[0][0] === 0n) pairs = pairs.slice(1);
      }
      pairs.forEach(([num, unit], i) => {
        if (i > 0) result.push(this.lookup('and', null, null, null));
        extendNum(num.toString(), i === 0);
        const abs = num < 0n ? -num : num;
        result.push(abs !== 1n && unit !== 'pence' ? this.stemS(`${unit}s`, null, null, null) : this.lookup(unit, null, null, null));
      });
    } else {
      let text;
      if (isDigit(word)) text = numbers.cardinal(BigInt(word));
      else if (!word.includes('.')) text = ORDINALS.has(suffix) ? numbers.ordinal(BigInt(word.replaceAll(',', ''))) : numbers.cardinal(BigInt(word.replaceAll(',', '')));
      else {
        const plain = word.replaceAll(',', '');
        text = plain[0] === '.' ? `point ${[...plain.slice(1)].map((n) => numbers.cardinal(BigInt(n))).join(' ')}` : numbers.decimal(plain);
      }
      extendNum(text, true, true);
    }
    const kept = result.filter(([p]) => p !== null && p !== undefined);
    if (!kept.length) return [null, null];
    const ps = kept.map(([p]) => p).join(' ');
    const rating = Math.min(...kept.map(([, r]) => r));
    if (suffix === 's' || suffix === "'s") return [this.s(ps), rating];
    if (suffix === 'ed' || suffix === "'d") return [this.ed(ps), rating];
    if (suffix === 'ing') return [this.ing(ps), rating];
    return [ps, rating];
  }

  appendCurrency(ps, currency) {
    if (!currency || !has(CURRENCIES, currency)) return ps;
    const unit = this.stemS(`${CURRENCIES[currency][0]}s`, null, null, null)[0];
    return unit ? `${ps} ${unit}` : ps;
  }

  static isNumber(word, isHead) {
    if (![...word].some((c) => isDigit(c))) return false;
    for (const suffix of ['ing', "'d", 'ed', "'s", ...ORDINALS, 's']) {
      if (word.endsWith(suffix)) {
        word = word.slice(0, -suffix.length);
        break;
      }
    }
    return [...word].every((c, i) => isDigit(c) || c === ',' || c === '.' || (isHead && i === 0 && c === '-'));
  }

  call(token, ctx) {
    let word = (token.alias ?? token.text).replaceAll('‘', "'").replaceAll('’', "'").normalize('NFKC');
    const stress = word === lower(word) ? null : this.capStresses[word === upper(word) ? 1 : 0];
    const [ps, rating] = this.getWord(word, token.tag, stress, ctx);
    if (ps !== null) return [applyStress(this.appendCurrency(ps, token.currency), token.stress), rating];
    if (Lexicon.isNumber(word, token.isHead)) {
      const [num, numRating] = this.getNumber(word, token.currency, token.isHead, token.numFlags);
      return [applyStress(num, token.stress), numRating];
    }
    if (![...word].every((c) => LEXICON_ORDS.has(c.charCodeAt(0)))) return [null, null];
    return [null, null];
  }
}

// ---------- Tokens ----------
function makeToken(text, extra = {}) {
  return {
    text, tag: '', whitespace: '', phonemes: null, rating: null,
    isHead: true, alias: null, stress: null, currency: null, numFlags: '', prespace: false, ...extra,
  };
}

function mergeTokens(tokens, unk = null) {
  const stresses = new Set(tokens.map((t) => t.stress).filter((s) => s !== null));
  const currencies = tokens.map((t) => t.currency).filter((c) => c !== null);
  let phonemes = null;
  if (unk !== null) {
    phonemes = '';
    for (const t of tokens) {
      if (t.prespace && phonemes && !/\s$/.test(phonemes) && t.phonemes) phonemes += ' ';
      phonemes += t.phonemes === null ? unk : t.phonemes;
    }
  }
  const weight = (t) => [...t.text].reduce((n, c) => n + (c === c.toLowerCase() ? 1 : 2), 0);
  const ratings = tokens.map((t) => t.rating);
  return makeToken(tokens.slice(0, -1).map((t) => t.text + t.whitespace).join('') + tokens.at(-1).text, {
    tag: tokens.reduce((best, t) => (weight(t) > weight(best) ? t : best), tokens[0]).tag,
    whitespace: tokens.at(-1).whitespace,
    phonemes,
    isHead: tokens[0].isHead,
    stress: stresses.size === 1 ? [...stresses][0] : null,
    currency: currencies.length ? currencies.sort().at(-1) : null,
    numFlags: [...new Set(tokens.flatMap((t) => [...t.numFlags]))].sort().join(''),
    prespace: tokens[0].prespace,
    rating: ratings.includes(null) ? null : Math.min(...ratings),
  });
}

// The text in words and punctuation, each with the space after it (in place of spaCy's tokenizer).
const LEADING = /^(["“‘'(\[{¿¡]|[$£€#])/;
const TRAILING = /(["”’'.,;:!?)\]}…%]|—|–)$/;
function splitWords(text) {
  const tokens = [];
  for (const match of text.matchAll(/(\S+)(\s*)/g)) {
    let core = match[1];
    const before = [];
    const after = [];
    let found;
    while (core.length > 1 && (found = LEADING.exec(core))) {
      before.push(found[1]);
      core = core.slice(found[1].length);
    }
    while (core.length > 1 && (found = TRAILING.exec(core))) {
      // Keep the full stop of an abbreviation ("Dr.", "U.S."), and an apostrophe that ends a
      // possessive ("players'").
      if (found[1] === '.' && (/^(?:[A-Za-z]\.)+[A-Za-z]$/.test(core.slice(0, -1)) || ABBREVIATIONS.has(core))) break;
      if (found[1] === "'" && /s'$/i.test(core) && core.length > 2) break;
      after.unshift(found[1]);
      core = core.slice(0, -found[1].length);
    }
    // "..." stays one token.
    const pieces = [...before, core, ...mergeEllipsis(after)].filter(Boolean);
    pieces.forEach((piece, i) => tokens.push(makeToken(piece, { whitespace: i === pieces.length - 1 ? match[2] : '' })));
  }
  return tokens;
}

function mergeEllipsis(parts) {
  const out = [];
  for (const part of parts) {
    if (part === '.' && out.at(-1)?.startsWith('.')) out[out.length - 1] += '.';
    else out.push(part);
  }
  return out;
}

const ABBREVIATIONS = new Set(['Mr.', 'Mrs.', 'Ms.', 'Dr.', 'St.', 'Jr.', 'Sr.', 'Prof.', 'vs.', 'etc.', 'e.g.', 'i.e.', 'Mt.', 'No.', 'Co.', 'Inc.', 'Ltd.', 'Jan.', 'Feb.', 'Mar.', 'Apr.', 'Aug.', 'Sept.', 'Sep.', 'Oct.', 'Nov.', 'Dec.']);
const DETERMINERS = new Set(['a', 'an', 'the', 'this', 'that', 'these', 'those', 'my', 'your', 'his', 'her', 'its', 'our', 'their', 'some', 'any', 'each', 'every', 'no', 'another', 'which', 'what', 'whose']);
const PREPOSITIONS = new Set(['in', 'on', 'at', 'by', 'for', 'with', 'from', 'of', 'about', 'into', 'onto', 'over', 'under', 'after', 'before', 'between', 'through', 'during', 'without', 'within', 'against', 'among', 'across', 'behind', 'beyond', 'near', 'since', 'until', 'upon', 'toward', 'towards', 'than', 'per', 'via', 'off', 'around', 'along', 'beside', 'below', 'above', 'inside', 'outside']);
const MODALS = new Set(['cannot', 'never', 'will', 'would', 'shall', 'should', 'can', 'could', 'may', 'might', 'must', 'do', 'does', 'did', "don't", "doesn't", "didn't", "won't", "can't", "couldn't", "wouldn't", "shouldn't", 'let', "let's"]);
const SUBJECTS = new Set(['i', 'you', 'we', 'they', 'he', 'she', 'it', 'people', 'who', 'nobody', 'everybody', 'somebody', 'anybody',
  'someone', 'everyone', 'anyone', 'nothing', 'something', 'everything', 'please']);
// A sentence starting with one of these words, then one of these, gives an order: "Use the keys",
// "Record a message", "Present your ticket".
const IMPERATIVE_NEXT = new Set(['the', 'a', 'an', 'this', 'that', 'these', 'those', 'your', 'my', 'it', 'them', 'him', 'her', 'us', 'me', 'our', 'their', 'his', 'its', 'some', 'all', 'any', 'each', 'every', 'one', 'two']);
// An address or an email: its dots and slashes are read out ("example dot com").
const ADDRESS = /@|:\/\/|^www\.|\.(?:com|org|net|io|dev|edu|gov|uk|in|co)(?:\/|$)/i;
const PERFECT = new Set(['have', 'has', 'had', 'having', "'ve", "i've", "you've", "we've", "they've", "'d"]);
const BE = new Set(['was', 'were', 'is', 'are', 'been', 'being', 'be', "'s", "'re", 'am', 'get', 'got', 'gets']);
const SENTENCE_END = new Set(['.', '!', '?', '…', '...']);
// After one of these, "that" points at something ("see that site", "on that page"); after a noun it
// starts a clause ("the chapters that players list") and is not stressed.
const THAT_POINTS = new Set([...['is', 'was', 'are', 'were', 'see', 'use', 'open', 'close', 'click', 'try', 'do', 'make', 'take', 'keep',
  'get', 'like', 'love', 'want', 'need', 'read', 'all', 'at', 'on', 'in', 'of', 'for', 'with', 'from', 'about', 'by', 'to', 'into']]);
// "that" followed by one of these starts a clause ("so that we", "that is"); followed by another
// word it points at something ("that site"), and is stressed.
const THAT_CLAUSE = new Set(['i', 'you', 'we', 'they', 'he', 'she', 'it', 'is', 'was', 'are', 'were', 'will', 'would', 'can', 'could',
  'should', 'may', 'might', 'must', 'has', 'have', 'had', 'the', 'a', 'an', 'this', 'there', 'if', 'when', 'all', 'no', 'not', 'every', 'each', 'some', 'any', 'none', 'only', 'its', 'their', 'our', 'your', 'my', 'his', 'her']);

const PUNCT_TAG = {
  '(': '-LRB-', '[': '-LRB-', '{': '-LRB-', ')': '-RRB-', ']': '-RRB-', '}': '-RRB-', ',': ',', '.': '.', '!': '.', '?': '.',
  ';': ':', ':': ':', '—': ':', '–': ':', '-': ':', '…': ':', '...': ':', '$': '$', '£': '$', '€': '$', '#': '#',
};

// A part-of-speech tag for each token from the word before it (in place of spaCy's tagger). It
// decides only what misaki asks a tag for: "a"/"I"/"to"/"in"/"the", names, and words spelled the
// same but said differently ("to record" / "a record", "was read").
function tagTokens(tokens) {
  let sentenceStart = true;
  let quoteOpen = false;
  tokens.forEach((token, i) => {
    const text = token.text;
    const word = lower(text);
    const prev = i > 0 ? lower(tokens[i - 1].text) : '';
    if (has(PUNCT_TAG, text)) token.tag = PUNCT_TAG[text];
    else if (text === '"' || text === '“' || text === '”') {
      token.tag = text === '“' || (text === '"' && !quoteOpen) ? '``' : "''";
      if (text === '"') quoteOpen = !quoteOpen;
    } else if (/^\d/.test(text) || /^-\d/.test(text)) token.tag = 'CD';
    else if (word === 'to') token.tag = 'TO';
    else if (word === 'a' || word === 'an' || word === 'the') token.tag = 'DT';
    else if (text === 'I') token.tag = 'PRP';
    else if (PREPOSITIONS.has(word)) token.tag = 'IN';
    else if (ADDRESS.test(text)) token.tag = 'ADD';
    else if (sentenceStart && /^\p{L}+$/u.test(text) && IMPERATIVE_NEXT.has(lower(tokens[i + 1]?.text ?? ''))) token.tag = 'VB';
    else if (/^\p{Lu}/u.test(text) && !sentenceStart && /\p{Ll}/u.test(text)) token.tag = 'NNP';
    else if (word === 'that' && (sentenceStart || THAT_POINTS.has(prev)) && /^\p{Ll}+$/u.test(tokens[i + 1]?.text ?? '') && !THAT_CLAUSE.has(lower(tokens[i + 1].text))) token.tag = 'DT';
    else if (word === 'used' && lower(tokens[i + 1]?.text ?? '') === 'to') token.tag = 'VBD';
    else if (PERFECT.has(prev) || BE.has(prev)) token.tag = 'VBN';
    else if (prev === 'to' || MODALS.has(prev) || SUBJECTS.has(prev)) token.tag = 'VB';
    else if (DETERMINERS.has(prev) || PREPOSITIONS.has(prev)) token.tag = 'NN';
    else token.tag = 'NN';
    if (SENTENCE_END.has(text)) sentenceStart = true;
    else if (!/^["“”'‘’(\[]$/.test(text)) sentenceStart = false;
  });
  return tokens;
}

// ---------- From misaki: the pipeline ----------
function preprocess(text) {
  let result = '';
  const words = [];
  const features = new Map();
  let lastEnd = 0;
  text = text.trimStart();
  for (const match of text.matchAll(LINK_REGEX)) {
    result += text.slice(lastEnd, match.index);
    words.push(...text.slice(lastEnd, match.index).split(/\s+/).filter(Boolean));
    let feature = match[2];
    const unsigned = feature.slice(feature[0] === '-' || feature[0] === '+' ? 1 : 0);
    if (isDigit(unsigned)) feature = Number(feature);
    else if (feature === '0.5' || feature === '+0.5') feature = 0.5;
    else if (feature === '-0.5') feature = -0.5;
    else if (feature.length > 1 && feature[0] === '/' && feature.at(-1) === '/') feature = `/${feature.slice(1).replace(/\/+$/, '')}`;
    else if (feature.length > 1 && feature[0] === '#' && feature.at(-1) === '#') feature = `#${feature.slice(1).replace(/#+$/, '')}`;
    else feature = null;
    if (feature !== null) {
      const start = result.length;
      features.set(words.length, { feature, text: match[1], start, end: start + match[1].length });
    }
    result += match[1];
    words.push(match[1]);
    lastEnd = match.index + match[0].length;
  }
  result += text.slice(lastEnd);
  return { text: result, features };
}

function tokenize(text, features) {
  const tokens = tagTokens(splitWords(text));
  if (!features.size) return tokens;
  // Each [text](feature) marks the tokens covering its exact span in `result`.
  const wordStarts = [];
  let offset = 0;
  for (const token of tokens) {
    wordStarts.push(offset);
    offset += token.text.length + token.whitespace.length;
  }
  for (const { feature, start, end } of [...features.values()]) {
    const covered = tokens.map((token, i) => ({ token, i })).filter(({ i }) => wordStarts[i] >= start && wordStarts[i] < end);
    covered.forEach(({ token }, j) => {
      if (typeof feature !== 'string') token.stress = feature;
      else if (feature.startsWith('/')) {
        token.isHead = j === 0;
        token.phonemes = j === 0 ? feature.slice(1) : '';
        token.rating = 5;
      } else if (feature.startsWith('#')) token.numFlags = feature.slice(1);
    });
  }
  return tokens;
}

function foldLeft(tokens) {
  const result = [];
  for (const token of tokens) result.push(result.length && !token.isHead ? mergeTokens([result.pop(), token], '') : token);
  return result;
}

function retokenize(tokens) {
  const words = [];
  let currency = null;
  tokens.forEach((token, i) => {
    const tks = token.alias === null && token.phonemes === null
      ? subtokenize(token.text).map((t) => makeToken(t, { tag: token.tag, numFlags: token.numFlags, stress: token.stress }))
      : [token];
    if (!tks.length) return;
    tks.at(-1).whitespace = token.whitespace;
    tks.forEach((tk, j) => {
      if (tk.alias !== null || tk.phonemes !== null) {
        // kept
      } else if (tk.tag === '$' && has(CURRENCIES, tk.text)) {
        currency = tk.text;
        tk.phonemes = '';
        tk.rating = 4;
      } else if (tk.tag === ':' && (tk.text === '-' || tk.text === '–')) {
        tk.phonemes = '—';
        tk.rating = 3;
      } else if (PUNCT_TAGS.has(tk.tag) && ![...tk.text].every((c) => c.toLowerCase() >= 'a' && c.toLowerCase() <= 'z')) {
        tk.phonemes = PUNCT_TAG_PHONEMES[tk.tag] ?? [...tk.text].filter((c) => PUNCTS.has(c)).join('');
        tk.rating = 4;
      } else if (currency !== null) {
        if (tk.tag !== 'CD') currency = null;
        else if (j + 1 === tks.length && (i + 1 === tokens.length || tokens[i + 1].tag !== 'CD')) tk.currency = currency;
      } else if (j > 0 && j < tks.length - 1 && tk.text === '2' && isAlpha(tks[j - 1].text.at(-1) + tks[j + 1].text[0])) {
        tk.alias = 'to';
      }
      if (tk.alias !== null || tk.phonemes !== null) words.push(tk);
      else if (words.length && Array.isArray(words.at(-1)) && !words.at(-1).at(-1).whitespace) {
        tk.isHead = false;
        words.at(-1).push(tk);
      } else {
        words.push(tk.whitespace ? tk : [tk]);
      }
    });
  });
  return words.map((w) => (Array.isArray(w) && w.length === 1 ? w[0] : w));
}

// The text of the word after word `i`, if any.
function nextText(tokens, i) {
  const next = tokens[i + 1];
  if (!next) return null;
  return Array.isArray(next) ? next.map((t) => t.text).join('') : next.text;
}

function tokenContext(ctx, ps, token) {
  let vowel = ctx.futureVowel;
  if (ps) {
    for (const c of ps) {
      if (VOWELS.has(c) || CONSONANTS.has(c) || NON_QUOTE_PUNCTS.has(c)) {
        vowel = NON_QUOTE_PUNCTS.has(c) ? null : VOWELS.has(c);
        break;
      }
    }
  }
  const futureTo = token.text === 'to' || token.text === 'To' || (token.text === 'TO' && (token.tag === 'TO' || token.tag === 'IN'));
  return { futureVowel: vowel, futureTo };
}

function resolveTokens(tokens) {
  const text = tokens.slice(0, -1).map((t) => t.text + t.whitespace).join('') + tokens.at(-1).text;
  const kinds = new Set([...text].filter((c) => !SUBTOKEN_JUNKS.has(c)).map((c) => (isAlpha(c) ? 0 : isDigit(c) ? 1 : 2)));
  const prespace = text.includes(' ') || text.includes('/') || kinds.size > 1;
  tokens.forEach((tk, i) => {
    if (tk.phonemes === null) {
      if (i === tokens.length - 1 && NON_QUOTE_PUNCTS.has(tk.text)) {
        tk.phonemes = tk.text;
        tk.rating = 3;
      } else if ([...tk.text].every((c) => SUBTOKEN_JUNKS.has(c))) {
        tk.phonemes = '';
        tk.rating = 3;
      }
    } else if (i > 0) {
      tk.prespace = prespace;
    }
  });
  if (prespace) return;
  let indices = tokens.map((tk, i) => [tk.phonemes ? (tk.phonemes.includes(PRIMARY) ? 1 : 0) : -1, stressWeight(tk.phonemes), i]).filter(([b]) => b !== -1);
  if (indices.length === 2 && tokens[indices[0][2]].text.length === 1) {
    const i = indices[1][2];
    tokens[i].phonemes = applyStress(tokens[i].phonemes, -0.5);
    return;
  }
  if (indices.length < 2 || indices.reduce((n, [b]) => n + b, 0) <= Math.floor((indices.length + 1) / 2)) return;
  indices = indices.sort((a, b) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2]).slice(0, Math.floor(indices.length / 2));
  for (const [, , i] of indices) tokens[i].phonemes = applyStress(tokens[i].phonemes, -0.5);
}

class G2P {
  constructor({ british = false, unk = '' } = {}) {
    this.british = british;
    this.lexicon = new Lexicon(british);
    this.unk = unk;
  }

  // Words neither dictionary knows: compounds of known words, else spelling rules.
  fallback(token, next = null) {
    const text = token.alias ?? token.text;
    const short = abbreviation(text, next);
    const ps = short !== null ? (this.british ? toBritish(short) : short) : guessWord(text, this.lexicon);
    return ps ? [ps, 1] : [null, null];
  }

  // Phonemes for `text` (one sentence or a few), as Kokoro reads them.
  phonemize(input) {
    const { text, features } = preprocess(String(input).replace(/\s+/g, ' ').trim());
    let tokens = foldLeft(tokenize(text, features));
    tokens = retokenize(tokens);
    let ctx = { futureVowel: null, futureTo: false };
    for (let i = tokens.length - 1; i >= 0; i -= 1) {
      const w = tokens[i];
      if (!Array.isArray(w)) {
        if (w.phonemes === null) [w.phonemes, w.rating] = this.lexicon.call(w, ctx);
        if (w.phonemes === null) [w.phonemes, w.rating] = this.fallback(w, nextText(tokens, i));
        ctx = tokenContext(ctx, w.phonemes, w);
        continue;
      }
      let left = 0;
      let right = w.length;
      let shouldFallback = false;
      let triedWhole = false;
      while (left < right) {
        const part = w.slice(left, right);
        const tk = part.some((t) => t.alias !== null || t.phonemes !== null) ? null : mergeTokens(part);
        const [ps, rating] = tk === null ? [null, null] : this.lexicon.call(tk, ctx);
        if (ps !== null) {
          w[left].phonemes = ps;
          w[left].rating = rating;
          for (const x of w.slice(left + 1, right)) {
            x.phonemes = '';
            x.rating = rating;
          }
          ctx = tokenContext(ctx, ps, tk);
          right = left;
          left = 0;
        } else if (left + 1 < right) {
          left += 1;
        } else {
          right -= 1;
          const last = w[right];
          if (last.phonemes === null) {
            if ([...last.text].every((c) => SUBTOKEN_JUNKS.has(c))) {
              last.phonemes = '';
              last.rating = 3;
            } else if (!triedWhole && this.fallback(mergeTokens(w), nextText(tokens, i))[0] !== null) {
              shouldFallback = true;
              break;
            } else {
              // Guessed on its own, or read as punctuation, or left out.
              triedWhole = true;
              const [ps, rating] = this.fallback(last, nextText(tokens, i));
              last.phonemes = ps ?? ([...last.text].every((c) => PUNCTS.has(c)) ? last.text : '');
              last.rating = rating ?? 1;
            }
          }
          left = 0;
        }
      }
      if (shouldFallback) {
        const merged = mergeTokens(w);
        [w[0].phonemes, w[0].rating] = this.fallback(merged, nextText(tokens, i));
        for (let j = 1; j < w.length; j += 1) {
          w[j].phonemes = '';
          w[j].rating = w[0].rating;
        }
      } else {
        resolveTokens(w);
      }
    }
    const merged = tokens.map((tk) => (Array.isArray(tk) ? mergeTokens(tk, this.unk) : tk));
    for (const tk of merged) {
      if (tk.phonemes) tk.phonemes = tk.phonemes.replaceAll('ɾ', 'T').replaceAll('ʔ', 't');
    }
    return merged.map((tk) => (tk.phonemes === null ? this.unk : tk.phonemes) + tk.whitespace).join('').trim();
  }
}

module.exports = { G2P, Lexicon, applyStress, subtokenize, splitWords, tagTokens };
