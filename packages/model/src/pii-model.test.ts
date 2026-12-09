import { describe, expect, it } from 'vitest';
import { tokenStarts } from './pii-model.ts';

describe('tokenStarts', () => {
  it('skips the ▁ the tokenizer puts after newlines and places byte-spelled characters', () => {
    const text = 'Frau Quaschning,\n\nSehr „gut“ 😀';
    const tokens = ['▁Frau', '▁Qu', 'asch', 'ning', ',', '\n\n', '▁Sehr', '▁', '<0xE2>', '<0x80>', '<0x9E>', 'gut', '<0xE2>', '<0x80>', '<0x9C>', '▁', '<0xF0>', '<0x9F>', '<0x98>', '<0x80>'];
    const s = [...tokenStarts(text, tokens)];
    expect(s.map((x) => (x < 0 ? '' : text.slice(x, x + 2)))).toEqual(['Fr', ' Q', 'as', 'ni', ',\n', '\n\n', 'Se', ' „', '„g', '', '', 'gu', '“ ', '', '', ' 😀'.slice(0, 2), '😀', '', '', '']);
  });
});
