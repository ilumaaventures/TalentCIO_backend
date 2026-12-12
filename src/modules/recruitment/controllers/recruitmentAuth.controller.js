const bcrypt = require('bcrypt');
const jwt = require('jsonwebtoken');
const AtsVendorAccess = require('../models/atsVendorAccess.model');
const { recordAtsActivity } = require('../utils/atsAudit');

const signVendorJwt = (vendor) => jwt.sign(
    {
        id: vendor._id,
        companyId: vendor.companyId,
        type: 'ats_vendor',
        roleType: vendor.roleType,
        accessCode: vendor.accessCode,
        tokenVersion: vendor.tokenVersion || 0
    },
    process.env.JWT_SECRET,
    { expiresIn: '7d' }
);

const vendorLogin = async (req, res) => {
    try {
        const { email, accessCode, password } = req.body || {};
        if ((!email && !accessCode) || !password) {
            return res.status(400).json({ message: 'Email (or Access ID) and password are required' });
        }

        const query = {};
        if (req.companyId) {
            query.companyId = req.companyId;
        }
        if (accessCode) {
            query.accessCode = String(accessCode).trim().toUpperCase();
        } else {
            query.email = String(email).trim().toLowerCase();
        }

        const vendor = await AtsVendorAccess.findOne(query).select('+passwordHash');
        if (!vendor) {
            return res.status(401).json({ message: 'Invalid credentials' });
        }

        if (vendor.status === 'deactivated') {
            return res.status(403).json({ message: 'Your recruitment access has been deactivated. Contact the administrator.' });
        }

        if (
            vendor.status === 'expired' ||
            (vendor.accessType === 'temporary' && vendor.expiresAt && new Date(vendor.expiresAt).getTime() <= Date.now())
        ) {
            if (vendor.status !== 'expired') {
                vendor.status = 'expired';
                await vendor.save();
            }
            return res.status(403).json({ message: 'Your temporary recruitment access has expired. Contact the position owner.' });
        }

        const isValid = await vendor.comparePassword(password);
        if (!isValid) {
            return res.status(401).json({ message: 'Invalid credentials' });
        }

        vendor.lastLoginAt = new Date();
        await vendor.save();

        const token = signVendorJwt(vendor);

        await recordAtsActivity({
            companyId: vendor.companyId,
            action: 'VENDOR_LOGIN',
            description: `${vendor.name} (${vendor.accessCode}) signed into the Recruitment Portal`,
            actor: {
                actorType: 'vendor',
                isVendor: true,
                vendorAccessId: vendor._id,
                name: vendor.name
            }
        });

        return res.json({
            token,
            actor: {
                id: vendor._id,
                accessCode: vendor.accessCode,
                roleType: vendor.roleType,
                atsRole: vendor.roleType === 'internal_recruiter' ? 'internal_recruiter' : 'external_vendor',
                name: vendor.name,
                organizationName: vendor.organizationName,
                email: vendor.email,
                accessType: vendor.accessType,
                expiresAt: vendor.expiresAt,
                mustResetPassword: vendor.mustResetPassword,
                permissions: vendor.permissions,
                companyId: vendor.companyId
            }
        });
    } catch (error) {
        return res.status(500).json({ message: error.message || 'Login failed' });
    }
};

const getRecruitmentMe = async (req, res) => {
    return res.json({
        actor: req.atsActor,
        company: req.company ? { _id: req.company._id, name: req.company.name, subdomain: req.company.subdomain } : null
    });
};

const changeVendorPassword = async (req, res) => {
    try {
        if (!req.atsActor?.isVendor || !req.atsActor.vendorAccessId) {
            return res.status(400).json({ message: 'Password change via this endpoint applies to external vendor / temporary access accounts.' });
        }

        const { currentPassword, newPassword } = req.body || {};
        if (!newPassword || String(newPassword).length < 6) {
            return res.status(400).json({ message: 'New password must be at least 6 characters long' });
        }

        const vendor = await AtsVendorAccess.findById(req.atsActor.vendorAccessId).select('+passwordHash');
        if (!vendor) {
            return res.status(404).json({ message: 'Vendor access account not found' });
        }

        if (!vendor.mustResetPassword) {
            const ok = await vendor.comparePassword(currentPassword);
            if (!ok) {
                return res.status(400).json({ message: 'Current password is incorrect' });
            }
        }

        vendor.passwordHash = await bcrypt.hash(String(newPassword), 10);
        vendor.mustResetPassword = false;
        vendor.tokenVersion = (vendor.tokenVersion || 0) + 1;
        await vendor.save();

        const token = signVendorJwt(vendor);
        return res.json({ message: 'Password updated successfully', token });
    } catch (error) {
        return res.status(500).json({ message: error.message || 'Failed to update password' });
    }
};

module.exports = {
    vendorLogin,
    getRecruitmentMe,
    changeVendorPassword
};
