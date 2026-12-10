const MIN_EXPERIENCE_GAP_DAYS = 30;
const MS_PER_DAY = 24 * 60 * 60 * 1000;

const pad2 = (num) => String(num).padStart(2, '0');

const parseDateOnlyToUtcMs = (value) => {
    if (!value) return null;
    const str = String(value).trim();
    const ymdMatch = str.match(/^(\d{4})-(\d{2})-(\d{2})/);
    if (ymdMatch) {
        const year = Number(ymdMatch[1]);
        const month = Number(ymdMatch[2]);
        const day = Number(ymdMatch[3]);
        const ms = Date.UTC(year, month - 1, day);
        const dt = new Date(ms);
        if (dt.getUTCFullYear() === year && dt.getUTCMonth() === month - 1 && dt.getUTCDate() === day) {
            return ms;
        }
        return null;
    }

    const parsed = new Date(str);
    if (Number.isNaN(parsed.getTime())) return null;
    return Date.UTC(parsed.getUTCFullYear(), parsed.getUTCMonth(), parsed.getUTCDate());
};

const formatUtcMsToYmd = (ms) => {
    if (ms === null || ms === undefined) return '';
    const dt = new Date(ms);
    return `${dt.getUTCFullYear()}-${pad2(dt.getUTCMonth() + 1)}-${pad2(dt.getUTCDate())}`;
};

const getTodayUtcMs = () => {
    const now = new Date();
    return Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
};

const deriveFromMonthYear = (month, year, isEnd = false) => {
    const y = Number(year);
    if (!Number.isFinite(y) || y < 1950 || y > 2100) return '';
    const m = Math.min(Math.max(Number(month) || (isEnd ? 12 : 1), 1), 12);
    const day = isEnd ? new Date(Date.UTC(y, m, 0)).getUTCDate() : 1;
    return `${y}-${pad2(m)}-${pad2(day)}`;
};

const formatDurationLabel = (days) => {
    const safeDays = Math.max(0, Math.round(Number(days) || 0));
    if (safeDays < 30) {
        return `${safeDays} day${safeDays === 1 ? '' : 's'}`;
    }

    const totalMonths = Math.max(1, Math.round(safeDays / 30.4375));
    const years = Math.floor(totalMonths / 12);
    const months = totalMonths % 12;

    if (years > 0 && months > 0) {
        return `${years} yr${years > 1 ? 's' : ''} ${months} mo${months > 1 ? 's' : ''}`;
    }
    if (years > 0) {
        return `${years} yr${years > 1 ? 's' : ''}`;
    }
    return `${totalMonths} month${totalMonths > 1 ? 's' : ''}`;
};

const normalizeExperienceEntries = (rawEntries = []) => {
    if (!Array.isArray(rawEntries)) return [];

    return rawEntries
        .filter((item) => item && typeof item === 'object')
        .map((item) => {
            const companyName = String(item.companyName || '').trim();
            const role = String(item.role || item.jobTitle || '').trim();
            const isCurrent = Boolean(item.isCurrent);

            let fromDate = String(item.fromDate || '').trim();
            if (!fromDate && item.startYear) {
                fromDate = deriveFromMonthYear(item.startMonth, item.startYear, false);
            } else if (fromDate) {
                const ms = parseDateOnlyToUtcMs(fromDate);
                fromDate = ms !== null ? formatUtcMsToYmd(ms) : '';
            }

            let toDate = '';
            if (!isCurrent) {
                toDate = String(item.toDate || '').trim();
                if (!toDate && item.endYear) {
                    toDate = deriveFromMonthYear(item.endMonth, item.endYear, true);
                } else if (toDate) {
                    const ms = parseDateOnlyToUtcMs(toDate);
                    toDate = ms !== null ? formatUtcMsToYmd(ms) : '';
                }
            }

            const fromMs = parseDateOnlyToUtcMs(fromDate);
            const toMs = isCurrent ? getTodayUtcMs() : parseDateOnlyToUtcMs(toDate);
            const fromDt = fromMs !== null ? new Date(fromMs) : null;
            const toDt = (!isCurrent && toMs !== null) ? new Date(toMs) : null;

            const experienceYears = (fromMs !== null && toMs !== null && toMs >= fromMs)
                ? Math.round((((toMs - fromMs) / MS_PER_DAY + 1) / 365.25) * 10) / 10
                : (Number.isFinite(Number(item.experienceYears)) ? Number(item.experienceYears) : undefined);

            return {
                companyName,
                role,
                jobTitle: role,
                fromDate,
                toDate: isCurrent ? '' : toDate,
                startMonth: fromDt ? fromDt.getUTCMonth() + 1 : (Number(item.startMonth) || undefined),
                startYear: fromDt ? fromDt.getUTCFullYear() : (Number(item.startYear) || undefined),
                endMonth: isCurrent ? undefined : (toDt ? toDt.getUTCMonth() + 1 : (Number(item.endMonth) || undefined)),
                endYear: isCurrent ? undefined : (toDt ? toDt.getUTCFullYear() : (Number(item.endYear) || undefined)),
                isCurrent,
                ...(experienceYears !== undefined ? { experienceYears } : {})
            };
        });
};

const validateExperienceEntries = (entries = []) => {
    const todayMs = getTodayUtcMs();

    for (let i = 0; i < entries.length; i += 1) {
        const entry = entries[i];
        const rowNum = i + 1;

        if (!entry.companyName) {
            return { valid: false, message: `Experience #${rowNum}: Company name is required.` };
        }
        if (!entry.role) {
            return { valid: false, message: `Experience #${rowNum}: Role is required.` };
        }
        const fromMs = parseDateOnlyToUtcMs(entry.fromDate);
        if (fromMs === null) {
            return { valid: false, message: `Experience #${rowNum}: Valid From Date is required.` };
        }
        if (fromMs > todayMs) {
            return { valid: false, message: `Experience #${rowNum}: From Date cannot be in the future.` };
        }

        if (!entry.isCurrent) {
            const toMs = parseDateOnlyToUtcMs(entry.toDate);
            if (toMs === null) {
                return { valid: false, message: `Experience #${rowNum}: Valid To Date is required unless currently working.` };
            }
            if (toMs < fromMs) {
                return { valid: false, message: `Experience #${rowNum}: To Date cannot be earlier than From Date.` };
            }
        }
    }

    return { valid: true };
};

const detectExperienceGaps = (entries = [], { minGapDays = MIN_EXPERIENCE_GAP_DAYS } = {}) => {
    const todayMs = getTodayUtcMs();

    const intervals = entries
        .map((entry) => {
            const startMs = parseDateOnlyToUtcMs(entry.fromDate);
            const endMs = entry.isCurrent ? todayMs : parseDateOnlyToUtcMs(entry.toDate);
            if (startMs === null || endMs === null || endMs < startMs) return null;
            return {
                startMs,
                endMs,
                companyName: entry.companyName,
                role: entry.role || entry.jobTitle || ''
            };
        })
        .filter(Boolean)
        .sort((a, b) => a.startMs - b.startMs || a.endMs - b.endMs);

    if (intervals.length < 2) {
        return [];
    }

    const gaps = [];
    let currentEndMs = intervals[0].endMs;
    let currentEndEntry = intervals[0];

    for (let i = 1; i < intervals.length; i += 1) {
        const next = intervals[i];
        const diffDays = Math.floor((next.startMs - currentEndMs) / MS_PER_DAY) - 1;

        if (diffDays > minGapDays) {
            const gapStartMs = currentEndMs + MS_PER_DAY;
            const gapEndMs = next.startMs - MS_PER_DAY;
            const fromDate = formatUtcMsToYmd(gapStartMs);
            const toDate = formatUtcMsToYmd(gapEndMs);
            const durationMonths = Math.max(1, Math.round(diffDays / 30.4375));

            gaps.push({
                gapKey: `${fromDate}__${toDate}`,
                fromDate,
                toDate,
                durationDays: diffDays,
                durationMonths,
                durationLabel: formatDurationLabel(diffDays),
                previousCompany: currentEndEntry.companyName,
                previousRole: currentEndEntry.role,
                nextCompany: next.companyName,
                nextRole: next.role
            });
        }

        if (next.endMs >= currentEndMs) {
            currentEndMs = next.endMs;
            currentEndEntry = next;
        }
    }

    return gaps;
};

const attachGapExplanationsAndValidate = (detectedGaps = [], submittedGaps = []) => {
    const explanationMap = new Map();
    if (Array.isArray(submittedGaps)) {
        submittedGaps.forEach((gap) => {
            if (!gap || typeof gap !== 'object') return;
            const key = gap.gapKey || (gap.fromDate && gap.toDate ? `${gap.fromDate}__${gap.toDate}` : '');
            if (key) {
                explanationMap.set(key, String(gap.explanation || '').trim());
            }
        });
    }

    const mergedGaps = detectedGaps.map((gap) => ({
        fromDate: gap.fromDate,
        toDate: gap.toDate,
        durationDays: gap.durationDays,
        durationMonths: gap.durationMonths,
        durationLabel: gap.durationLabel,
        previousCompany: gap.previousCompany,
        previousRole: gap.previousRole,
        nextCompany: gap.nextCompany,
        nextRole: gap.nextRole,
        explanation: explanationMap.get(gap.gapKey) || ''
    }));

    const missingExplanation = mergedGaps.find((gap) => !gap.explanation);
    if (missingExplanation) {
        return {
            valid: false,
            gaps: mergedGaps,
            message: `Please explain your experience gap (${missingExplanation.fromDate} to ${missingExplanation.toDate}).`
        };
    }

    return {
        valid: true,
        gaps: mergedGaps
    };
};

const calculateTotalExperienceYearsFromEntries = (entries = []) => {
    const todayMs = getTodayUtcMs();
    const ranges = entries
        .map((entry) => {
            const startMs = parseDateOnlyToUtcMs(entry.fromDate);
            const endMs = entry.isCurrent ? todayMs : parseDateOnlyToUtcMs(entry.toDate);
            if (startMs === null || endMs === null || endMs < startMs) return null;
            return [startMs, endMs];
        })
        .filter(Boolean)
        .sort((a, b) => a[0] - b[0]);

    if (!ranges.length) return 0;

    const merged = [];
    for (const range of ranges) {
        const prev = merged[merged.length - 1];
        if (!prev || range[0] > prev[1] + MS_PER_DAY) {
            merged.push([...range]);
        } else {
            prev[1] = Math.max(prev[1], range[1]);
        }
    }

    const totalDays = merged.reduce((sum, [start, end]) => sum + Math.floor((end - start) / MS_PER_DAY) + 1, 0);
    return Math.round((totalDays / 365.25) * 10) / 10;
};

module.exports = {
    MIN_EXPERIENCE_GAP_DAYS,
    normalizeExperienceEntries,
    validateExperienceEntries,
    detectExperienceGaps,
    attachGapExplanationsAndValidate,
    calculateTotalExperienceYearsFromEntries
};
