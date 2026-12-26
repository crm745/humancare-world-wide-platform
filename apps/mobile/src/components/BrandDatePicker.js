import { useEffect, useMemo, useRef, useState } from 'react';
import { AccessibilityInfo, Keyboard, Modal, Platform, Pressable, ScrollView, View, findNodeHandle, useWindowDimensions } from 'react-native';
import { LinearGradient } from 'expo-linear-gradient';
import { Calendar, ChevronDown, ChevronLeft, ChevronRight } from 'lucide-react-native';
import { useApp } from '../state/AppContext';
import { COLORS } from '../theme/colors';
import { GRADIENT } from '../lib/trackingBanner';
import {
  buildMonthGrid, canGoNextMonth, canGoPrevMonth, clampToRange, compareLocalDates,
  formatFieldDate, formatFullAccessibleDate, formatHeaderDay, formatLocalDate,
  formatMonthYear, isDayDisabled, monthNames, parseLocalDate, todayLocal, toLocalDateInput, weekdayHeaders,
} from '../lib/brandDatePicker';
import { FieldLabel, Text } from './ui';

const DIALOG_SHADOW = {
  shadowColor: '#0D2340',
  shadowOffset: { width: 0, height: 12 },
  shadowOpacity: 0.2,
  shadowRadius: 24,
  elevation: 12,
};

const SELECTED_SHADOW = {
  shadowColor: COLORS.primary,
  shadowOffset: { width: 0, height: 4 },
  shadowOpacity: 0.3,
  shadowRadius: 8,
  elevation: 4,
};

export function BrandDatePicker({
  visible,
  label,
  value,
  minDate,
  maxDate,
  required = true,
  clearLabel,
  onConfirm,
  onClear,
  onClose,
}) {
  const { t, lang, isRTL } = useApp();
  const { width } = useWindowDimensions();
  const headerRef = useRef(null);
  const [reduceMotion, setReduceMotion] = useState(false);

  const minObj = useMemo(() => toLocalDateInput(minDate), [minDate]);
  const maxObj = useMemo(() => toLocalDateInput(maxDate), [maxDate]);
  const todayObj = useMemo(() => todayLocal(), []);

  const initialState = useMemo(() => {
    const saved = parseLocalDate(value);
    const validSaved = saved && !isDayDisabled(saved, minObj, maxObj) ? saved : null;
    const view = clampToRange(saved || todayObj, minObj, maxObj);
    return {
      draftDate: validSaved ? formatLocalDate(validSaved.year, validSaved.month, validSaved.day) : '',
      year: view.year,
      month: view.month,
    };
  }, [value, minObj, maxObj, todayObj]);

  const [draftDate, setDraftDate] = useState(initialState.draftDate);
  const [viewYear, setViewYear] = useState(initialState.year);
  const [viewMonth, setViewMonth] = useState(initialState.month);
  const [choosingMonthYear, setChoosingMonthYear] = useState(false);

  useEffect(() => {
    let active = true;
    AccessibilityInfo.isReduceMotionEnabled?.().then((v) => { if (active) setReduceMotion(Boolean(v)); }).catch(() => {});
    return () => { active = false; };
  }, []);

  useEffect(() => {
    if (!visible) return;
    setDraftDate(initialState.draftDate);
    setViewYear(initialState.year);
    setViewMonth(initialState.month);
    setChoosingMonthYear(false);
    if (Platform.OS !== 'web') {
      const node = headerRef.current ? findNodeHandle(headerRef.current) : null;
      if (node) AccessibilityInfo.setAccessibilityFocus?.(node);
    }
  }, [visible, initialState]);

  const dialogWidth = Math.min(360, Math.max(280, width - 44));
  const parsedDraft = parseLocalDate(draftDate);
  const prevEnabled = canGoPrevMonth(viewYear, viewMonth, minObj);
  const nextEnabled = canGoNextMonth(viewYear, viewMonth, maxObj);

  const cells = useMemo(() => buildMonthGrid(viewYear, viewMonth), [viewYear, viewMonth]);
  const weeks = useMemo(() => {
    const out = [];
    for (let i = 0; i < cells.length; i += 7) out.push(cells.slice(i, i + 7));
    return out;
  }, [cells]);

  const years = useMemo(() => {
    const minY = minObj ? minObj.year : 1920;
    const maxY = maxObj ? maxObj.year : Math.max(todayObj.year + 15, 2040);
    const list = [];
    for (let y = minY; y <= maxY; y += 1) list.push(y);
    return list;
  }, [minObj, maxObj, todayObj.year]);

  const stepMonth = (delta) => {
    let m = viewMonth + delta;
    let y = viewYear;
    if (m < 1) { m = 12; y -= 1; }
    if (m > 12) { m = 1; y += 1; }
    setViewYear(y);
    setViewMonth(m);
  };

  const handleConfirm = () => {
    if (!draftDate) return;
    onConfirm(draftDate);
  };

  const handleClear = () => {
    if (onClear) onClear();
    else onConfirm('');
  };

  const showClear = !required && Boolean(value);
  const PrevIcon = isRTL ? ChevronRight : ChevronLeft;
  const NextIcon = isRTL ? ChevronLeft : ChevronRight;

  return (
    <Modal
      visible={visible}
      transparent
      animationType={reduceMotion ? 'none' : 'fade'}
      onRequestClose={onClose}
      statusBarTranslucent
    >
      <View
        className="flex-1 items-center justify-center px-[22px]"
        style={{ backgroundColor: 'rgba(13,35,64,0.5)' }}
      >
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={t('del_cancel')}
          onPress={onClose}
          style={{ position: 'absolute', top: 0, right: 0, bottom: 0, left: 0 }}
        />

        <View
          accessibilityViewIsModal
          style={[{ width: dialogWidth, borderRadius: 24, backgroundColor: '#FFFFFF', overflow: 'hidden' }, DIALOG_SHADOW]}
        >
          {/* Branded blue gradient header */}
          <LinearGradient
            colors={GRADIENT.colors}
            locations={GRADIENT.locations}
            start={GRADIENT.start}
            end={GRADIENT.end}
            style={{ paddingTop: 18, paddingHorizontal: 20, paddingBottom: 20 }}
          >
            <Text
              ref={headerRef}
              accessibilityRole="header"
              className="font-inter-black text-[11.5px] uppercase"
              style={{
                letterSpacing: 0.92,
                color: 'rgba(255,255,255,0.70)',
                textAlign: isRTL ? 'right' : 'left',
              }}
            >
              {label || t('ph_select_date')}
            </Text>
            <Text
              className="mt-1.5 font-inter-black text-[28px] leading-[34px]"
              style={{ color: '#FFFFFF', textAlign: isRTL ? 'right' : 'left' }}
            >
              {parsedDraft ? formatHeaderDay(draftDate, lang) : t('ph_select_date')}
            </Text>
            {parsedDraft ? (
              <Text
                className="mt-0.5 font-inter-bold text-[14px]"
                style={{ color: 'rgba(255,255,255,0.85)', textAlign: isRTL ? 'right' : 'left' }}
              >
                {String(parsedDraft.year)}
              </Text>
            ) : null}
          </LinearGradient>

          {/* Body */}
          <View style={{ paddingTop: 16, paddingHorizontal: 16, paddingBottom: 8 }}>
            <View
              style={{
                flexDirection: isRTL ? 'row-reverse' : 'row',
                alignItems: 'center',
                justifyContent: 'space-between',
                marginBottom: 12,
              }}
            >
              <Pressable
                onPress={() => setChoosingMonthYear((v) => !v)}
                accessibilityRole="button"
                accessibilityLabel={t('dp_choose_month_year')}
                hitSlop={8}
                style={{ flexDirection: isRTL ? 'row-reverse' : 'row', alignItems: 'center', gap: 4, minHeight: 36 }}
              >
                <Text className="font-inter-black text-[16px] text-navy">
                  {formatMonthYear(viewYear, viewMonth, lang)}
                </Text>
                <ChevronDown size={16} color="#0D2340" strokeWidth={2.4} />
              </Pressable>

              {!choosingMonthYear && (
                <View style={{ flexDirection: isRTL ? 'row-reverse' : 'row', alignItems: 'center', gap: 8 }}>
                  <Pressable
                    onPress={() => prevEnabled && stepMonth(-1)}
                    disabled={!prevEnabled}
                    accessibilityRole="button"
                    accessibilityLabel={t('dp_prev_month')}
                    accessibilityState={{ disabled: !prevEnabled }}
                    hitSlop={4}
                    style={{
                      width: 36,
                      height: 36,
                      borderRadius: 18,
                      alignItems: 'center',
                      justifyContent: 'center',
                      backgroundColor: prevEnabled ? '#EEF3FB' : '#F4F6FA',
                    }}
                  >
                    <PrevIcon size={18} color={prevEnabled ? '#0D2340' : '#C3CAD6'} strokeWidth={2.2} />
                  </Pressable>
                  <Pressable
                    onPress={() => nextEnabled && stepMonth(1)}
                    disabled={!nextEnabled}
                    accessibilityRole="button"
                    accessibilityLabel={t('dp_next_month')}
                    accessibilityState={{ disabled: !nextEnabled }}
                    hitSlop={4}
                    style={{
                      width: 36,
                      height: 36,
                      borderRadius: 18,
                      alignItems: 'center',
                      justifyContent: 'center',
                      backgroundColor: nextEnabled ? '#EEF3FB' : '#F4F6FA',
                    }}
                  >
                    <NextIcon size={18} color={nextEnabled ? '#0D2340' : '#C3CAD6'} strokeWidth={2.2} />
                  </Pressable>
                </View>
              )}
            </View>

            {choosingMonthYear ? (
              <View style={{ maxHeight: 248 }}>
                <ScrollView
                  horizontal
                  showsHorizontalScrollIndicator={false}
                  contentContainerStyle={{ gap: 8, paddingVertical: 4, flexDirection: isRTL ? 'row-reverse' : 'row' }}
                  style={{ marginBottom: 12 }}
                >
                  {years.map((y) => {
                    const active = y === viewYear;
                    return (
                      <Pressable
                        key={y}
                        onPress={() => setViewYear(y)}
                        accessibilityRole="button"
                        accessibilityState={{ selected: active }}
                        className={`min-h-[36px] justify-center rounded-full px-3.5 ${active ? 'bg-primary' : 'bg-soft'}`}
                      >
                        <Text className={`font-inter-bold text-[13.5px] ${active ? 'text-white' : 'text-navy'}`}>
                          {String(y)}
                        </Text>
                      </Pressable>
                    );
                  })}
                </ScrollView>
                <View style={{ flexDirection: isRTL ? 'row-reverse' : 'row', flexWrap: 'wrap', gap: 8 }}>
                  {monthNames(lang).map((mName, idx) => {
                    const mNum = idx + 1;
                    const monthAllowed = (!minObj || viewYear > minObj.year || (viewYear === minObj.year && mNum >= minObj.month))
                      && (!maxObj || viewYear < maxObj.year || (viewYear === maxObj.year && mNum <= maxObj.month));
                    const active = mNum === viewMonth;
                    return (
                      <Pressable
                        key={mName}
                        disabled={!monthAllowed}
                        onPress={() => {
                          setViewMonth(mNum);
                          setChoosingMonthYear(false);
                        }}
                        accessibilityRole="button"
                        accessibilityState={{ selected: active, disabled: !monthAllowed }}
                        style={{ width: '31%', minHeight: 40, borderRadius: 12, alignItems: 'center', justifyContent: 'center' }}
                        className={active ? 'bg-primary' : monthAllowed ? 'bg-soft' : 'bg-input'}
                      >
                        <Text
                          numberOfLines={1}
                          className={`font-inter-bold text-[13px] ${active ? 'text-white' : monthAllowed ? 'text-navy' : 'text-faint'}`}
                        >
                          {mName}
                        </Text>
                      </Pressable>
                    );
                  })}
                </View>
              </View>
            ) : (
              <>
                {/* Weekday headers */}
                <View style={{ flexDirection: isRTL ? 'row-reverse' : 'row', marginBottom: 6 }}>
                  {weekdayHeaders(lang).map((wd) => (
                    <View key={wd} style={{ flex: 1, alignItems: 'center', paddingVertical: 4 }}>
                      <Text className="font-inter-bold text-[12px]" style={{ color: '#5B6B84' }}>
                        {wd}
                      </Text>
                    </View>
                  ))}
                </View>

                {/* Day grid */}
                {weeks.map((week, wIdx) => (
                  <View key={wIdx} style={{ flexDirection: isRTL ? 'row-reverse' : 'row', marginBottom: 2 }}>
                    {week.map((cell, cIdx) => {
                      if (!cell) return <View key={`empty-${wIdx}-${cIdx}`} style={{ flex: 1, height: 38 }} />;
                      const disabled = isDayDisabled(cell, minObj, maxObj);
                      const isSelected = draftDate === cell.dateStr;
                      const isToday = compareLocalDates(cell, todayObj) === 0;
                      const a11yState = isSelected ? `, ${t('dp_selected')}` : disabled ? `, ${t('dp_unavailable')}` : '';

                      return (
                        <View key={cell.dateStr} style={{ flex: 1, alignItems: 'center', justifyContent: 'center', height: 38 }}>
                          <Pressable
                            onPress={() => !disabled && setDraftDate(cell.dateStr)}
                            disabled={disabled}
                            hitSlop={{ top: 4, bottom: 4, left: 4, right: 4 }}
                            accessibilityRole="button"
                            accessibilityLabel={`${formatFullAccessibleDate(cell.dateStr, lang)}${a11yState}`}
                            accessibilityState={{ selected: isSelected, disabled }}
                            style={[
                              {
                                width: 36,
                                height: 36,
                                borderRadius: 18,
                                alignItems: 'center',
                                justifyContent: 'center',
                              },
                              isSelected ? { backgroundColor: COLORS.primary, ...SELECTED_SHADOW } : null,
                              !isSelected && isToday ? { borderWidth: 1.5, borderColor: COLORS.primary } : null,
                            ]}
                          >
                            <Text
                              className={isSelected || isToday ? 'font-inter-black text-[14.5px]' : 'font-inter-semibold text-[14.5px]'}
                              style={{
                                color: isSelected ? '#FFFFFF' : disabled ? '#C3CAD6' : isToday ? COLORS.primary : '#0D2340',
                              }}
                            >
                              {String(cell.day)}
                            </Text>
                          </Pressable>
                        </View>
                      );
                    })}
                  </View>
                ))}
              </>
            )}
          </View>

          {/* Footer */}
          <View
            style={{
              flexDirection: isRTL ? 'row-reverse' : 'row',
              alignItems: 'center',
              justifyContent: showClear ? 'space-between' : 'flex-end',
              paddingTop: 10,
              paddingHorizontal: 22,
              paddingBottom: 18,
            }}
          >
            {showClear ? (
              <Pressable onPress={handleClear} accessibilityRole="button" accessibilityLabel={clearLabel || t('dp_clear')} hitSlop={8} style={{ minHeight: 44, justifyContent: 'center' }}>
                <Text className="font-inter-black text-[15px] text-primary">{clearLabel || t('dp_clear')}</Text>
              </Pressable>
            ) : null}

            <View style={{ flexDirection: isRTL ? 'row-reverse' : 'row', alignItems: 'center', gap: 20 }}>
              <Pressable onPress={onClose} accessibilityRole="button" accessibilityLabel={t('del_cancel')} hitSlop={8} style={{ minHeight: 44, justifyContent: 'center' }}>
                <Text className="font-inter-black text-[15px]" style={{ color: '#5B6B84' }}>{t('del_cancel')}</Text>
              </Pressable>
              <Pressable
                onPress={handleConfirm}
                disabled={!draftDate}
                accessibilityRole="button"
                accessibilityLabel={t('dp_confirm')}
                accessibilityState={{ disabled: !draftDate }}
                hitSlop={8}
                style={{ minHeight: 44, justifyContent: 'center' }}
              >
                <Text className="font-inter-black text-[15px]" style={{ color: draftDate ? COLORS.primary : '#C3CAD6' }}>
                  {t('dp_confirm')}
                </Text>
              </Pressable>
            </View>
          </View>
        </View>
      </View>
    </Modal>
  );
}

export function DateField({
  label,
  required = false,
  value,
  onChange,
  error,
  hint,
  minDate,
  maxDate,
  placeholder,
  clearLabel,
  className = '',
  testID,
}) {
  const { t, lang, isRTL } = useApp();
  const [open, setOpen] = useState(false);
  const formatted = formatFieldDate(value, lang);

  return (
    <View className={className}>
      {label ? <FieldLabel required={required}>{label}</FieldLabel> : null}
      <Pressable
        testID={testID}
        onPress={() => {
          Keyboard.dismiss();
          setOpen(true);
        }}
        accessibilityRole="button"
        accessibilityLabel={`${label || t('ph_select_date')}, ${formatted || placeholder || t('ph_select_date')}`}
        className="min-h-[48px] flex-row items-center justify-between gap-2 rounded-[10px] border-[1.5px] border-field bg-input px-3 py-3 active:opacity-80"
        style={isRTL ? { flexDirection: 'row-reverse' } : null}
      >
        <Text className={`flex-1 text-[15px] ${formatted ? 'text-ink' : 'text-faint'}`} numberOfLines={1}>
          {formatted || placeholder || t('ph_select_date')}
        </Text>
        <Calendar size={16} color="#97A4B8" />
      </Pressable>
      {hint ? <Text className="mt-1 text-[12px] text-muted">{hint}</Text> : null}
      {error ? <Text className="mt-1 text-[12px] text-danger">{error}</Text> : null}

      <BrandDatePicker
        visible={open}
        label={label}
        value={value}
        minDate={minDate}
        maxDate={maxDate}
        required={required}
        clearLabel={clearLabel}
        onConfirm={(next) => {
          setOpen(false);
          onChange(next);
        }}
        onClear={() => {
          setOpen(false);
          onChange('');
        }}
        onClose={() => setOpen(false)}
      />
    </View>
  );
}
