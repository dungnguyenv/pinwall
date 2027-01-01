import { expect, test } from 'vitest';
import { applyTextEdit, toEditable } from './text.ts';

test('a text field gets no byte order mark and only line feeds', () => {
  expect(toEditable('\uFEFFa\r\nb\rc\n')).toBe('a\nb\nc\n');
});

test('text that did not change is the same file, whatever its line endings', () => {
  const source = '\uFEFFa\r\n\nb\r\rc';
  expect(applyTextEdit(source, toEditable(source))).toBe(source);
});

test('a change keeps the byte order mark and every line ending outside it', () => {
  const source = '\uFEFFone\r\ntwo\nthree\r\nfour\r\n';
  const edited = toEditable(source).replace('two', 'two\nand a half');
  expect(applyTextEdit(source, edited)).toBe('\uFEFFone\r\ntwo\nand a half\r\nthree\r\nfour\r\n');
});

test('a deleted line takes its own ending along', () => {
  expect(applyTextEdit('a\r\nb\r\nc', 'a\nc')).toBe('a\r\nc');
  expect(applyTextEdit('a\r\nb', '')).toBe('');
  expect(applyTextEdit('', 'x\n')).toBe('x\n');
});
