const { extractSkillsFromText, resolveAiConfig, callLlmJson } = require('./jdParser.service');
const { normalizePhoneDigits } = require('../utils/documentTextExtractor');

/**
 * Extracts structured candidate details from raw resume text using deterministic parsing.
 */
const extractCandidateFieldsFromResume = (rawText = '', fileName = '') => {
    const text = String(rawText || '').replace(/\r\n/g, '\n');
    const lines = text.split('\n').map((l) => l.trim()).filter(Boolean);

    const emailMatch = text.match(/[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/);
    const email = emailMatch ? emailMatch[0].toLowerCase().trim() : '';

    const phoneMatch = text.match(/(?:\+?\d{1,3}[\s.-]?)?(?:\(?\d{3,5}\)?[\s.-]?)?\d{3,5}[\s.-]?\d{4,6}/);
    const phone = phoneMatch ? phoneMatch[0].trim() : '';

    let candidateName = '';
    for (const line of lines.slice(0, 7)) {
        if (/@|http|www\.|resume|curriculum|vitae|phone|mobile|email|address/i.test(line)) continue;
        if (/\d{5,}/.test(line)) continue;
        const words = line.split(/\s+/).filter(Boolean);
        if (words.length >= 2 && words.length <= 5 && line.length <= 55) {
            candidateName = line.replace(/[^a-zA-Z.\s'-]/g, '').trim();
            if (candidateName) break;
        }
    }
    if (!candidateName && fileName) {
        candidateName = fileName
            .replace(/\.[^.]+$/, '')
            .replace(/[_-]+/g, ' ')
            .replace(/\b(resume|cv|updated|final|latest)\b/gi, '')
            .trim();
    }

    const expMatches = [...text.matchAll(/(\d+(?:\.\d+)?)\s*\+?\s*(?:years|yrs)\s*(?:of\s*)?(?:total\s*)?(?:experience|exp)?/gi)];
    const expValues = expMatches.map((m) => Number(m[1])).filter((n) => Number.isFinite(n) && n >= 0 && n <= 45);
    const totalExperience = expValues.length ? Math.max(...expValues) : 0;

    const skills = extractSkillsFromText(text);

    const locMatch = text.match(/(?:current\s*location|location|city|residing\s*in)\s*[:\-]\s*([^\n,;]{2,50})/i)
        || text.match(/\b(Bengaluru|Bangalore|Gurugram|Gurgaon|Noida|New Delhi|Delhi|Mumbai|Pune|Hyderabad|Chennai|Kolkata)\b/i);
    const currentLocation = locMatch ? locMatch[1].trim() : '';

    const prefLocMatch = text.match(/(?:preferred\s*location|relocate\s*to)\s*[:\-]\s*([^\n]{2,60})/i);
    const preferredLocation = prefLocMatch ? prefLocMatch[1].trim() : currentLocation;

    const noticeMatch = text.match(/(?:notice\s*period|availability)\s*[:\-]\s*([^\n,;]{2,40})/i)
        || text.match(/\b(immediate\s*joiner|immediate|15\s*days|30\s*days|45\s*days|60\s*days|90\s*days)\b/i);
    const noticePeriod = noticeMatch ? noticeMatch[1].trim() : '';

    const ctcMatch = text.match(/(?:current\s*ctc|current\s*salary)\s*[:\-]\s*([^\n,;]{2,35})/i);
    const ectcMatch = text.match(/(?:expected\s*ctc|expected\s*salary)\s*[:\-]\s*([^\n,;]{2,35})/i);
    const companyMatch = text.match(/(?:current\s*company|employer|working\s*at)\s*[:\-]\s*([^\n,;]{2,60})/i);
    const eduMatch = text.match(/\b(B\.?\s?Tech|B\.?\s?E\.?|M\.?\s?Tech|MCA|BCA|MBA|B\.?\s?Sc|M\.?\s?Sc|Ph\.?D)\b[^\n]{0,50}/i);

    return {
        candidateName: candidateName || 'Candidate',
        email,
        phone,
        normalizedMobile: normalizePhoneDigits(phone),
        totalExperience,
        relevantExperience: totalExperience,
        currentCompany: companyMatch ? companyMatch[1].trim() : '',
        currentCTC: ctcMatch ? ctcMatch[1].trim() : '',
        expectedCTC: ectcMatch ? ectcMatch[1].trim() : '',
        primarySkills: skills.slice(0, 12),
        secondarySkills: skills.slice(12, 20),
        education: eduMatch ? eduMatch[0].trim() : '',
        currentLocation,
        preferredLocation,
        noticePeriod,
        availabilityLabel: noticePeriod || 'TBD'
    };
};

const computeDeterministicScreening = (candidate, position) => {
    const reqSkills = (position.requiredSkills || []).map((s) => String(s).trim()).filter(Boolean);
    const niceSkills = (position.niceToHaveSkills || []).map((s) => String(s).trim()).filter(Boolean);
    const resumeTextLower = String(candidate.resumeRawText || '').toLowerCase();
    const candSkillsLower = new Set([
        ...(candidate.primarySkills || []),
        ...(candidate.secondarySkills || [])
    ].map((s) => String(s).toLowerCase().trim()));

    const hasSkill = (skill) => {
        const lower = skill.toLowerCase();
        return candSkillsLower.has(lower) || resumeTextLower.includes(lower);
    };

    const matchedRequired = reqSkills.filter(hasSkill);
    const missingRequired = reqSkills.filter((s) => !hasSkill(s));
    const matchedNice = niceSkills.filter(hasSkill);

    // 1. Skills Weight (65%)
    let skillScore = 50;
    if (reqSkills.length > 0) {
        const reqRatio = matchedRequired.length / reqSkills.length;
        const niceBonus = niceSkills.length > 0 ? (matchedNice.length / niceSkills.length) * 10 : 0;
        skillScore = Math.min(65, Math.round(reqRatio * 55 + niceBonus));
    } else if (candSkillsLower.size > 0) {
        skillScore = Math.min(60, 35 + candSkillsLower.size * 3);
    }

    // 2. Experience Weight (25%)
    const candExp = Number(candidate.totalExperience || 0);
    const minExp = Number(position.experienceMin || 0);
    const maxExp = position.experienceMax !== null && position.experienceMax !== undefined
        ? Number(position.experienceMax)
        : null;

    let expScore = 20;
    const potentialGaps = [];
    if (minExp > 0 && candExp < minExp) {
        const deficit = minExp - candExp;
        expScore = Math.max(5, Math.round(25 - deficit * 7));
        potentialGaps.push(`Candidate experience (${candExp} yrs) is below minimum required (${minExp} yrs).`);
    } else if (maxExp !== null && candExp > maxExp + 3) {
        expScore = 18;
        potentialGaps.push(`Candidate experience (${candExp} yrs) exceeds target upper range (${maxExp} yrs).`);
    } else {
        expScore = 25;
    }

    // 3. Education & Location Alignment (10%)
    let metaScore = 6;
    if (position.location && candidate.currentLocation) {
        const locA = position.location.toLowerCase();
        const locB = `${candidate.currentLocation} ${candidate.preferredLocation}`.toLowerCase();
        if (locA.includes('remote') || locB.includes(locA.split(',')[0].trim())) {
            metaScore += 2;
        }
    }
    if (position.educationalRequirements && candidate.education) {
        metaScore += 2;
    }

    const matchScore = Math.max(10, Math.min(99, skillScore + expScore + metaScore));

    let starRating = 1.0;
    if (matchScore >= 90) starRating = 5.0;
    else if (matchScore >= 80) starRating = 4.0;
    else if (matchScore >= 65) starRating = 3.0;
    else if (matchScore >= 45) starRating = 2.0;

    let recommendation = 'Weak Match';
    if (matchScore >= 85) recommendation = 'Strong Match';
    else if (matchScore >= 72) recommendation = 'Good Match';
    else if (matchScore >= 55) recommendation = 'Moderate Match';

    if (missingRequired.length > 0) {
        potentialGaps.push(`Missing required skills: ${missingRequired.slice(0, 5).join(', ')}.`);
    }

    const topMatched = matchedRequired.slice(0, 4).join(', ') || (candidate.primarySkills || []).slice(0, 3).join(', ') || 'general background';
    const keyInsight = `${recommendation}. ${candExp} yrs exp with ${topMatched}.${missingRequired.length ? ` Missing: ${missingRequired.slice(0, 2).join(', ')}.` : ''}`;
    const summary = `${candidate.candidateName} brings ${candExp} years of experience${candidate.currentCompany ? ` (currently/recently at ${candidate.currentCompany})` : ''}. Matches ${matchedRequired.length}/${reqSkills.length || 'N/A'} required skills for ${position.title}.`;

    return {
        status: 'screened',
        matchScore,
        starRating,
        matchedSkills: [...new Set([...matchedRequired, ...matchedNice])],
        missingSkills: missingRequired,
        keyInsight,
        summary,
        relevantExperience: `${candidate.relevantExperience || candExp} Years`,
        potentialGaps,
        recommendation,
        advisoryOnly: true,
        provider: 'talentcio-deterministic-v1',
        screenedAt: new Date()
    };
};

const screenCandidateAgainstPosition = async ({ companyId, candidate, position }) => {
    const baseline = computeDeterministicScreening(candidate, position);
    const aiConfig = await resolveAiConfig(companyId);

    if (aiConfig.provider === 'heuristic' || !String(candidate.resumeRawText || '').trim()) {
        return baseline;
    }

    const systemPrompt = `You are an advisory recruitment screening assistant. Compare the Candidate Resume against the Job Description and return strict JSON:
{
  "matchScore": number (0-100),
  "starRating": number (1-5 integer or .5),
  "matchedSkills": string[],
  "missingSkills": string[],
  "keyInsight": string (one concise sentence <= 140 chars),
  "summary": string (2-3 sentences),
  "relevantExperience": string,
  "potentialGaps": string[],
  "recommendation": "Strong Match" | "Good Match" | "Moderate Match" | "Weak Match"
}
Final hiring decisions belong strictly to human reviewers.`;

    const userPrompt = `JOB TITLE: ${position.title}
REQUIRED SKILLS: ${(position.requiredSkills || []).join(', ')}
EXPERIENCE: ${position.experienceMin || 0} - ${position.experienceMax || 'Open'} years
EDUCATION: ${position.educationalRequirements || 'Any'}
JD SUMMARY: ${String(position.jobDescription || '').slice(0, 3500)}

CANDIDATE: ${candidate.candidateName} (${candidate.totalExperience || 0} yrs)
RESUME TEXT:
${String(candidate.resumeRawText || '').slice(0, 7000)}`;

    const aiRes = await callLlmJson(aiConfig, systemPrompt, userPrompt);
    if (!aiRes || typeof aiRes !== 'object') {
        return baseline;
    }

    const score = Number.isFinite(Number(aiRes.matchScore))
        ? Math.max(0, Math.min(100, Math.round(Number(aiRes.matchScore))))
        : baseline.matchScore;

    const validRecs = new Set(['Strong Match', 'Good Match', 'Moderate Match', 'Weak Match']);

    return {
        status: 'screened',
        matchScore: score,
        starRating: Number.isFinite(Number(aiRes.starRating))
            ? Math.max(1, Math.min(5, Number(aiRes.starRating)))
            : baseline.starRating,
        matchedSkills: Array.isArray(aiRes.matchedSkills) ? aiRes.matchedSkills : baseline.matchedSkills,
        missingSkills: Array.isArray(aiRes.missingSkills) ? aiRes.missingSkills : baseline.missingSkills,
        keyInsight: aiRes.keyInsight || baseline.keyInsight,
        summary: aiRes.summary || baseline.summary,
        relevantExperience: aiRes.relevantExperience || baseline.relevantExperience,
        potentialGaps: Array.isArray(aiRes.potentialGaps) ? aiRes.potentialGaps : baseline.potentialGaps,
        recommendation: validRecs.has(aiRes.recommendation) ? aiRes.recommendation : baseline.recommendation,
        advisoryOnly: true,
        provider: `${aiConfig.provider}:${aiConfig.model}`,
        screenedAt: new Date()
    };
};

module.exports = {
    extractCandidateFieldsFromResume,
    computeDeterministicScreening,
    screenCandidateAgainstPosition
};
