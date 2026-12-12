import { expect, test } from 'bun:test';
import { appleScriptString } from '../src/notify';

test('AppleScript string literals escape quotes and backslashes', () => {
  expect(appleScriptString('plain')).toBe('"plain"');
  expect(appleScriptString('say "hi"')).toBe('"say \\"hi\\""');
  expect(appleScriptString('a\\b')).toBe('"a\\\\b"');
  expect(appleScriptString('line\nbreak')).toBe('"line break"');
  expect(appleScriptString('two\r\nlines')).toBe('"two  lines"');
});
