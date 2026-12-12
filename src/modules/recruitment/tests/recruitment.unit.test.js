const test = require('node:test');
const assert = require('node:assert/strict');

const { parseJobDescription } = require('../services/jdParser.service');
const { computeContentHash, normalizePhoneDigits } = require('../utils/documentTextExtractor');
const { extractCandidateFieldsFromResume, computeDeterministicScreening } = require('../services/resumeScreeningAi.service');
const {
    buildBrandedClientEmailHtml,
    generateExcelSummaryBuffer,
    generateZipResumesBuffer,
    generateSimpleSummaryPdfBuffer
} = require('../services/clientBundle.service');
const { applyPublishingChannels } = require('../services/jobPublishing.service');

test('JD Parser extracts all required job requisition fields deterministically', async () => {
    const sampleJd = `
Job Title: Senior React Native Developer
Location: Gurugram (Hybrid)
Employment Type: Full-time
Experience: 4 - 7 Years
Openings: 3
Salary: 18 - 26 LPA
Education: B.Tech or MCA in Computer Science
Additional Requirements: Immediate to 30 days notice period preferred.

Responsibilities:
Build scalable mobile applications using React Native, TypeScript, Redux, REST API, and CI/CD pipelines.
`;

    const parsed = await parseJobDescription({
        companyId: null,
        rawText: sampleJd,
        fileName: 'react_native_jd.pdf'
    });

    assert.equal(parsed.title, 'Senior React Native Developer');
    assert.equal(parsed.experienceMin, 4);
    assert.equal(parsed.experienceMax, 7);
    assert.equal(parsed.workMode, 'Hybrid');
    assert.equal(parsed.employmentType, 'Full-time');
    assert.equal(parsed.openPositions, 3);
    assert.ok(parsed.salaryBudget.min >= 1800000);
    assert.ok(parsed.requiredSkills.includes('React Native'));
    assert.ok(parsed.requiredSkills.includes('TypeScript'));
    assert.ok(parsed.educationalRequirements.includes('B.Tech'));
    assert.ok(parsed.additionalRequirements.toLowerCase().includes('notice period'));
});

test('Document hash & phone normalization detect identical resume content regardless of whitespace', () => {
    const textA = 'Amit Kumar\namit.kumar@example.com\n98765-43210\nReact Native Developer with 4.5 years experience in Redux and TypeScript.';
    const textB = 'Amit   Kumar | amit.kumar@example.com | 9876543210 | React Native Developer with 4.5 years experience in Redux and TypeScript!';

    assert.equal(computeContentHash(textA), computeContentHash(textB));
    assert.equal(normalizePhoneDigits('+91 98765-43210'), '9876543210');
});

test('Resume extraction & advisory AI screening calculate match score, stars, and missing skills', () => {
    const resumeText = `
Amit Kumar
amit.kumar@example.com | +91 9876543210
Current Location: Gurugram
Preferred Location: Bengaluru / Gurugram
Notice Period: Immediate
Current CTC: 14 LPA
Expected CTC: 18 LPA
Current Company: FinTech Labs
Total Experience: 4.5 Years
Education: B.Tech Computer Science

Skills: React Native, JavaScript, Redux, REST API, Git
`;

    const extracted = extractCandidateFieldsFromResume(resumeText, 'Amit_Kumar_RN.pdf');
    assert.equal(extracted.email, 'amit.kumar@example.com');
    assert.equal(extracted.normalizedMobile, '9876543210');
    assert.equal(extracted.totalExperience, 4.5);
    assert.ok(extracted.primarySkills.includes('React Native'));
    assert.equal(extracted.noticePeriod, 'Immediate');

    const position = {
        title: 'React Native Developer',
        requiredSkills: ['React Native', 'TypeScript', 'Redux', 'REST API'],
        niceToHaveSkills: ['CI/CD'],
        experienceMin: 3,
        experienceMax: 6,
        location: 'Gurugram',
        educationalRequirements: 'B.Tech'
    };

    const screening = computeDeterministicScreening({ ...extracted, resumeRawText: resumeText }, position);
    assert.equal(screening.advisoryOnly, true);
    assert.ok(screening.matchScore >= 70 && screening.matchScore <= 99);
    assert.ok(screening.starRating >= 3);
    assert.ok(screening.matchedSkills.includes('React Native'));
    assert.ok(screening.missingSkills.includes('TypeScript'));
    assert.ok(screening.potentialGaps.some((g) => g.includes('TypeScript')));
});

test('Client bundle generators produce valid HTML, XLSX, ZIP, and PDF outputs', async () => {
    const position = { title: 'React Native Developer', positionCode: 'RN-0176', location: 'Gurugram' };
    const candidates = [{
        candidateName: 'Amit Kumar',
        email: 'amit@example.com',
        phone: '9876543210',
        totalExperience: 4.5,
        relevantExperience: 4.5,
        currentCompany: 'FinTech Labs',
        currentCTC: '14 LPA',
        proposedCTC: '18 LPA',
        rateCardType: 'Monthly',
        billingRate: '₹1,60,000',
        primarySkills: ['React Native', 'Redux'],
        currentLocation: 'Gurugram, HR',
        preferredLocation: 'Bengaluru / Gurugram',
        candidateAvailability: 'Immediate'
    }];

    const html = buildBrandedClientEmailHtml({
        submissionCode: 'SUB-0001',
        bucketCode: 'BK-0176',
        position,
        clientName: 'Acme Corp',
        candidates,
        portalUrl: 'https://app.talentcio.in/recruitment/client-review/abc123',
        attachmentsMeta: [{ filename: 'Candidate_Details_BK-0176.xlsx' }]
    });
    assert.ok(html.includes('BK-0176'));
    assert.ok(html.includes('Amit Kumar'));

    const xlsxBuf = await generateExcelSummaryBuffer({ position, bucketCode: 'BK-0176', submissionCode: 'SUB-0001', candidates });
    assert.equal(xlsxBuf.slice(0, 2).toString('utf8'), 'PK');

    const zipBuf = await generateZipResumesBuffer([]);
    assert.equal(zipBuf.slice(0, 2).toString('utf8'), 'PK');

    const pdfBuf = generateSimpleSummaryPdfBuffer({ position, bucketCode: 'BK-0176', submissionCode: 'SUB-0001', clientName: 'Acme Corp', candidates });
    assert.ok(pdfBuf.toString('utf8').startsWith('%PDF-1.4'));
});

test('Job publishing service toggles Draft -> Active -> Paused -> Closed cleanly', async () => {
    const mockPos = {
        companyId: null,
        positionCode: 'RN-0001',
        title: 'React Native Developer',
        location: 'Gurugram',
        workMode: 'Hybrid',
        employmentType: 'Full-time',
        requiredSkills: ['React Native'],
        openPositions: 2,
        jobDescription: 'Build mobile apps',
        status: 'Draft',
        publishing: {}
    };

    await applyPublishingChannels({
        position: mockPos,
        channels: { internal: true, resourceGateway: true, linkedin: true, action: 'publish' },
        company: { name: 'TalentCIO' }
    });
    assert.equal(mockPos.status, 'Active');
    assert.equal(mockPos.publishing.internal, true);
    assert.equal(mockPos.publishing.resourceGateway, true);
    assert.equal(mockPos.publishing.linkedinStatus, 'pending_oauth');

    await applyPublishingChannels({ position: mockPos, channels: { action: 'pause' } });
    assert.equal(mockPos.status, 'Paused');
    assert.equal(mockPos.publishing.internal, false);

    await applyPublishingChannels({ position: mockPos, channels: { action: 'close' } });
    assert.equal(mockPos.status, 'Closed');
});
