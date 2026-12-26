import { LegalDocument } from './LegalDocument';

export function LegalScreen({ titleKey, sections, email = 'support@humancareworldwide.com' }) {
  return <LegalDocument titleKey={titleKey} sections={sections} email={email} />;
}
