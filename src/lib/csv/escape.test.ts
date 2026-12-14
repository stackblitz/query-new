import { describe, expect, it } from 'vitest';
import { guardFormula } from './escape';

const guard = (value: unknown) => guardFormula(value, String(value));

describe('guardFormula', () => {
  it.each(['=HYPERLINK("http://evil")', '+1+1', '-2+3', '@SUM(A1)', '\tx', '\rx'])('prefixes %j with a quote', (value) => {
    expect(guard(value)).toBe(`'${value}`);
  });

  it('leaves numbers, negatives included, and booleans alone', () => {
    expect(guard(-42)).toBe('-42');
    expect(guard(-0.5)).toBe('-0.5');
    expect(guard(BigInt('-9007199254740993'))).toBe('-9007199254740993');
    expect(guard(true)).toBe('true');
  });

  it('prefixes numeric strings that start a formula, not the others', () => {
    expect(guard('-1+2')).toBe("'-1+2");
    expect(guard('+5')).toBe("'+5");
    expect(guard('5')).toBe('5');
    expect(guard('1-2')).toBe('1-2');
  });

  // An exact NUMBER arrives as text: a negative one stays a number in the spreadsheet.
  it.each(['-5', '-0', '-9007199254740993', '-12.30', '-0.000000001', '-007', '-1e5', '-1E+05', '-1.5e-07', '-99999999999999999999999999999999999999'])(
    'leaves the plain decimal number %j alone',
    (value) => {
      expect(guard(value)).toBe(value);
    },
  );

  it.each([
    "-1+cmd|' /C calc'!A0",
    '-2+3',
    '-A1',
    '--1',
    '-1-1',
    '-1*2',
    '-1%',
    '-$1',
    '- 1',
    '-1 ',
    '-1\n',
    '-1\n=2',
    '-1\r',
    '-.5',
    '-1.',
    '-1e',
    '-1e+',
    '-1e5e5',
    '-0x10',
    '-1,2',
    '-inf',
    '-Infinity',
    '-NaN',
    '-\u0661',
    '-１',
    '+1',
    '+1e5',
    '=1',
    '@1',
    '\t-1',
  ])('still prefixes %j, which is not only a plain decimal number', (value) => {
    expect(guard(value)).toBe(`'${value}`);
  });

  it('checks only the first character', () => {
    expect(guard('a=b')).toBe('a=b');
    expect(guard(' =1')).toBe(' =1');
    expect(guard('')).toBe('');
  });
});
