const jwt = require('jsonwebtoken');
const Applicant = require('../../modules/auth/applicant.model');

const APPLICANT_AUTH_CACHE_TTL_MS = 15 * 1000;
const applicantAuthCache = new Map();

const invalidateApplicantAuthCache = (applicantId = null) => {
    if (!applicantId) {
        applicantAuthCache.clear();
        return;
    }
    const prefix = `${String(applicantId)}:`;
    for (const key of applicantAuthCache.keys()) {
        if (key.startsWith(prefix)) {
            applicantAuthCache.delete(key);
        }
    }
};

exports.invalidateApplicantAuthCache = invalidateApplicantAuthCache;

exports.protectApplicant = async (req, res, next) => {
    if (!req.headers.authorization?.startsWith('Bearer ')) {
        return res.status(401).json({ message: 'Not authorized, no token' });
    }

    try {
        const token = req.headers.authorization.split(' ')[1];
        const decoded = jwt.verify(token, process.env.JWT_SECRET);

        if (decoded.type !== 'applicant') {
            return res.status(401).json({ message: 'Invalid token type' });
        }

        const tokenVersion = decoded.tokenVersion || 0;
        const cacheKey = `${String(decoded.id)}:${tokenVersion}`;
        const cached = applicantAuthCache.get(cacheKey);
        if (cached && (Date.now() - cached.cachedAt) < APPLICANT_AUTH_CACHE_TTL_MS) {
            req.applicant = { ...cached.applicant };
            return next();
        }

        const applicant = await Applicant.findById(decoded.id)
            .select('firstName lastName email mobile isEmailVerified tokenVersion resumeUrl resumePublicId currentCTC expectedCTC noticePeriod')
            .lean();

        if (!applicant) {
            return res.status(401).json({ message: 'Applicant not found' });
        }

        if (tokenVersion !== (applicant.tokenVersion || 0)) {
            invalidateApplicantAuthCache(decoded.id);
            return res.status(401).json({ message: 'Session expired' });
        }

        applicantAuthCache.set(cacheKey, { applicant, cachedAt: Date.now() });
        req.applicant = { ...applicant };

        return next();
    } catch (error) {
        return res.status(401).json({ message: 'Not authorized' });
    }
};
