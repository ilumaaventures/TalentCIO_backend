const crypto = require('crypto');
const multer = require('multer');
const pdfParse = require('pdf-parse');
const mammoth = require('mammoth');

const ALLOWED_DOC_EXTENSIONS = new Set(['pdf', 'doc', 'docx', 'txt']);
const ALLOWED_DOC_MIMES = new Set([
    'application/pdf',
    'application/msword',
    'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    'text/plain',
    'application/octet-stream'
]);

const getFileExtension = (fileName = '') => {
    const parts = String(fileName || '').toLowerCase().split('.');
    return parts.length > 1 ? parts.pop() : '';
};

const createDocUploadMiddleware = (maxFiles = 1) => multer({
    storage: multer.memoryStorage(),
    limits: {
        fileSize: 10 * 1024 * 1024,
        files: maxFiles
    },
    fileFilter: (req, file, cb) => {
        const ext = getFileExtension(file.originalname);
        const mimeAllowed = ALLOWED_DOC_MIMES.has(String(file.mimetype || '').toLowerCase());
        const extAllowed = ALLOWED_DOC_EXTENSIONS.has(ext);
        if (!extAllowed && !mimeAllowed) {
            return cb(new Error('Unsupported file format. Allowed formats: PDF, DOC, DOCX, TXT.'));
        }
        if (!extAllowed) {
            return cb(new Error('Unsupported file extension. Allowed extensions: .pdf, .doc, .docx, .txt.'));
        }
        return cb(null, true);
    }
});

/**
 * Fallback printable ASCII/UTF-8 text extraction for legacy binary .doc files
 * when mammoth cannot parse OLE2 compound binary containers.
 */
const extractLegacyDocStrings = (buffer) => {
    const raw = buffer.toString('latin1');
    const chunks = raw.match(/[A-Za-z0-9@.,:;+/\-() \t\r\n]{4,}/g) || [];
    return chunks
        .join('\n')
        .replace(/[^\x20-\x7E\n\r\t]/g, ' ')
        .replace(/[ \t]{2,}/g, ' ')
        .replace(/\n{3,}/g, '\n\n')
        .trim();
};

const extractTextFromBuffer = async (buffer, fileName = '', mimeType = '') => {
    if (!buffer || !Buffer.isBuffer(buffer)) {
        return '';
    }

    const ext = getFileExtension(fileName);
    const mime = String(mimeType || '').toLowerCase();

    try {
        if (ext === 'pdf' || mime === 'application/pdf') {
            const parsed = await pdfParse(buffer);
            return String(parsed?.text || '').trim();
        }

        if (ext === 'docx' || mime === 'application/vnd.openxmlformats-officedocument.wordprocessingml.document') {
            const result = await mammoth.extractRawText({ buffer });
            return String(result?.value || '').trim();
        }

        if (ext === 'doc' || mime === 'application/msword') {
            try {
                const result = await mammoth.extractRawText({ buffer });
                if (result?.value && String(result.value).trim().length > 40) {
                    return String(result.value).trim();
                }
            } catch {
                // Fall back to legacy .doc string scraping
            }
            return extractLegacyDocStrings(buffer);
        }

        if (ext === 'txt' || mime === 'text/plain') {
            return buffer.toString('utf8').trim();
        }
    } catch (error) {
        console.warn(`[Recruitment] Text extraction failed for ${fileName}:`, error.message);
    }

    return '';
};

const computeContentHash = (rawText = '', fallbackBuffer = null) => {
    const normalized = String(rawText || '')
        .toLowerCase()
        .replace(/[^a-z0-9]/g, '');

    if (normalized.length >= 40) {
        return crypto.createHash('sha256').update(normalized).digest('hex');
    }

    if (fallbackBuffer && Buffer.isBuffer(fallbackBuffer)) {
        return crypto.createHash('sha256').update(fallbackBuffer).digest('hex');
    }

    return '';
};

const normalizePhoneDigits = (phone = '') => {
    const digits = String(phone || '').replace(/\D/g, '');
    if (!digits) return '';
    return digits.length > 10 ? digits.slice(-10) : digits;
};

module.exports = {
    createDocUploadMiddleware,
    extractTextFromBuffer,
    computeContentHash,
    normalizePhoneDigits,
    getFileExtension
};
