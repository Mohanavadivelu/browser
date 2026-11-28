// @ts-check
'use strict';

// Kokoro-82M v1.0's phoneme vocabulary (its tokenizer.json): each phoneme symbol's token number.
const VOCAB = Object.freeze({
  $: 0, ';': 1, ':': 2, ',': 3, '.': 4, '!': 5, '?': 6, '—': 9, '…': 10, '"': 11, '(': 12, ')': 13, '“': 14, '”': 15, ' ': 16,
  '̃': 17, 'ʣ': 18, 'ʥ': 19, 'ʦ': 20, 'ʨ': 21, 'ᵝ': 22, 'ꭧ': 23, A: 24, I: 25, O: 31, Q: 33, S: 35, T: 36, W: 39, Y: 41,
  'ᵊ': 42, a: 43, b: 44, c: 45, d: 46, e: 47, f: 48, h: 50, i: 51, j: 52, k: 53, l: 54, m: 55, n: 56, o: 57, p: 58, q: 59,
  r: 60, s: 61, t: 62, u: 63, v: 64, w: 65, x: 66, y: 67, z: 68, 'ɑ': 69, 'ɐ': 70, 'ɒ': 71, 'æ': 72, 'β': 75, 'ɔ': 76,
  'ɕ': 77, 'ç': 78, 'ɖ': 80, 'ð': 81, 'ʤ': 82, 'ə': 83, 'ɚ': 85, 'ɛ': 86, 'ɜ': 87, 'ɟ': 90, 'ɡ': 92, 'ɥ': 99, 'ɨ': 101,
  'ɪ': 102, 'ʝ': 103, 'ɯ': 110, 'ɰ': 111, 'ŋ': 112, 'ɳ': 113, 'ɲ': 114, 'ɴ': 115, 'ø': 116, 'ɸ': 118, 'θ': 119, 'œ': 120,
  'ɹ': 123, 'ɾ': 125, 'ɻ': 126, 'ʁ': 128, 'ɽ': 129, 'ʂ': 130, 'ʃ': 131, 'ʈ': 132, 'ʧ': 133, 'ʊ': 135, 'ʋ': 136, 'ʌ': 138,
  'ɣ': 139, 'ɤ': 140, 'χ': 142, 'ʎ': 143, 'ʒ': 147, 'ʔ': 148, 'ˈ': 156, 'ˌ': 157, 'ː': 158, 'ʰ': 162, 'ʲ': 164, '↓': 169,
  '→': 171, '↗': 172, '↘': 173, 'ᵻ': 177,
});

// The model reads at most 510 phonemes at a time.
const MAX_PHONEMES = 510;

// Token numbers for one call; anything not in the vocabulary is left out.
function tokenIds(phonemes) {
  return [...phonemes].map((symbol) => VOCAB[symbol]).filter((id) => id !== undefined).slice(0, MAX_PHONEMES);
}

// Phonemes longer than one call can take, split at spaces (as the TTS app does).
function splitPhonemes(phonemes) {
  if ([...phonemes].length <= MAX_PHONEMES) return phonemes ? [phonemes] : [];
  const out = [];
  let current = '';
  for (let word of phonemes.split(' ')) {
    while ([...word].length > MAX_PHONEMES) {
      out.push([...word].slice(0, MAX_PHONEMES).join(''));
      word = [...word].slice(MAX_PHONEMES).join('');
    }
    if (current && [...current].length + 1 + [...word].length > MAX_PHONEMES) {
      out.push(current);
      current = word;
    } else {
      current = current ? `${current} ${word}` : word;
    }
  }
  if (current) out.push(current);
  return out;
}

module.exports = { VOCAB, MAX_PHONEMES, tokenIds, splitPhonemes };
