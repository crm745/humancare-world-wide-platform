// A translated sentence with links inside it, such as "By submitting the above information, you agree to our {{terms}} and {{privacy}}.": every language puts the links where its own word order needs
// them. This cuts the sentence into plain text and the named places, so a component can draw each place as a link. Pure (no React), so it is unit-tested.
//
//   sentenceParts('I agree to the {{terms}} and {{privacy}}', ['terms', 'privacy'])
//     -> [{ text: 'I agree to the ' }, { name: 'terms' }, { text: ' and ' }, { name: 'privacy' }]
//
// A place whose name is not in `names` stays as it is written (plain text), so an unknown placeholder never turns into a link.
const PLACE = /\{\{\s*([A-Za-z0-9_]+)\s*\}\}/g;

export function sentenceParts(text, names) {
  const allowed = new Set(names || []);
  const parts = [];
  let last = 0;
  const source = typeof text === 'string' ? text : '';
  for (const match of source.matchAll(PLACE)) {
    if (!allowed.has(match[1])) continue;
    if (match.index > last) parts.push({ text: source.slice(last, match.index) });
    parts.push({ name: match[1] });
    last = match.index + match[0].length;
  }
  if (last < source.length) parts.push({ text: source.slice(last) });
  return parts;
}
