// @ts-check
'use strict';

// The text being read: split into sentences (with where each is in its paragraph, to highlight
// it), and the user's pronunciations applied before it is turned into sounds.
const MAX_SENTENCE = 320; // characters; a longer one is split at a comma or semicolon
const MAX_SENTENCES = 5000;
const MAX_PRONUNCIATIONS = 200;
// A full stop after one of these doesn't end the sentence.
const ABBREVIATIONS = new Set(['mr', 'mrs', 'ms', 'dr', 'st', 'jr', 'sr', 'prof', 'vs', 'etc', 'e.g', 'i.e', 'mt', 'no', 'co', 'inc', 'ltd',
  'jan', 'feb', 'mar', 'apr', 'jun', 'jul', 'aug', 'sep', 'sept', 'oct', 'nov', 'dec', 'fig', 'approx', 'dept', 'est', 'gen', 'gov', 'rev', 'sgt', 'capt', 'col', 'lt']);

const clean = (text) => String(text ?? '').replace(/\s+/g, ' ');

// Where sentences end in `text`: after . ! ? … (and any closing quotes or brackets) followed by a
// space and a capital, a digit or an opening quote, or at the end.
function sentenceEnds(text) {
  const ends = [];
  const pattern = /[.!?…]+["'”’)\]]*(?=\s+["'“‘(\[]?[\p{Lu}\d]|\s*$)/gu;
  for (const match of text.matchAll(pattern)) {
    const before = text.slice(0, match.index);
    const word = /([\p{L}.]+)$/u.exec(before)?.[1] ?? '';
    const bare = word.toLowerCase().replace(/\.$/, '');
    // "Dr. Smith", "e.g. this", and initials ("J. R. R. Tolkien") go on.
    if (match[0] === '.' && (ABBREVIATIONS.has(bare) || /^\p{Lu}$/u.test(word))) continue;
    ends.push(match.index + match[0].length);
  }
  return ends;
}

// A sentence too long to read in one go, split at a comma, semicolon or space near its middle.
function splitLong(text, start) {
  if (text.length <= MAX_SENTENCE) return [{ start, end: start + text.length }];
  const middle = Math.floor(text.length / 2);
  let cut = -1;
  for (const mark of [/[;:]\s/g, /,\s/g, /\s/g]) {
    let best = -1;
    for (const match of text.matchAll(mark)) {
      if (best === -1 || Math.abs(match.index - middle) < Math.abs(best - middle)) best = match.index + match[0].length;
    }
    if (best > 20 && best < text.length - 20) {
      cut = best;
      break;
    }
  }
  if (cut === -1) cut = middle;
  return [...splitLong(text.slice(0, cut), start), ...splitLong(text.slice(cut), start + cut)];
}

// Paragraphs (strings) to sentences: { block, start, end, text } with offsets into the block's
// text (after spaces are collapsed, as the page script measures them).
function splitSentences(blocks) {
  const sentences = [];
  blocks.forEach((raw, block) => {
    const text = clean(raw);
    let from = 0;
    for (const end of [...sentenceEnds(text), text.length]) {
      if (end <= from) continue;
      const piece = text.slice(from, end);
      const lead = piece.length - piece.trimStart().length;
      const trimmed = piece.trim();
      if (trimmed && /[\p{L}\d]/u.test(trimmed)) {
        for (const part of splitLong(trimmed, from + lead)) {
          const partText = text.slice(part.start, part.end).trim();
          if (partText && sentences.length < MAX_SENTENCES) sentences.push({ block, start: part.start, end: part.start + partText.length, text: partText });
        }
      }
      from = end;
    }
  });
  return sentences;
}

// Pronunciations from Settings: [{ word, say }]. `say` between slashes is phonemes.
function sanitizePronunciations(raw) {
  if (!Array.isArray(raw)) return [];
  const seen = new Set();
  const out = [];
  for (const entry of raw) {
    const word = typeof entry?.word === 'string' ? entry.word.trim().slice(0, 60) : '';
    const say = typeof entry?.say === 'string' ? entry.say.trim().slice(0, 120) : '';
    if (!word || !say || seen.has(word.toLowerCase())) continue;
    seen.add(word.toLowerCase());
    out.push({ word, say });
    if (out.length >= MAX_PRONUNCIATIONS) break;
  }
  return out;
}

const escape = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// Whole words, any case, longest first; phonemes become misaki's [word](/phonemes/) markup.
function applyPronunciations(text, entries) {
  let result = text;
  for (const { word, say } of [...entries].sort((a, b) => b.word.length - a.word.length)) {
    const phonemes = say.length > 2 && say.startsWith('/') && say.endsWith('/');
    const pattern = new RegExp(`(?<![\\p{L}\\p{N}_])${escape(word)}(?![\\p{L}\\p{N}_])`, 'giu');
    result = result.replace(pattern, (found) => (phonemes ? `[${found}](${say})` : say.replace(/[[\]()]/g, '')));
  }
  return result;
}

module.exports = { splitSentences, sentenceEnds, sanitizePronunciations, applyPronunciations, MAX_SENTENCE, MAX_PRONUNCIATIONS };
