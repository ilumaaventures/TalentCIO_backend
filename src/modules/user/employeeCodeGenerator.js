const mongoose = require('mongoose');

/**
 * Generates the next tenant-scoped employee code (EMP-YYYY-XXXX) by continuing
 * from the highest existing code in either User or OnboardingEmployee for the company.
 * Existing user records are never modified; only newly generated codes advance the counter.
 */
const generateNextEmployeeCode = async (companyId) => {
    if (!companyId) {
        throw new Error('companyId is required to generate an employee code.');
    }

    const User = mongoose.models.User || require('./user.model');
    const OnboardingEmployee = mongoose.models.OnboardingEmployee || require('../onboarding/model/onboardingEmployee.model');
    const SequenceCounter = mongoose.models.SequenceCounter || require('../workflow/sequenceCounter.model');

    const year = parseInt(
        new Date().toLocaleString('en-US', { year: 'numeric', timeZone: 'Asia/Kolkata' }),
        10
    );
    const prefix = `EMP-${year}-`;
    const codeRegex = new RegExp(`^${prefix}(\\d+)$`);

    const [usersWithCode, onboardingWithCode] = await Promise.all([
        User.find(
            { companyId, employeeCode: { $regex: `^${prefix}\\d+$` } },
            null,
            { includeDeleted: true }
        )
            .select('employeeCode')
            .lean(),
        OnboardingEmployee.find(
            { companyId, tempEmployeeId: { $regex: `^${prefix}\\d+$` } }
        )
            .select('tempEmployeeId')
            .lean()
    ]);

    let maxExistingSeq = 0;
    for (const u of usersWithCode) {
        const match = codeRegex.exec(u.employeeCode || '');
        if (match) {
            const num = parseInt(match[1], 10);
            if (Number.isFinite(num) && num > maxExistingSeq) {
                maxExistingSeq = num;
            }
        }
    }
    for (const emp of onboardingWithCode) {
        const match = codeRegex.exec(emp.tempEmployeeId || '');
        if (match) {
            const num = parseInt(match[1], 10);
            if (Number.isFinite(num) && num > maxExistingSeq) {
                maxExistingSeq = num;
            }
        }
    }

    const counterQuery = { companyId, key: 'onboarding_emp', year };
    try {
        await SequenceCounter.findOneAndUpdate(
            counterQuery,
            { $max: { seq: maxExistingSeq } },
            { upsert: true, new: true, setDefaultsOnInsert: true }
        );
    } catch (error) {
        if (error?.code !== 11000) {
            throw error;
        }
        await SequenceCounter.findOneAndUpdate(
            counterQuery,
            { $max: { seq: maxExistingSeq } },
            { new: true }
        );
    }

    const maxAttempts = 100;
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
        const counter = await SequenceCounter.findOneAndUpdate(
            counterQuery,
            { $inc: { seq: 1 } },
            { new: true }
        );

        const candidateCode = `${prefix}${String(counter.seq).padStart(4, '0')}`;
        const [existingUser, existingOnboarding] = await Promise.all([
            User.findOne({ companyId, employeeCode: candidateCode }, null, { includeDeleted: true })
                .select('_id')
                .lean(),
            OnboardingEmployee.findOne({ companyId, tempEmployeeId: candidateCode })
                .select('_id')
                .lean()
        ]);

        if (!existingUser && !existingOnboarding) {
            return candidateCode;
        }
    }

    throw new Error('Failed to generate a unique Employee Code after maximum attempts.');
};

module.exports = {
    generateNextEmployeeCode
};
