import { useState } from 'react';
import { View } from 'react-native';
import { router } from 'expo-router';
import { Activity } from 'lucide-react-native';
import { useApp } from '../../state/AppContext';
import { OXYGEN_LPM_MAX } from '../../lib/requestForm';
import {
  CARETAKER_KEYS, CARETAKER_LABEL_KEYS, HOURS_KEYS, HOURS_LABEL_KEYS, LEVEL_KEYS, LEVEL_LABEL_KEYS, TEXT_MAX, codePointLength, freeTextProblem,
  homeDurationProblem, homeOxygenProblem, homeStep2Problems, homeText,
} from '../../lib/homeHealthcare';
import { Anchor, RequestFrame } from './RequestFrame';
import { ChoiceChips, FieldError, FieldHeader, ReportTiles } from './fields';
import { MultilineInput } from './MultilineInput';
import { Field, FieldLabel } from '../ui';
import { Select } from '../widgets';

// Step 2 of 3 for Home Healthcare Services: the care selections (Nurse / Caretaker, Care Requirement, Care Level, Oxygen: ALL optional; the oxygen
// flow rate is required only when Oxygen is Yes), Medical History (the existing Condition & Diagnosis field, relabelled; optional) and Medical Reports
// (optional; the shared upload tiles: 10 files of 10 MB). No urgency. Used by app/request/step2.js when the chosen service is "homecare".
export function HomeStep2() {
  const { t, draft, updateDraft } = useApp();
  const [attempted, setAttempted] = useState(false);
  const problems = homeStep2Problems(draft);
  const firstError = () => problems.find(([, bad]) => bad)?.[0] || null;
  const lpmProblem = homeOxygenProblem(draft);
  const durationProblem = homeDurationProblem(draft);
  const durationError = durationProblem === 'required' && attempted ? homeText(t, 'home_duration_required')
    : durationProblem === 'invalid' ? homeText(t, 'home_duration_invalid') : undefined;
  const caretakerLabels = Object.fromEntries(CARETAKER_KEYS.map((key) => [key, t(CARETAKER_LABEL_KEYS[key])]));
  const historyProblem = freeTextProblem(draft.desc, { required: false });
  const historyError = historyProblem === 'too_long' ? t('home_err_too_long', { max: TEXT_MAX }) : historyProblem === 'characters' ? t('home_err_text_chars') : null;

  return (
    <RequestFrame
      step={2} firstError={firstError} onInvalid={() => setAttempted(true)} onNext={() => router.push('/request/review')}
      nextKey="req_next_review"
    >
      <Anchor id="caretaker">
        <FieldLabel>{t('field_caretaker')}</FieldLabel>
        <Select
          title={t('field_caretaker')}
          placeholder={homeText(t, 'home_caretaker_placeholder')}
          value={(Array.isArray(draft.homeCaretakers) && draft.homeCaretakers[0]) || ''}
          options={CARETAKER_KEYS}
          labels={caretakerLabels}
          keepSize
          onChange={(key) => updateDraft({ homeCaretakers: key ? [key] : [] })}
        />
      </Anchor>

      <Anchor id="hours">
        <FieldHeader title={t('field_care_requirement')} />
        <ChoiceChips
          clearable centerLastRow columns={2} label={t('field_care_requirement')} value={draft.homeCareHours} onChange={(homeCareHours) => updateDraft({ homeCareHours })}
          options={HOURS_KEYS.map((key) => ({ value: key, label: homeText(t, HOURS_LABEL_KEYS[key]) }))}
        />
      </Anchor>

      <Anchor id="level">
        <FieldHeader title={t('field_home_care_level')} />
        <ChoiceChips
          clearable columns={2} label={t('field_home_care_level')} value={draft.homeCareLevel} onChange={(homeCareLevel) => updateDraft({ homeCareLevel })}
          options={LEVEL_KEYS.map((key) => ({ value: key, label: homeText(t, LEVEL_LABEL_KEYS[key]) }))}
        />
      </Anchor>

      <Anchor id="oxygen">
        <FieldHeader title={t('equip_oxygen')} />
        <ChoiceChips
          clearable columns={2} label={t('equip_oxygen')} value={draft.homeOxygen}
          // Anything but Yes drops the flow rate: it is only asked (and sent) when Oxygen is Yes.
          onChange={(homeOxygen) => updateDraft(homeOxygen === 'yes' ? { homeOxygen } : { homeOxygen, oxygenLpm: '' })}
          options={[{ value: 'yes', label: t('answer_yes') }, { value: 'no', label: t('answer_no') }]}
        />
      </Anchor>

      {draft.homeOxygen === 'yes' && (
        <Anchor id="oxygenLpm">
          <Field
            required label={t('home_oxygen_lpm')} placeholder={t('home_oxygen_lpm_placeholder')} keyboardType="number-pad" maxLength={2}
            value={draft.oxygenLpm} onChangeText={(text) => updateDraft({ oxygenLpm: text.replace(/\D/g, '') })}
            error={lpmProblem === 'required' && attempted ? t('home_oxygen_lpm_required') : lpmProblem === 'invalid' ? t('home_oxygen_lpm_invalid', { max: OXYGEN_LPM_MAX }) : undefined}
          />
        </Anchor>
      )}

      <Anchor id="duration">
        <Field
          required
          label={homeText(t, 'home_duration_label')}
          placeholder={homeText(t, 'home_duration_placeholder')}
          keyboardType="number-pad"
          maxLength={5}
          value={draft.homeDurationDays}
          onChangeText={(homeDurationDays) => updateDraft({ homeDurationDays })}
          error={durationError}
        />
      </Anchor>

      <Anchor id="history">
        <FieldHeader title={homeText(t, 'home_medical_history')} hint={`${codePointLength(draft.desc)}/${TEXT_MAX}`} />
        <View className="min-h-[88px] flex-row gap-2.5 rounded-2xl border-[1.5px] border-field bg-white p-3.5">
          <View className="pt-0.5"><Activity size={18} color="#97A4B8" strokeWidth={2} /></View>
          <MultilineInput
            multiline textAlignVertical="top" value={draft.desc} onChangeText={(desc) => updateDraft({ desc })}
            accessibilityLabel={homeText(t, 'home_medical_history')} placeholder={t('req_medical_history_placeholder')} placeholderTextColor="#97A4B8"
            className="min-h-[64px] flex-1 p-0 font-inter text-[14px] leading-[21px] text-ink"
          />
        </View>
        <FieldError>{historyError}</FieldError>
      </Anchor>

      <Anchor id="files">
        <ReportTiles title={t('req_reports')} files={draft.files} onChange={(files) => updateDraft({ files })} />
      </Anchor>
    </RequestFrame>
  );
}
