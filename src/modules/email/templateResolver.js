// Clean, deduplicated list of supported placeholders
const TEMPLATE_PLACEHOLDERS = [
    'candidateName',
    'firstName',
    'lastName',
    'email',
    'phone',
    'jobTitle',
    'designation',
    'clientName',
    'companyName',
    'department',
    'location',
    'managerName',
    'managerEmail',
    'recruiterName',
    'requestId',
    'currentStatus',
    'interviewDate',
    'interviewTime',
    'roundName',
    'interviewerName',
    'interviewLink',
    'customFields',
    'additionalDetails',
    'customNote',
    'offerDate',
    'joiningDate',
    'submissionDeadline',
    'portalLink',
    'credentialsSection',
    'requestedSectionsBlock',
    'requestedDocumentsBlock',
    'sharedFilesBlock',
    'deadlineBlock',
    'portalButton',
    'employeeCode',
    'employeeId',
    'exitType',
    'lastWorkingDay',
    'documentList',
    'documentListBlock',
    'personalNote',
    'offboardingStatus',
    'hrRemarks',
    'currentYear',
    'currentDate',
    'JD'
];

const CRM_EMAIL_TEMPLATE_PLACEHOLDERS = [
    'companyName',
    'contactPerson',
    'firstName',
    'lastName',
    'fullName',
    'email',
    'emailId',
    'mobileNo',
    'phoneNumber',
    'phone',
    'designation',
    'industry',
    'address',
    'rating',
    'status',
    'leadStatus',
    'source',
    'leadSource',
    'remarks',
    'senderName',
    'senderEmail',
    'senderPhone',
    'senderCompany',
    'senderDesignation',
    'senderRole',
    'meetingLink',
    'proposalDetails',
    'customNote',
    'currentDate',
    'currentYear'
];

// Backwards-compatible aliases accepted in template validation
const PLACEHOLDER_ALIASES = [
    ...TEMPLATE_PLACEHOLDERS,
    ...CRM_EMAIL_TEMPLATE_PLACEHOLDERS,
    'fullName',
    'candidateEmail',
    'workEmail',
    'mobile',
    'phoneNumber',
    'roleTitle',
    'client',
    'dateOfOffer',
    'workLocation',
    'scheduledDate',
    'interviewRound',
    'employeeFirstName',
    'employeeFullName',
    'customFieldsTable'
];

const GENERAL_EMAIL_TEMPLATE_PLACEHOLDERS = [
    'firstName',
    'lastName',
    'fullName',
    'email',
    'workEmail',
    'mobile',
    'phoneNumber',
    'jobTitle',
    'designation',
    'department',
    'location',
    'managerName',
    'managerEmail',
    'companyName',
    'employeeCode',
    'exitType',
    'lastWorkingDay',
    'documentList',
    'documentListBlock',
    'personalNote',
    'offboardingStatus',
    'hrRemarks',
    'joiningDate',
    'currentYear',
    'currentDate'
];

const ONBOARDING_EMAIL_TEMPLATE_PLACEHOLDERS = [
    'firstName',
    'lastName',
    'fullName',
    'email',
    'phone',
    'designation',
    'department',
    'offerDate',
    'dateOfOffer',
    'joiningDate',
    'workLocation',
    'submissionDeadline',
    'portalLink',
    'credentialsSection',
    'requestedSectionsBlock',
    'requestedDocumentsBlock',
    'sharedFilesBlock',
    'deadlineBlock',
    'portalButton',
    'currentYear',
    'currentDate'
];

const OFFBOARDING_EMAIL_TEMPLATE_PLACEHOLDERS = [
    'firstName',
    'lastName',
    'fullName',
    'email',
    'designation',
    'department',
    'joiningDate',
    'lastWorkingDay',
    'exitType',
    'companyName',
    'currentYear',
    'currentDate'
];

const getSupportedPlaceholderTokens = (placeholders = TEMPLATE_PLACEHOLDERS) => placeholders.map((placeholder) => `{{${placeholder}}}`);
const SUPPORTED_PLACEHOLDER_PATTERN = PLACEHOLDER_ALIASES.join('|');

const PLACEHOLDER_REGEX = /\{\{\s*([a-zA-Z0-9_]+)\s*\}\}/g;
const HTML_TAG_REGEX = /<\/?[a-z][\s\S]*>/i;
const COMMON_PLACEHOLDER_BOUNDARY_REGEX = /(?<!\})\}(\s*)\{\{/g;
const SINGLE_BRACE_PLACEHOLDER_REGEX = new RegExp(`(?<!\\{)\\{\\s*(${SUPPORTED_PLACEHOLDER_PATTERN})\\s*\\}(?!\\})`, 'g');
const MISSING_OPEN_BRACE_PLACEHOLDER_REGEX = new RegExp(`(?<!\\{)\\{\\s*(${SUPPORTED_PLACEHOLDER_PATTERN})\\s*\\}\\}`, 'g');
const MISSING_CLOSE_BRACE_PLACEHOLDER_REGEX = new RegExp(`\\{\\{\\s*(${SUPPORTED_PLACEHOLDER_PATTERN})\\s*\\}(?!\\})`, 'g');
const CANONICAL_PLACEHOLDER_REGEX = new RegExp(`\\{\\{\\s*(${SUPPORTED_PLACEHOLDER_PATTERN})\\s*\\}\\}`, 'g');

const normalizeTemplatePlaceholders = (template) => String(template || '')
    .replace(COMMON_PLACEHOLDER_BOUNDARY_REGEX, '}}$1{{')
    .replace(MISSING_OPEN_BRACE_PLACEHOLDER_REGEX, '{{$1}}')
    .replace(MISSING_CLOSE_BRACE_PLACEHOLDER_REGEX, '{{$1}}')
    .replace(SINGLE_BRACE_PLACEHOLDER_REGEX, '{{$1}}')
    .replace(CANONICAL_PLACEHOLDER_REGEX, '{{$1}}');

const getLineAndColumn = (input, index) => {
    const content = normalizeTemplatePlaceholders(input);
    const lines = content.slice(0, index).split('\n');
    return {
        line: lines.length,
        column: (lines[lines.length - 1] || '').length + 1
    };
};

const validateTemplateSyntax = (template, allowedPlaceholders = TEMPLATE_PLACEHOLDERS) => {
    const content = normalizeTemplatePlaceholders(template);

    for (let index = 0; index < content.length - 1; index += 1) {
        const currentPair = content.slice(index, index + 2);

        if (currentPair === '{{') {
            const closingIndex = content.indexOf('}}', index + 2);
            if (closingIndex === -1) {
                const { line, column } = getLineAndColumn(content, index);
                return {
                    valid: false,
                    message: `Invalid placeholder syntax at line ${line}:${column}. Expected '}}' to close '{{'.`
                };
            }

            const token = content.slice(index + 2, closingIndex).trim();
            if (!token) {
                const { line, column } = getLineAndColumn(content, index);
                return {
                    valid: false,
                    message: `Empty placeholder found at line ${line}:${column}.`
                };
            }

            if (!/^[a-zA-Z0-9_]+$/.test(token)) {
                const { line, column } = getLineAndColumn(content, index);
                return {
                    valid: false,
                    message: `Invalid placeholder '${token}' at line ${line}:${column}. Use letters, numbers, or underscores only.`
                };
            }

            const checkList = allowedPlaceholders === TEMPLATE_PLACEHOLDERS ? PLACEHOLDER_ALIASES : allowedPlaceholders;
            if (Array.isArray(checkList) && checkList.length && !checkList.includes(token)) {
                const { line, column } = getLineAndColumn(content, index);
                return {
                    valid: false,
                    message: `Unknown placeholder '${token}' at line ${line}:${column}. Supported placeholders: ${getSupportedPlaceholderTokens(allowedPlaceholders).join(', ')}.`
                };
            }

            index = closingIndex + 1;
            continue;
        }

        if (currentPair === '}}') {
            const { line, column } = getLineAndColumn(content, index);
            return {
                valid: false,
                message: `Unexpected '}}' at line ${line}:${column}.`
            };
        }
    }

    return { valid: true };
};

function resolveTemplate(template, data) {
    return normalizeTemplatePlaceholders(template).replace(PLACEHOLDER_REGEX, (_, key) => data[key] ?? '');
}

const hasHtmlMarkup = (content) => HTML_TAG_REGEX.test(String(content || ''));

const escapeHtml = (content) => String(content || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');

const TRUSTED_HTML_PLACEHOLDERS = new Set([
    'credentialsSection',
    'requestedSectionsBlock',
    'requestedDocumentsBlock',
    'sharedFilesBlock',
    'deadlineBlock',
    'portalButton',
    'documentListBlock',
    'personalNote',
    'JD'
]);

const formatPlainTextBodyAsHtml = (content = '') => {
    const body = String(content || '');
    if (!body.trim()) return '';

    const paragraphs = body.split(/\r?\n\r?\n/);
    const htmlParagraphs = paragraphs.map((block) => {
        if (!block.trim()) {
            return '<div style="height: 16px; line-height: 16px;">&nbsp;</div>';
        }
        const lines = block.split(/\r?\n/).map((line) => {
            const escaped = escapeHtml(line);
            return escaped.replace(/ {2,}/g, (match) => '&nbsp;'.repeat(match.length));
        });
        return `<p style="margin: 0 0 16px 0; line-height: 1.6; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; font-size: 14px; color: #1e293b;">${lines.join('<br/>')}</p>`;
    });

    return `<div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; font-size: 14px; line-height: 1.6; color: #1e293b;">${htmlParagraphs.join('\n')}</div>`;
};

const formatTemplateBodyAsHtml = (content) => {
    const body = String(content || '');
    if (!body.trim()) return '';
    if (hasHtmlMarkup(body)) return body;

    return formatPlainTextBodyAsHtml(body);
};

const renderTemplateBody = (template, data = {}) => {
    const normalizedTemplate = normalizeTemplatePlaceholders(template);
    if (!normalizedTemplate.trim()) return '';

    if (hasHtmlMarkup(normalizedTemplate)) {
        return resolveTemplate(normalizedTemplate, data);
    }

    const htmlMarkers = [];
    const templateWithMarkers = normalizedTemplate.replace(PLACEHOLDER_REGEX, (_, key) => {
        const rawValue = data[key] ?? '';
        if (TRUSTED_HTML_PLACEHOLDERS.has(key) && hasHtmlMarkup(rawValue)) {
            const marker = `__TRUSTED_HTML_BLOCK_${htmlMarkers.length}__`;
            htmlMarkers.push({ marker, html: String(rawValue) });
            return marker;
        }
        return rawValue;
    });

    let renderedHtml = formatPlainTextBodyAsHtml(templateWithMarkers);
    htmlMarkers.forEach(({ marker, html }) => {
        renderedHtml = renderedHtml
            .replace(new RegExp(`<p[^>]*>\\s*${marker}\\s*</p>`, 'g'), `<div style="margin: 12px 0;">${html}</div>`)
            .split(marker)
            .join(html);
    });

    return renderedHtml;
};

module.exports = {
    HTML_TAG_REGEX,
    COMMON_PLACEHOLDER_BOUNDARY_REGEX,
    CANONICAL_PLACEHOLDER_REGEX,
    PLACEHOLDER_REGEX,
    MISSING_CLOSE_BRACE_PLACEHOLDER_REGEX,
    MISSING_OPEN_BRACE_PLACEHOLDER_REGEX,
    SINGLE_BRACE_PLACEHOLDER_REGEX,
    TEMPLATE_PLACEHOLDERS,
    CRM_EMAIL_TEMPLATE_PLACEHOLDERS,
    GENERAL_EMAIL_TEMPLATE_PLACEHOLDERS,
    ONBOARDING_EMAIL_TEMPLATE_PLACEHOLDERS,
    OFFBOARDING_EMAIL_TEMPLATE_PLACEHOLDERS,
    formatTemplateBodyAsHtml,
    getSupportedPlaceholderTokens,
    hasHtmlMarkup,
    normalizeTemplatePlaceholders,
    renderTemplateBody,
    resolveTemplate,
    validateTemplateSyntax
};
