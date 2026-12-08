// For the tests that read a source file and look for what it must not mention: the code without its // comments. Lines are split on LF or CRLF, because a
// checkout on Windows may hold either and "." never matches the CR, so a CR left on a line would keep its comment. The file itself is only read.
const stripLine = (line) => line.replace(/\/\/.*$/, '');
const stripComments = (source, strip = stripLine) => source.split(/\r?\n/).map(strip).join('\n');

module.exports = { stripComments };
