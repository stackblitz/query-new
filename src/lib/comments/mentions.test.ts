import { describe, expect, it } from 'vitest';
import { MAX_MENTIONS_PER_COMMENT, parseMentions, splitMentions, mentionLabel, mentionsAsText, mentionsForEditing, mentionsWithoutEmails, storedMentions } from './mentions';

/** More distinct mentions than the cap, in order: @u0@acme.com, @u1@acme.com, ... */
const tooMany = () =>
  Array.from({ length: MAX_MENTIONS_PER_COMMENT + 2 }, (_, i) => `@u${i}@acme.com`).join(' ');

describe('parseMentions', () => {
  it('finds an email after an @, lowercased', () => {
    expect(parseMentions('cc @Jane.Doe@Acme.com please look')).toEqual(['jane.doe@acme.com']);
  });

  it('leaves a sentence-ending period out of the email', () => {
    expect(parseMentions('Thanks @bob@acme.com.')).toEqual(['bob@acme.com']);
  });

  it('accepts a mention at the start, after punctuation or a newline', () => {
    expect(parseMentions('@a@acme.com (@b@acme.com)\n@c@acme.co.uk')).toEqual(['a@acme.com', 'b@acme.com', 'c@acme.co.uk']);
  });

  it('ignores an email written without a leading @', () => {
    expect(parseMentions('mail jane@acme.com or x@@acme.com')).toEqual([]);
  });

  it('lists a repeated mention once', () => {
    expect(parseMentions('@a@acme.com and again @A@acme.com')).toEqual(['a@acme.com']);
  });

  it(`keeps the first ${MAX_MENTIONS_PER_COMMENT} mentions`, () => {
    const found = parseMentions(tooMany());
    expect(found).toHaveLength(MAX_MENTIONS_PER_COMMENT);
    expect(found[0]).toBe('u0@acme.com');
  });

  it('returns every mention when the limit is Infinity', () => {
    expect(parseMentions(tooMany(), Infinity)).toHaveLength(MAX_MENTIONS_PER_COMMENT + 2);
  });
});

describe('mentionsWithoutEmails', () => {
  it('reads a named mention as its name and one stored as an email as its local part, as typed', () => {
    expect(mentionsWithoutEmails('cc @[Jane Doe](jane@acme.com) and @Bob.Lee@acme.com.')).toBe('cc @Jane Doe and @Bob.Lee.');
    expect(mentionsWithoutEmails('@u1@acme.com\n@u2@acme.com')).toBe('@u1\n@u2');
  });

  it('leaves an address that is not a mention, and plain text, as written', () => {
    expect(mentionsWithoutEmails('mail me at jane@acme.com')).toBe('mail me at jane@acme.com');
    expect(mentionsWithoutEmails('no mentions @here')).toBe('no mentions @here');
  });
});

describe('splitMentions', () => {
  it('splits text and mentions in order, keeping the text as typed', () => {
    expect(splitMentions('Hi @Jane@acme.com, see this.')).toEqual([
      { text: 'Hi ' },
      { text: '@Jane@acme.com', mention: 'jane@acme.com' },
      { text: ', see this.' },
    ]);
  });

  it('returns plain text unchanged', () => {
    expect(splitMentions('no mentions here')).toEqual([{ text: 'no mentions here' }]);
  });
});

describe('named mentions', () => {
  const stored = 'Hi @[Dana Whitfield](DW@example.com), can you verify this data?';

  it('reads as the name and mentions the email', () => {
    expect(splitMentions(stored)).toEqual([
      { text: 'Hi ' },
      { text: '@Dana Whitfield', mention: 'dw@example.com', label: 'Dana Whitfield' },
      { text: ', can you verify this data?' },
    ]);
    expect(parseMentions(stored)).toEqual(['dw@example.com']);
    expect(mentionsAsText(stored)).toBe('Hi @Dana Whitfield, can you verify this data?');
  });

  it('round-trips through the comment box', () => {
    const { text, labels } = mentionsForEditing(stored);
    expect(text).toBe('Hi @Dana Whitfield, can you verify this data?');
    expect(storedMentions(text, labels)).toBe(stored.replace('DW@', 'dw@'));
  });

  it('turns a name edited in the box back into plain text', () => {
    expect(storedMentions('@Dana Whit can you check?', { 'Dana Whitfield': 'dw@example.com' })).toBe('@Dana Whit can you check?');
    expect(storedMentions('@Dana Whitfields', { 'Dana Whitfield': 'dw@example.com' })).toBe('@Dana Whitfields');
  });

  it('matches the longest name first and leaves words that only start with an @name alone', () => {
    const labels = { Tom: 'tom@acme.com', 'Tom Lee': 'lee@acme.com' };
    expect(storedMentions('@Tom Lee and @Tom.', labels)).toBe('@[Tom Lee](lee@acme.com) and @[Tom](tom@acme.com).');
    expect(storedMentions('email@Tom', labels)).toBe('email@Tom');
  });

  it('leaves a picked name alone where it only starts a longer word or email', () => {
    const labels = { Jane: 'other@acme.com' };
    expect(storedMentions('@Jane.Doe@acme.com', labels)).toBe('@Jane.Doe@acme.com');
    expect(parseMentions(storedMentions('@Jane.Doe@acme.com', labels))).toEqual(['jane.doe@acme.com']);
    expect(storedMentions('@Jane-Doe and @Jane+1', labels)).toBe('@Jane-Doe and @Jane+1');
    expect(storedMentions('ask @Jane. Then @Jane-', labels)).toBe('ask @[Jane](other@acme.com). Then @[Jane](other@acme.com)-');
  });

  it('matches names in any script', () => {
    expect(storedMentions('@Émile et @李雷 ok', { 'Émile': 'e@acme.com', '李雷': 'l@acme.com' })).toBe('@[Émile](e@acme.com) et @[李雷](l@acme.com) ok');
    expect(storedMentions('@Émilee', { 'Émile': 'e@acme.com' })).toBe('@Émilee');
    expect(storedMentions('ré@Émile', { 'Émile': 'e@acme.com' })).toBe('ré@Émile');
    // A combining mark goes on with the word, after the name or before the @.
    expect(storedMentions('@Jose\u0301', { Jose: 'j@acme.com' })).toBe('@Jose\u0301');
    expect(storedMentions('e\u0301@Jose', { Jose: 'j@acme.com' })).toBe('e\u0301@Jose');
    // An emoji's presentation selector is a mark too, but ends the emoji.
    expect(storedMentions('❤️@Jose hi', { Jose: 'j@acme.com' })).toBe('❤️@[Jose](j@acme.com) hi');
    expect(storedMentions('❤\uFE0E@Jose', { Jose: 'j@acme.com' })).toBe('❤\uFE0E@[Jose](j@acme.com)');
    expect(mentionsAsText(storedMentions('❤️@Jose', { Jose: 'j@acme.com' }))).toBe('❤️@Jose');
  });

  it('keeps brackets and line breaks out of a name', () => {
    expect(mentionLabel(' Jane [ops]\n(Doe) ')).toBe('Jane ops Doe');
  });
});
