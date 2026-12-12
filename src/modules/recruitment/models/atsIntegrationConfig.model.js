const mongoose = require('mongoose');

const atsIntegrationConfigSchema = new mongoose.Schema({
    companyId: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'Company',
        required: true,
        unique: true
    },
    linkedin: {
        connected: { type: Boolean, default: false },
        organizationUrn: { type: String, default: '', trim: true },
        organizationName: { type: String, default: '', trim: true },
        clientId: { type: String, default: '', trim: true },
        clientSecretEncrypted: { type: String, default: '' },
        accessTokenEncrypted: { type: String, default: '' },
        refreshTokenEncrypted: { type: String, default: '' },
        tokenExpiresAt: { type: Date, default: null },
        connectedAt: { type: Date, default: null },
        connectedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null }
    },
    aiSettings: {
        enabled: { type: Boolean, default: true },
        provider: {
            type: String,
            enum: ['auto', 'openai', 'gemini', 'nvidia', 'heuristic'],
            default: 'auto'
        },
        model: { type: String, default: '', trim: true },
        apiKeyEncrypted: { type: String, default: '' }
    },
    clientSubmissionTemplates: [{
        key: { type: String, required: true, trim: true },
        name: { type: String, required: true, trim: true },
        clientName: { type: String, default: '', trim: true },
        subjectTemplate: { type: String, default: '' },
        introText: { type: String, default: '' },
        defaultColumns: {
            type: [String],
            default: ['candidateName', 'totalExperience', 'availability', 'currentLocation', 'preferredLocation']
        },
        includeRateCard: { type: Boolean, default: true }
    }]
}, {
    timestamps: true,
    collection: 'ats_integration_configs'
});

module.exports = mongoose.model('AtsIntegrationConfig', atsIntegrationConfigSchema);
