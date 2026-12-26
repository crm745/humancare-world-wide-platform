// Pure local-calendar date math and locale-safe formatting for BrandDatePicker.
// Never uses UTC ISO string slicing (toISOString) so selected dates never shift across time zones.
// All month and weekday names come directly from the 6-language tables below (no Intl dependency).

const MONTHS_LONG = {
  EN: ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'],
  HI: ['जनवरी', 'फ़रवरी', 'मार्च', 'अप्रैल', 'मई', 'जून', 'जुलाई', 'अगस्त', 'सितंबर', 'अक्तूबर', 'नवंबर', 'दिसंबर'],
  AR: ['يناير', 'فبراير', 'مارس', 'أبريل', 'مايو', 'يونيو', 'يوليو', 'أغسطس', 'سبتمبر', 'أكتوبر', 'نوفمبر', 'ديسمبر'],
  DE: ['Januar', 'Februar', 'März', 'April', 'Mai', 'Juni', 'Juli', 'August', 'September', 'Oktober', 'November', 'Dezember'],
  JA: ['1月', '2月', '3月', '4月', '5月', '6月', '7月', '8月', '9月', '10月', '11月', '12月'],
  'ZH-CN': ['1月', '2月', '3月', '4月', '5月', '6月', '7月', '8月', '9月', '10月', '11月', '12月'],
};

const MONTHS_SHORT = {
  EN: ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'],
  HI: ['जन', 'फ़र', 'मार्च', 'अप्रैल', 'मई', 'जून', 'जुल', 'अग', 'सित', 'अक्तू', 'नव', 'दिस'],
  AR: ['يناير', 'فبراير', 'مارس', 'أبريل', 'مايو', 'يونيو', 'يوليو', 'أغسطس', 'سبتمبر', 'أكتوبر', 'نوفمبر', 'ديسمبر'],
  DE: ['Jan', 'Feb', 'Mär', 'Apr', 'Mai', 'Jun', 'Jul', 'Aug', 'Sep', 'Okt', 'Nov', 'Dez'],
  JA: ['1月', '2月', '3月', '4月', '5月', '6月', '7月', '8月', '9月', '10月', '11月', '12月'],
  'ZH-CN': ['1月', '2月', '3月', '4月', '5月', '6月', '7月', '8月', '9月', '10月', '11月', '12月'],
};

const WEEKDAYS_GRID = {
  EN: ['Su', 'Mo', 'Tu', 'We', 'Th', 'Fr', 'Sa'],
  HI: ['रवि', 'सोम', 'मंगल', 'बुध', 'गुरु', 'शुक्र', 'शनि'],
  AR: ['أحد', 'إثنين', 'ثلاثاء', 'أربعاء', 'خميس', 'جمعة', 'سبت'],
  DE: ['So', 'Mo', 'Di', 'Mi', 'Do', 'Fr', 'Sa'],
  JA: ['日', '月', '火', '水', '木', '金', '土'],
  'ZH-CN': ['日', '一', '二', '三', '四', '五', '六'],
};

const WEEKDAYS_SHORT = {
  EN: ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'],
  HI: ['रवि', 'सोम', 'मंगल', 'बुध', 'गुरु', 'शुक्र', 'शनि'],
  AR: ['الأحد', 'الإثنين', 'الثلاثاء', 'الأربعاء', 'الخميس', 'الجمعة', 'السبت'],
  DE: ['So.', 'Mo.', 'Di.', 'Mi.', 'Do.', 'Fr.', 'Sa.'],
  JA: ['日', '月', '火', '水', '木', '金', '土'],
  'ZH-CN': ['周日', '周一', '周二', '周三', '周四', '周五', '周六'],
};

const WEEKDAYS_LONG = {
  EN: ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'],
  HI: ['रविवार', 'सोमवार', 'मंगलवार', 'बुधवार', 'गुरुवार', 'शुक्रवार', 'शनिवार'],
  AR: ['الأحد', 'الإثنين', 'الثلاثاء', 'الأربعاء', 'الخميس', 'الجمعة', 'السبت'],
  DE: ['Sonntag', 'Montag', 'Dienstag', 'Mittwoch', 'Donnerstag', 'Freitag', 'Samstag'],
  JA: ['日曜日', '月曜日', '火曜日', '水曜日', '木曜日', '金曜日', '土曜日'],
  'ZH-CN': ['星期日', '星期一', '星期二', '星期三', '星期四', '星期五', '星期六'],
};

const pad2 = (n) => String(n).padStart(2, '0');

export function daysInMonth(year, month) {
  return new Date(year, month, 0).getDate();
}

export function parseLocalDate(value) {
  if (typeof value !== 'string') return null;
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value.trim());
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (month < 1 || month > 12 || day < 1) return null;
  const check = new Date(year, month - 1, day);
  if (check.getFullYear() !== year || check.getMonth() !== month - 1 || check.getDate() !== day) return null;
  return { year, month, day };
}

export function toLocalDateInput(value) {
  if (!value) return null;
  if (value instanceof Date) {
    if (!Number.isFinite(value.getTime())) return null;
    return { year: value.getFullYear(), month: value.getMonth() + 1, day: value.getDate() };
  }
  if (typeof value === 'object' && Number.isInteger(value.year) && Number.isInteger(value.month) && Number.isInteger(value.day)) {
    return parseLocalDate(formatLocalDate(value.year, value.month, value.day));
  }
  return parseLocalDate(value);
}

export function formatLocalDate(year, month, day) {
  return `${String(year).padStart(4, '0')}-${pad2(month)}-${pad2(day)}`;
}

export function todayLocal(now = new Date()) {
  return { year: now.getFullYear(), month: now.getMonth() + 1, day: now.getDate() };
}

export function tomorrowLocal(now = new Date()) {
  const d = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1);
  return { year: d.getFullYear(), month: d.getMonth() + 1, day: d.getDate() };
}

export function compareLocalDates(a, b) {
  if (a.year !== b.year) return a.year < b.year ? -1 : 1;
  if (a.month !== b.month) return a.month < b.month ? -1 : 1;
  if (a.day !== b.day) return a.day < b.day ? -1 : 1;
  return 0;
}

export function isDayDisabled(date, minDate, maxDate) {
  if (!date) return true;
  if (minDate && compareLocalDates(date, minDate) < 0) return true;
  if (maxDate && compareLocalDates(date, maxDate) > 0) return true;
  return false;
}

export function clampToRange(date, minDate, maxDate) {
  let target = date || todayLocal();
  if (minDate && compareLocalDates(target, minDate) < 0) target = minDate;
  if (maxDate && compareLocalDates(target, maxDate) > 0) target = maxDate;
  return target;
}

export function canGoPrevMonth(year, month, minDate) {
  if (!minDate) return true;
  const prevYear = month === 1 ? year - 1 : year;
  const prevMonth = month === 1 ? 12 : month - 1;
  const lastOfPrev = { year: prevYear, month: prevMonth, day: daysInMonth(prevYear, prevMonth) };
  return compareLocalDates(lastOfPrev, minDate) >= 0;
}

export function canGoNextMonth(year, month, maxDate) {
  if (!maxDate) return true;
  const nextYear = month === 12 ? year + 1 : year;
  const nextMonth = month === 12 ? 1 : month + 1;
  const firstOfNext = { year: nextYear, month: nextMonth, day: 1 };
  return compareLocalDates(firstOfNext, maxDate) <= 0;
}

// Sunday-first calendar grid: leading/trailing out-of-month cells are null.
export function buildMonthGrid(year, month) {
  const firstDow = new Date(year, month - 1, 1).getDay();
  const totalDays = daysInMonth(year, month);
  const cells = [];
  for (let i = 0; i < firstDow; i += 1) cells.push(null);
  for (let day = 1; day <= totalDays; day += 1) {
    cells.push({ year, month, day, dateStr: formatLocalDate(year, month, day) });
  }
  while (cells.length % 7 !== 0) cells.push(null);
  return cells;
}

const langKey = (lang) => (MONTHS_LONG[lang] ? lang : 'EN');

export function weekdayHeaders(lang = 'EN') {
  return WEEKDAYS_GRID[langKey(lang)];
}

export function monthNames(lang = 'EN') {
  return MONTHS_LONG[langKey(lang)];
}

export function formatMonthYear(year, month, lang = 'EN') {
  const k = langKey(lang);
  if (k === 'JA' || k === 'ZH-CN') return `${year}年${MONTHS_LONG[k][month - 1]}`;
  return `${MONTHS_LONG[k][month - 1]} ${year}`;
}

export function formatHeaderDay(dateStr, lang = 'EN') {
  const parsed = parseLocalDate(dateStr);
  if (!parsed) return '';
  const k = langKey(lang);
  const dow = new Date(parsed.year, parsed.month - 1, parsed.day).getDay();
  return `${WEEKDAYS_SHORT[k][dow]}, ${parsed.day} ${MONTHS_SHORT[k][parsed.month - 1]}`;
}

export function formatFieldDate(dateStr) {
  const parsed = parseLocalDate(dateStr);
  if (!parsed) return '';
  return `${pad2(parsed.day)}-${pad2(parsed.month)}-${String(parsed.year).padStart(4, '0')}`;
}

export function formatFullAccessibleDate(dateStr, lang = 'EN') {
  const parsed = parseLocalDate(dateStr);
  if (!parsed) return '';
  const k = langKey(lang);
  const dow = new Date(parsed.year, parsed.month - 1, parsed.day).getDay();
  return `${WEEKDAYS_LONG[k][dow]}, ${parsed.day} ${MONTHS_LONG[k][parsed.month - 1]} ${parsed.year}`;
}
