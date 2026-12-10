import { router } from 'expo-router';
import { sentenceParts } from '../lib/linkedText';
import { Text } from './ui';

// One translated sentence with links inside it (lib/linkedText.js): `text` is the sentence with {{name}} places, `links` gives each place its label and the page it opens.
// The links look and work as before: bold, the brand colour, and a tap opens the page.
//   <LinkedSentence className="..." text={t('consent_corporate')} links={{ terms: { label: t('terms_title'), path: '/terms' }, privacy: { ... } }} />
export function LinkedSentence({ text, links, className }) {
  const parts = sentenceParts(text, Object.keys(links || {}));
  return (
    <Text className={className}>
      {parts.map((part, i) => {
        if (!part.name) return part.text;
        const { label, path } = links[part.name];
        return <Text key={`${part.name}-${i}`} className="font-inter-bold text-primary" onPress={() => router.push(path)}>{label}</Text>;
      })}
    </Text>
  );
}
