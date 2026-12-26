// The bars of a printed EAN-13 barcode (a 12-digit UPC is one with a 0 in front).
const LEFT = ['0001101', '0011001', '0010011', '0111101', '0100011', '0110001', '0101111', '0111011', '0110111', '0001011'];
const ODD_EVEN = ['LLLLLL', 'LLGLGG', 'LLGGLG', 'LLGGGL', 'LGLLGG', 'LGGLLG', 'LGGGLL', 'LGLGLG', 'LGLGGL', 'LGGLGL'];
const flip = bits => [...bits].map(bit => (bit === '1' ? '0' : '1')).join('');
const turn = bits => [...bits].reverse().join('');

/** `{ digits, bars }` for a real code, bars being 95 ones and zeros; null when the number is not one. */
export function barcode(code) {
  const digits = String(code || '').replace(/\D/g, '').replace(/^0+(?=\d{13}$)/, '').replace(/^(?=\d{12}$)/, '0');
  if (digits.length !== 13 || /^0+$/.test(digits)) return null;
  const sum = [...digits.slice(0, 12)].reduce((total, digit, index) => total + (Number(digit) * (index % 2 ? 3 : 1)), 0);
  if ((10 - (sum % 10)) % 10 !== Number(digits[12])) return null;
  const pattern = ODD_EVEN[digits[0]];
  const left = [...digits.slice(1, 7)].map((digit, index) => (pattern[index] === 'L' ? LEFT[digit] : turn(flip(LEFT[digit])))).join('');
  const right = [...digits.slice(7)].map(digit => flip(LEFT[digit])).join('');
  return { digits, bars: `101${left}01010${right}101` };
}
