const axios = require('axios');
const AtsIntegrationConfig = require('../models/atsIntegrationConfig.model');
const { decrypt } = require('../../../common/utils/encryption');

const SKILLS_CATALOG = [
    'JavaScript', 'TypeScript', 'React', 'React Native', 'Next.js', 'Vue', 'Angular', 'Redux',
    'Node.js', 'Express', 'NestJS', 'Python', 'Django', 'FastAPI', 'Flask', 'Java', 'Spring Boot',
    'C#', '.NET', 'Go', 'Golang', 'Ruby on Rails', 'PHP', 'Laravel', 'Rust',
    'MongoDB', 'PostgreSQL', 'MySQL', 'Redis', 'Elasticsearch', 'DynamoDB', 'Oracle', 'SQL Server',
    'GraphQL', 'REST API', 'Microservices', 'Docker', 'Kubernetes', 'AWS', 'Azure', 'GCP',
    'Terraform', 'CI/CD', 'Jenkins', 'GitHub Actions', 'Linux', 'Git',
    'HTML', 'CSS', 'Tailwind CSS', 'SASS', 'Webpack', 'Vite', 'Expo',
    'Machine Learning', 'Deep Learning', 'NLP', 'LLM', 'TensorFlow', 'PyTorch', 'Pandas', 'Spark',
    'Selenium', 'Playwright', 'Cypress', 'Jest', 'JUnit', 'QA Automation',
    'Figma', 'UI/UX', 'Product Management', 'Agile', 'Scrum', 'JIRA', 'Salesforce', 'SAP',
    'HRMS', 'Recruitment', 'Talent Acquisition', 'B2B Sales', 'Account Management', 'Excel', 'Power BI', 'Tableau'
];

const escapeRegex = (val = '') => String(val).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const extractSkillsFromText = (text = '') => {
    const found = [];
    for (const skill of SKILLS_CATALOG) {
        const pattern = new RegExp(`(^|[^a-z0-9+#.])${escapeRegex(skill)}([^a-z0-9+#.]|$)`, 'i');
        if (pattern.test(text)) {
            found.push(skill);
        }
    }
    return found;
};

const parseHeuristicJD = (rawText = '', fallbackTitle = '') => {
    const text = String(rawText || '').replace(/\r\n/g, '\n');
    const lines = text.split('\n').map((l) => l.trim()).filter(Boolean);

    // 1. Job Title
    let title = '';
    const titleMatch = text.match(/(?:job\s*title|role|position|designation)\s*[:\-]\s*([^\n]{3,90})/i);
    if (titleMatch) {
        title = titleMatch[1].trim();
    } else if (lines.length > 0) {
        const candidateLine = lines.find((l) => l.length >= 3 && l.length <= 80 && !/^(job description|about us|company|overview)/i.test(l));
        title = candidateLine || fallbackTitle;
    }

    // 2. Experience Range
    let experienceMin = 0;
    let experienceMax = null;
    let experienceText = '';
    const expRange = text.match(/(\d+(?:\.\d+)?)\s*(?:-|to|–)\s*(\d+(?:\.\d+)?)\s*\+?\s*(?:years|yrs)/i);
    const expSingle = text.match(/(\d+(?:\.\d+)?)\s*\+?\s*(?:years|yrs)\s*(?:of\s*)?(?:experience|exp)?/i);
    if (expRange) {
        experienceMin = Number(expRange[1]) || 0;
        experienceMax = Number(expRange[2]) || null;
        experienceText = `${experienceMin} - ${experienceMax} Years`;
    } else if (expSingle) {
        experienceMin = Number(expSingle[1]) || 0;
        experienceText = `${experienceMin}+ Years`;
    }

    // 3. Location & Work Mode
    let location = '';
    const locMatch = text.match(/(?:location|job\s*location|work\s*location|city)\s*[:\-]\s*([^\n]{2,80})/i);
    if (locMatch) {
        location = locMatch[1].trim();
    } else {
        const cityMatch = text.match(/\b(Bengaluru|Bangalore|Gurugram|Gurgaon|Noida|Delhi|Mumbai|Pune|Hyderabad|Chennai|Kolkata|Remote|Pan India)\b/i);
        if (cityMatch) location = cityMatch[1];
    }

    let workMode = 'Onsite';
    if (/\bhybrid\b/i.test(text)) workMode = 'Hybrid';
    else if (/\bremote\b|\bwork from home\b|\bwfh\b/i.test(text)) workMode = 'Remote';

    // 4. Employment Type
    let employmentType = 'Full-time';
    if (/\bcontract(?:ual)?\b/i.test(text)) employmentType = 'Contract';
    else if (/\bintern(?:ship)?\b/i.test(text)) employmentType = 'Internship';
    else if (/\bfreelance\b/i.test(text)) employmentType = 'Freelance';
    else if (/\bpart[\s\-]?time\b/i.test(text)) employmentType = 'Part-time';

    // 5. Salary / Budget
    const salaryBudget = { min: null, max: null, currency: 'INR', period: 'Annual', isNegotiable: false, displayText: '' };
    const lpaMatch = text.match(/(?:salary|budget|ctc|package|compensation)\s*[:\-]?\s*(?:INR|Rs\.?|₹)?\s*(\d+(?:\.\d+)?)\s*(?:-|to|–)\s*(\d+(?:\.\d+)?)\s*(LPA|Lakhs?|Lacs?|K)?/i)
        || text.match(/(?:INR|Rs\.?|₹)\s*(\d+(?:\.\d+)?)\s*(?:-|to|–)\s*(\d+(?:\.\d+)?)\s*(LPA|Lakhs?|Lacs?)/i);
    if (lpaMatch) {
        const multiplier = /lpa|lakh|lac/i.test(lpaMatch[3] || '') ? 100000 : (/k/i.test(lpaMatch[3] || '') ? 1000 : 1);
        salaryBudget.min = Math.round(Number(lpaMatch[1]) * multiplier);
        salaryBudget.max = Math.round(Number(lpaMatch[2]) * multiplier);
        salaryBudget.displayText = `${lpaMatch[1]} - ${lpaMatch[2]} ${lpaMatch[3] || ''}`.trim();
    } else {
        const budgetLine = text.match(/(?:salary|ctc|compensation|budget)\s*[:\-]\s*([^\n]{3,60})/i);
        if (budgetLine) salaryBudget.displayText = budgetLine[1].trim();
    }

    // 6. Open Positions
    let openPositions = 1;
    const openMatch = text.match(/(?:openings|open\s*positions?|vacancies|no\.?\s*of\s*positions?)\s*[:\-]?\s*(\d{1,3})/i);
    if (openMatch) {
        openPositions = Math.max(1, Number(openMatch[1]) || 1);
    }

    // 7. Educational Requirements
    let educationalRequirements = '';
    const eduSection = text.match(/(?:education(?:al)?\s*(?:requirements?|qualifications?)?|qualification)\s*[:\-]\s*([^\n]{3,200})/i);
    if (eduSection) {
        educationalRequirements = eduSection[1].trim();
    } else {
        const degreeMatches = text.match(/\b(B\.?\s?Tech|B\.?\s?E\.?|M\.?\s?Tech|MCA|BCA|MBA|B\.?\s?Sc|M\.?\s?Sc|Bachelor'?s?\s+degree|Master'?s?\s+degree|Graduate|Any\s+Graduate)\b[^.\n]{0,60}/gi);
        if (degreeMatches?.length) {
            educationalRequirements = [...new Set(degreeMatches.map((d) => d.trim()))].slice(0, 3).join(', ');
        }
    }

    // 8. Additional Requirements
    let additionalRequirements = '';
    const addMatch = text.match(/(?:additional\s*requirements?|preferred|good\s*to\s*have|bonus|shift|notice\s*period)\s*[:\-]\s*([^\n]{3,240})/i);
    if (addMatch) {
        additionalRequirements = addMatch[1].trim();
    }

    // 9. Skills
    const detectedSkills = extractSkillsFromText(text);
    const requiredSkills = detectedSkills.slice(0, 12);
    const niceToHaveSkills = detectedSkills.slice(12, 20);

    return {
        title: title || fallbackTitle || 'Untitled Position',
        requiredSkills,
        niceToHaveSkills,
        experienceMin,
        experienceMax,
        experienceText,
        location,
        workMode,
        employmentType,
        salaryBudget,
        openPositions,
        jobDescription: text,
        educationalRequirements,
        additionalRequirements,
        parserMode: 'heuristic',
        parserProvider: 'talentcio-heuristic-v1'
    };
};

const resolveAiConfig = async (companyId) => {
    const config = companyId
        ? await AtsIntegrationConfig.findOne({ companyId }).lean()
        : null;

    const companyAi = config?.aiSettings || {};
    if (companyAi.enabled === false) {
        return { provider: 'heuristic', apiKey: '', model: '' };
    }

    const customKey = companyAi.apiKeyEncrypted ? decrypt(companyAi.apiKeyEncrypted) : '';
    const preferred = companyAi.provider || 'auto';

    if ((preferred === 'openai' || preferred === 'auto') && (customKey || process.env.OPENAI_API_KEY)) {
        return {
            provider: 'openai',
            apiKey: customKey || process.env.OPENAI_API_KEY,
            model: companyAi.model || process.env.OPENAI_MODEL || 'gpt-4o-mini'
        };
    }
    if ((preferred === 'nvidia' || preferred === 'auto') && (customKey || process.env.NVIDIA_API_KEY)) {
        return {
            provider: 'nvidia',
            apiKey: customKey || process.env.NVIDIA_API_KEY,
            model: companyAi.model || process.env.NVIDIA_MODEL || 'meta/llama-3.1-70b-instruct'
        };
    }
    if ((preferred === 'gemini' || preferred === 'auto') && (customKey || process.env.GEMINI_API_KEY)) {
        return {
            provider: 'gemini',
            apiKey: customKey || process.env.GEMINI_API_KEY,
            model: companyAi.model || process.env.GEMINI_MODEL || 'gemini-2.0-flash'
        };
    }

    return { provider: 'heuristic', apiKey: '', model: '' };
};

const callLlmJson = async ({ provider, apiKey, model }, systemPrompt, userPrompt) => {
    if (!apiKey || provider === 'heuristic') return null;

    try {
        if (provider === 'openai' || provider === 'nvidia') {
            const endpoint = provider === 'nvidia'
                ? 'https://integrate.api.nvidia.com/v1/chat/completions'
                : 'https://api.openai.com/v1/chat/completions';

            const resp = await axios.post(
                endpoint,
                {
                    model,
                    temperature: 0.1,
                    response_format: { type: 'json_object' },
                    messages: [
                        { role: 'system', content: systemPrompt },
                        { role: 'user', content: userPrompt }
                    ]
                },
                {
                    timeout: 25000,
                    headers: {
                        Authorization: `Bearer ${apiKey}`,
                        'Content-Type': 'application/json'
                    }
                }
            );
            const content = resp.data?.choices?.[0]?.message?.content;
            return content ? JSON.parse(content) : null;
        }

        if (provider === 'gemini') {
            const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey)}`;
            const resp = await axios.post(
                endpoint,
                {
                    contents: [{ parts: [{ text: `${systemPrompt}\n\n${userPrompt}` }] }],
                    generationConfig: { responseMimeType: 'application/json', temperature: 0.1 }
                },
                { timeout: 25000 }
            );
            const content = resp.data?.candidates?.[0]?.content?.parts?.[0]?.text;
            return content ? JSON.parse(content) : null;
        }
    } catch (err) {
        console.warn(`[Recruitment AI] ${provider} call failed, falling back to heuristic:`, err.message);
    }
    return null;
};

const parseJobDescription = async ({ companyId, rawText, fileName = '' }) => {
    const fallbackTitle = fileName.replace(/\.[^.]+$/, '').replace(/[_-]+/g, ' ').trim();
    const heuristicResult = parseHeuristicJD(rawText, fallbackTitle);

    const aiConfig = await resolveAiConfig(companyId);
    if (aiConfig.provider === 'heuristic' || !String(rawText || '').trim()) {
        return heuristicResult;
    }

    const systemPrompt = `You extract structured Job Requisition fields from a Job Description into strict JSON with keys:
title (string), requiredSkills (string[]), niceToHaveSkills (string[]), experienceMin (number), experienceMax (number|null), experienceText (string), location (string), workMode ("Onsite"|"Hybrid"|"Remote"|"Flexible"), employmentType ("Full-time"|"Part-time"|"Contract"|"Freelance"|"Internship"), salaryBudget ({min:number|null,max:number|null,currency:string,period:"Annual"|"Monthly",displayText:string}), openPositions (number), jobDescription (string - clean formatted summary & responsibilities), educationalRequirements (string), additionalRequirements (string).`;

    const aiParsed = await callLlmJson(aiConfig, systemPrompt, `Extract fields from this JD:\n\n${String(rawText).slice(0, 14000)}`);
    if (!aiParsed || typeof aiParsed !== 'object') {
        return heuristicResult;
    }

    return {
        ...heuristicResult,
        title: aiParsed.title || heuristicResult.title,
        requiredSkills: Array.isArray(aiParsed.requiredSkills) && aiParsed.requiredSkills.length ? aiParsed.requiredSkills : heuristicResult.requiredSkills,
        niceToHaveSkills: Array.isArray(aiParsed.niceToHaveSkills) ? aiParsed.niceToHaveSkills : heuristicResult.niceToHaveSkills,
        experienceMin: Number.isFinite(Number(aiParsed.experienceMin)) ? Number(aiParsed.experienceMin) : heuristicResult.experienceMin,
        experienceMax: aiParsed.experienceMax !== null && Number.isFinite(Number(aiParsed.experienceMax)) ? Number(aiParsed.experienceMax) : heuristicResult.experienceMax,
        experienceText: aiParsed.experienceText || heuristicResult.experienceText,
        location: aiParsed.location || heuristicResult.location,
        workMode: ['Onsite', 'Hybrid', 'Remote', 'Flexible'].includes(aiParsed.workMode) ? aiParsed.workMode : heuristicResult.workMode,
        employmentType: ['Full-time', 'Part-time', 'Contract', 'Freelance', 'Internship'].includes(aiParsed.employmentType) ? aiParsed.employmentType : heuristicResult.employmentType,
        salaryBudget: aiParsed.salaryBudget && typeof aiParsed.salaryBudget === 'object'
            ? { ...heuristicResult.salaryBudget, ...aiParsed.salaryBudget }
            : heuristicResult.salaryBudget,
        openPositions: Math.max(1, Number(aiParsed.openPositions) || heuristicResult.openPositions),
        jobDescription: aiParsed.jobDescription || heuristicResult.jobDescription,
        educationalRequirements: aiParsed.educationalRequirements || heuristicResult.educationalRequirements,
        additionalRequirements: aiParsed.additionalRequirements || heuristicResult.additionalRequirements,
        parserMode: 'ai',
        parserProvider: `${aiConfig.provider}:${aiConfig.model}`
    };
};

module.exports = {
    SKILLS_CATALOG,
    extractSkillsFromText,
    parseJobDescription,
    resolveAiConfig,
    callLlmJson
};
