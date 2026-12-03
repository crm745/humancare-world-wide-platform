import { useApp } from '../../state/AppContext';
import { PATIENT_RELATIONSHIPS, isValidPatientRelationship, patientRelationshipLabels } from '../../lib/patientRelationship';
import { Anchor } from './RequestFrame';
import { FieldLabel, Text } from '../ui';
import { Select } from '../widgets';

// "Relationship to Patient" on Step 1, placed immediately above the Country field of the five services that ask it (Ground Ambulance, Teleconsultation, Home Healthcare,
// Medical Value Travel, Marine). A required dropdown of ten options, with no extra text for "Other". Its error shows after Continue was tapped (`attempted`), like the other
// required fields; `serverError` is the server's own refusal of the field, when the form shows those. The anchor id lets "Continue" scroll to it when it is the first wrong field.
// Only those five Step 1 pages render this component (the Ground Ambulance page by its exact service key); no other service's form contains it.
export function PatientRelationshipField({ attempted, serverError }) {
  const { t, draft, updateDraft } = useApp();
  const wrong = !isValidPatientRelationship(draft.patientRelationship);
  return (
    <Anchor id="patientRelationship">
      <FieldLabel required>{t('field_patient_relationship')}</FieldLabel>
      <Select
        value={draft.patientRelationship} options={PATIENT_RELATIONSHIPS} labels={patientRelationshipLabels(t)} keepSize
        onChange={(patientRelationship) => updateDraft({ patientRelationship })} title={t('field_patient_relationship')} placeholder={t('ph_select_patient_relation')}
      />
      {attempted && wrong ? <Text className="mt-1 text-[12px] text-danger">{t('err_patient_relationship')}</Text>
        : serverError ? <Text className="mt-1 text-[12px] text-danger">{serverError}</Text> : null}
    </Anchor>
  );
}
