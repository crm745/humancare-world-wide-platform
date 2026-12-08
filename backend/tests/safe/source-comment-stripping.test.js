/* global test, expect */
const { stripComments } = require('./helpers/strip-comments');

const LINES = ['// bitrix is only named here', "const a = require('./a'); // and bitrix here", '  const b = 2;', ''];

test.each([['LF', '\n'], ['CRLF', '\r\n']])('%s source: comments are removed, the code stays', (_name, eol) => {
  expect(stripComments(LINES.join(eol))).toBe(["", "const a = require('./a'); ", '  const b = 2;', ''].join('\n'));
});

test.each([['LF', '\n'], ['CRLF', '\r\n']])('%s source: a caller\'s own rule sees lines without the line ending', (_name, eol) => {
  expect(stripComments(LINES.join(eol), (line) => line.replace(/^\s*\/\/.*$/, '').replace(/\s\/\/ .*$/, ''))).toBe(["", "const a = require('./a');", '  const b = 2;', ''].join('\n'));
});
