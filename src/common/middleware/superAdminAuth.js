const jwt = require('jsonwebtoken');
const SuperAdminUser = require('../../modules/auth/superAdminUser.model');
const { getTokenFromRequest } = require('../../common/utils/sessionCookies');

const SUPER_ADMIN_SESSION_COOKIE_NAME = 'talentcio_superadmin_session';
const SUPER_ADMIN_CACHE_TTL_MS = 30_000;
const superAdminCache = new Map();

const protectSuperAdmin = async (req, res, next) => {
    const token = getTokenFromRequest(req, SUPER_ADMIN_SESSION_COOKIE_NAME);
    if (!token) return res.status(401).json({ message: 'Not authorized, no token' });

    try {
        const decoded = jwt.verify(token, process.env.JWT_SECRET);
        if (decoded.type !== 'superadmin') {
            return res.status(403).json({ message: 'Access denied. Super admin token required.' });
        }
        const cacheKey = `${decoded.id}:${decoded.tokenVersion || 0}`;
        const cached = superAdminCache.get(cacheKey);
        let admin;
        if (cached && (Date.now() - cached.cachedAt) < SUPER_ADMIN_CACHE_TTL_MS) {
            admin = cached.admin;
        } else {
            admin = await SuperAdminUser.findById(decoded.id).select('-password').lean();
            if (admin && admin.isActive && (decoded.tokenVersion || 0) === (admin.tokenVersion || 0)) {
                superAdminCache.set(cacheKey, { admin, cachedAt: Date.now() });
            }
        }
        if (!admin || !admin.isActive) {
            superAdminCache.delete(cacheKey);
            return res.status(401).json({ message: 'Account not found or inactive.' });
        }
        if ((decoded.tokenVersion || 0) !== (admin.tokenVersion || 0)) {
            superAdminCache.delete(cacheKey);
            return res.status(401).json({ message: 'Token invalid or expired' });
        }
        req.superAdmin = admin;
        next();
    } catch (err) {
        return res.status(401).json({ message: 'Token invalid or expired' });
    }
};

const requirePermission = (permission) => (req, res, next) => {
    if (!req.superAdmin) return res.status(401).json({ message: 'Not authorized' });
    if (!req.superAdmin.permissions[permission]) {
        return res.status(403).json({ message: `Permission denied: ${permission}` });
    }
    next();
};

module.exports = { protectSuperAdmin, requirePermission };
