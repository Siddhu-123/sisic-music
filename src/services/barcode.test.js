import { test } from 'node:test';
import assert from 'node:assert/strict';
import { barcode } from './barcode.js';

test('a real code gives its 95 bars, with the guards in place', () => {
  const { digits, bars } = barcode('5901234123457');
  assert.equal(digits, '5901234123457');
  // The worked example printed in the EAN-13 article on Wikipedia.
  assert.equal(bars, '10100010110100111011001100100110111101001110101010110011011011001000010101110010011101000100101');
  assert.equal(barcode('036000291452').digits, '0036000291452');
});

test('anything that is not a real code gives none', () => {
  for (const code of ['', null, '123', '5901234123458', '0000000000000']) assert.equal(barcode(code), null);
});
