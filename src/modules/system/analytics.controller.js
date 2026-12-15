const Company = require('../company/company.model');
const User = require('../user/user.model');
const { HiringRequest } = require('../talent-acquisition/model/hiringRequest.model');
const HelpdeskQuery = require('../helpdesk/helpdeskQuery.model');

// GET /api/superadmin/analytics
const getGlobalAnalytics = async (req, res) => {
    try {
        const now = new Date();
        const growthStart = new Date(now.getFullYear(), now.getMonth() - 11, 1);

        const [
            totalCompanies,
            activeCompanies,
            totalEmployees,
            activeUsers,
            totalHiring,
            totalTickets,
            growthBuckets,
            companiesList,
            allCompanies
        ] = await Promise.all([
            Company.countDocuments(),
            Company.countDocuments({ status: 'Active' }),
            User.countDocuments(),
            User.countDocuments({ isActive: true }),
            HiringRequest.countDocuments(),
            HelpdeskQuery.countDocuments(),
            Company.aggregate([
                { $match: { createdAt: { $gte: growthStart } } },
                {
                    $group: {
                        _id: { year: { $year: '$createdAt' }, month: { $month: '$createdAt' } },
                        count: { $sum: 1 }
                    }
                }
            ]),
            Company.find().select('name').limit(10).lean(),
            Company.find().select('enabledModules').lean()
        ]);

        const growthCountMap = new Map(
            growthBuckets.map((b) => [`${b._id.year}-${b._id.month}`, b.count])
        );
        const companyGrowth = [];
        for (let i = 11; i >= 0; i--) {
            const d = new Date(now.getFullYear(), now.getMonth() - i, 1);
            const label = d.toLocaleString('default', { month: 'short', year: '2-digit' });
            const key = `${d.getFullYear()}-${d.getMonth() + 1}`;
            companyGrowth.push({ month: label, companies: growthCountMap.get(key) || 0 });
        }

        const companyIds = companiesList.map((c) => c._id);
        const userCountsAgg = companyIds.length > 0
            ? await User.aggregate([
                { $match: { companyId: { $in: companyIds } } },
                { $group: { _id: '$companyId', employees: { $sum: 1 } } }
            ])
            : [];
        const userCountMap = new Map(userCountsAgg.map((u) => [String(u._id), u.employees]));
        const employeesByCompany = companiesList.map((c) => ({
            company: c.name,
            employees: userCountMap.get(String(c._id)) || 0
        }));

        // Module usage
        const moduleUsage = {};
        allCompanies.forEach(c => {
            (c.enabledModules || []).forEach(m => {
                moduleUsage[m] = (moduleUsage[m] || 0) + 1;
            });
        });
        const moduleUsageData = Object.entries(moduleUsage).map(([module, count]) => ({ module, count }));

        res.json({
            cards: { totalCompanies, activeCompanies, totalEmployees, activeUsers, totalHiring, totalTickets },
            companyGrowth,
            employeesByCompany,
            moduleUsageData,
        });
    } catch (err) {
        console.error('getGlobalAnalytics error:', err);
        res.status(500).json({ message: err.message });
    }
};

module.exports = { getGlobalAnalytics };
