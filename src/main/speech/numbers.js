// @ts-check
'use strict';

// Numbers in words, as the Python `num2words` package writes them in English (which misaki uses):
// cardinals ("one hundred and twenty-three"), ordinals ("twenty-first"), years ("nineteen
// eighty-seven") and decimals ("three point one four").
const ONES = ['zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten', 'eleven', 'twelve',
  'thirteen', 'fourteen', 'fifteen', 'sixteen', 'seventeen', 'eighteen', 'nineteen'];
const TENS = ['', '', 'twenty', 'thirty', 'forty', 'fifty', 'sixty', 'seventy', 'eighty', 'ninety'];
/** @type {Array<[bigint, string]>} */
const SCALES = [
  [10n ** 24n, 'septillion'], [10n ** 21n, 'sextillion'], [10n ** 18n, 'quintillion'], [10n ** 15n, 'quadrillion'],
  [10n ** 12n, 'trillion'], [10n ** 9n, 'billion'], [10n ** 6n, 'million'], [1000n, 'thousand'],
];

function under100(n) {
  if (n < 20) return ONES[n];
  const tens = TENS[Math.floor(n / 10)];
  return n % 10 ? `${tens}-${ONES[n % 10]}` : tens;
}

function under1000(n) {
  const hundreds = Math.floor(n / 100);
  const rest = n % 100;
  if (!hundreds) return under100(rest);
  return rest ? `${ONES[hundreds]} hundred and ${under100(rest)}` : `${ONES[hundreds]} hundred`;
}

// Whole numbers, any size (as a BigInt where they are long).
/** @param {number | bigint | string} value */
function cardinal(value) {
  /** @type {bigint} */
  let n = typeof value === 'bigint' ? value : BigInt(Math.trunc(Number(value)));
  if (n < 0n) return `minus ${cardinal(-n)}`;
  if (n < 1000n) return under1000(Number(n));
  const parts = [];
  for (const [size, name] of SCALES) {
    if (n >= size) {
      parts.push(`${cardinal(n / size)} ${name}`);
      n %= size;
    }
  }
  // num2words: "one thousand and five", "one thousand, two hundred and three".
  if (n > 0n) parts.push(n < 100n ? `and ${under100(Number(n))}` : under1000(Number(n)));
  return parts.join(n > 0n && n < 100n ? ' ' : ', ').replace(/, and /g, ' and ');
}

const ORDINAL_WORDS = {
  one: 'first', two: 'second', three: 'third', four: 'fourth', five: 'fifth', six: 'sixth', seven: 'seventh',
  eight: 'eighth', nine: 'ninth', ten: 'tenth', eleven: 'eleventh', twelve: 'twelfth',
};

function ordinal(value) {
  const words = cardinal(value);
  const match = /([a-z]+)$/.exec(words);
  if (!match) return words;
  const last = match[1];
  let changed;
  if (ORDINAL_WORDS[last]) changed = ORDINAL_WORDS[last];
  else if (last.endsWith('y')) changed = `${last.slice(0, -1)}ieth`;
  else changed = `${last}th`;
  return words.slice(0, -last.length) + changed;
}

// Years: "nineteen eighty-seven", "nineteen oh five", "two thousand and five", "twenty twenty-five".
function year(value) {
  const n = Math.trunc(Number(value));
  if (n < 0) return `${year(-n)} BC`;
  const high = Math.floor(n / 100);
  const low = n % 100;
  // 00XX, X00X and five digits or more are read as plain numbers.
  if (high === 0 || (high % 10 === 0 && low < 10) || high >= 100) return cardinal(n);
  if (low === 0) return `${cardinal(high)} hundred`;
  return low < 10 ? `${cardinal(high)} oh-${ONES[low]}` : `${cardinal(high)} ${cardinal(low)}`;
}

// A decimal as num2words writes a float: "three point one four"; trailing zeros as written.
function decimal(text) {
  const [whole, fraction = ''] = String(text).split('.');
  const head = cardinal(BigInt(whole || '0'));
  if (!fraction) return head;
  return `${head} point ${[...fraction].map((digit) => ONES[Number(digit)]).join(' ')}`;
}

module.exports = { cardinal, ordinal, year, decimal };
