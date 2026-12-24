const { getMonthlyPT, computeStatutoryComponents } = require('./statutoryEngine');
const { roundAmount, sumNamedAmounts, clamp, getSegmentLops, getDayProrateArray, parseBoolVal } = require('./prorationUtils');
const { calculateHRAExemption, calculateTaxForRegime, calculateTaxDetails } = require('./taxCalculator');
const { getMonthlyCTCValue, resolveStrategyMonthlyCTC } = require('./compensationStrategies');

const DEFAULT_PAYROLL_CONFIG = {
  basicPercent: 0.5,
  hraPercent: 0.5,
  pfRate: 0.12,
  pfCap: 15000,
  pfEmployerRate: 0.12,
  pfCalculationType: 'percent',
  pfAmountEmployee: 1800,
  pfAmountEmployer: 1800,
  esiEmployeeRate: 0.0075,
  esiEmployerRate: 0.0325,
  esiBasicThreshold: 21000,
  lwfEmployer: 35,
  lwfEmployee: 15,
  gratuityRate: 0.0481,
  defaultWorkingDays: 30,
  defaultInsurance: 0,
  ltaMaxPercent: 0,
  standardMonthlyHours: 160,
  compensationTypeDefaults: {},
  displayPreferences: {},
};

const normalizeConfig = (config = {}) => {
  const getNum = (val, def) => {
    const n = Number(val);
    return Number.isFinite(n) ? n : def;
  };
  const cfg = config || {};
  return {
    basicPercent: getNum(cfg.basicPercent, DEFAULT_PAYROLL_CONFIG.basicPercent),
    hraPercent: getNum(cfg.hraPercent, DEFAULT_PAYROLL_CONFIG.hraPercent),
    pfRate: getNum(cfg.pfRate, DEFAULT_PAYROLL_CONFIG.pfRate),
    pfCap: getNum(cfg.pfCap, DEFAULT_PAYROLL_CONFIG.pfCap),
    pfEmployerRate: getNum(cfg.pfEmployerRate, DEFAULT_PAYROLL_CONFIG.pfEmployerRate),
    pfCalculationType: cfg.pfCalculationType || DEFAULT_PAYROLL_CONFIG.pfCalculationType,
    pfAmountEmployee: getNum(cfg.pfAmountEmployee, DEFAULT_PAYROLL_CONFIG.pfAmountEmployee),
    pfAmountEmployer: getNum(cfg.pfAmountEmployer, DEFAULT_PAYROLL_CONFIG.pfAmountEmployer),
    esiEmployeeRate: getNum(cfg.esiEmployeeRate, DEFAULT_PAYROLL_CONFIG.esiEmployeeRate),
    esiEmployerRate: getNum(cfg.esiEmployerRate, DEFAULT_PAYROLL_CONFIG.esiEmployerRate),
    esiBasicThreshold: getNum(cfg.esiBasicThreshold, DEFAULT_PAYROLL_CONFIG.esiBasicThreshold),
    lwfEmployer: getNum(cfg.lwfEmployer, DEFAULT_PAYROLL_CONFIG.lwfEmployer),
    lwfEmployee: getNum(cfg.lwfEmployee, DEFAULT_PAYROLL_CONFIG.lwfEmployee),
    gratuityRate: getNum(cfg.gratuityRate, DEFAULT_PAYROLL_CONFIG.gratuityRate),
    defaultWorkingDays: getNum(cfg.defaultWorkingDays, DEFAULT_PAYROLL_CONFIG.defaultWorkingDays),
    defaultInsurance: getNum(cfg.defaultInsurance, DEFAULT_PAYROLL_CONFIG.defaultInsurance),
    ltaMaxPercent: getNum(cfg.ltaMaxPercent, DEFAULT_PAYROLL_CONFIG.ltaMaxPercent),
    standardMonthlyHours: getNum(cfg.standardMonthlyHours, DEFAULT_PAYROLL_CONFIG.standardMonthlyHours),
    compensationTypeDefaults: cfg.compensationTypeDefaults || DEFAULT_PAYROLL_CONFIG.compensationTypeDefaults,
    displayPreferences: cfg.displayPreferences || DEFAULT_PAYROLL_CONFIG.displayPreferences || {},
    salaryComponents: cfg.salaryComponents || null,
  };
};

const buildMasterSalaryStructure = (source = {}, configInput = {}) => {
  const config = normalizeConfig(configInput);
  const { monthlyCTC: computedMonthlyCTC, compType } = resolveStrategyMonthlyCTC(source);
  let monthlyCTC = computedMonthlyCTC;

  const isIntern = source.employmentType === 'intern' || compType === 'stipend_intern';
  const isHourly = source.payType === 'hourly' || compType === 'hourly';
  const isFlat = source.payType === 'flat' || compType === 'flat_project' || compType === 'project_based';
  const isNonSalariedType = ['hourly', 'daily_wage', 'piece_rate', 'flat_project', 'project_based', 'milestone', 'milestone_based', 'commission_only', 'stipend_intern', 'retainer', 'timesheet_based'].includes(compType);

  const useComponents = source.useSalaryComponents !== false && !isIntern && !isHourly && !isFlat && !isNonSalariedType;

  const STRATEGY_DEFAULTS = {
    monthly_salary: { pfEligible: true, esiEligible: true, ptApplicable: true, gratuityEligible: true, lwfApplicable: true, ltaEligible: true },
    attendance_based: { pfEligible: true, esiEligible: true, ptApplicable: true, gratuityEligible: true, lwfApplicable: true, ltaEligible: true },
    salary_plus_commission: { pfEligible: true, esiEligible: true, ptApplicable: true, gratuityEligible: true, lwfApplicable: true, ltaEligible: true },
    weekly_salary: { pfEligible: true, esiEligible: true, ptApplicable: true, gratuityEligible: true, lwfApplicable: true, ltaEligible: true },
    weekly_wage: { pfEligible: true, esiEligible: true, ptApplicable: true, gratuityEligible: true, lwfApplicable: true, ltaEligible: true },

    hourly: { pfEligible: false, esiEligible: false, ptApplicable: false, gratuityEligible: false, lwfApplicable: false, ltaEligible: false },
    daily_wage: { pfEligible: false, esiEligible: false, ptApplicable: false, gratuityEligible: false, lwfApplicable: false, ltaEligible: false },
    piece_rate: { pfEligible: false, esiEligible: false, ptApplicable: false, gratuityEligible: false, lwfApplicable: false, ltaEligible: false },
    project_based: { pfEligible: false, esiEligible: false, ptApplicable: false, gratuityEligible: false, lwfApplicable: false, ltaEligible: false },
    flat_project: { pfEligible: false, esiEligible: false, ptApplicable: false, gratuityEligible: false, lwfApplicable: false, ltaEligible: false },
    milestone: { pfEligible: false, esiEligible: false, ptApplicable: false, gratuityEligible: false, lwfApplicable: false, ltaEligible: false },
    milestone_based: { pfEligible: false, esiEligible: false, ptApplicable: false, gratuityEligible: false, lwfApplicable: false, ltaEligible: false },
    timesheet_based: { pfEligible: false, esiEligible: false, ptApplicable: false, gratuityEligible: false, lwfApplicable: false, ltaEligible: false },
    commission_only: { pfEligible: false, esiEligible: false, ptApplicable: false, gratuityEligible: false, lwfApplicable: false, ltaEligible: false },
    retainer: { pfEligible: false, esiEligible: false, ptApplicable: false, gratuityEligible: false, lwfApplicable: false, ltaEligible: false },
    stipend_intern: { pfEligible: false, esiEligible: false, ptApplicable: false, gratuityEligible: false, lwfApplicable: false, ltaEligible: false },
  };

  const compDefaults = (config.compensationTypeDefaults && config.compensationTypeDefaults[compType]) || {};
  const isNonStructuredExplicit = source.useSalaryComponents === false;
  const baseDefaults = STRATEGY_DEFAULTS[compType] || {
    pfEligible: !isNonSalariedType && !isIntern && !isHourly && !isFlat && !isNonStructuredExplicit,
    esiEligible: !isNonSalariedType && !isIntern && !isHourly && !isFlat && !isNonStructuredExplicit,
    ptApplicable: !isNonSalariedType && !isIntern && !isHourly && !isFlat && !isNonStructuredExplicit,
    gratuityEligible: !isNonSalariedType && !isIntern && !isHourly && !isFlat && !isNonStructuredExplicit,
    lwfApplicable: !isNonSalariedType && !isIntern && !isHourly && !isFlat && !isNonStructuredExplicit,
    ltaEligible: !isNonSalariedType && !isIntern && !isHourly && !isFlat && !isNonStructuredExplicit,
  };

  const resolveStatutory = (sourceVal, overrideVal, baseVal) => {
    // 1. Force overrides strictly take precedence
    if (overrideVal === 'force_eligible' || overrideVal === true || overrideVal === 'true') {
      return true;
    }
    if (overrideVal === 'force_exempt' || overrideVal === false || overrideVal === 'false') {
      return false;
    }

    // 2. If employee/source explicitly provided a boolean setting
    if (sourceVal !== undefined && sourceVal !== null && sourceVal !== '') {
      return parseBoolVal(sourceVal);
    }

    // 3. Default overrides
    if (overrideVal === 'default_eligible' || overrideVal === 'eligible') {
      return true;
    }
    if (overrideVal === 'default_exempt' || overrideVal === 'exempt') {
      return false;
    }

    // 4. Fall back to base compensation strategy default
    return Boolean(baseVal);
  };

  const pfEnabled = resolveStatutory(
    source.pfEnabled !== undefined ? source.pfEnabled : source.pfEligible,
    compDefaults.pfEligible !== undefined ? compDefaults.pfEligible : compDefaults.pfEnabled,
    baseDefaults.pfEligible
  );
  const esiEnabled = resolveStatutory(
    source.esiEnabled !== undefined ? source.esiEnabled : source.esiEligible,
    compDefaults.esiEligible !== undefined ? compDefaults.esiEligible : compDefaults.esiEnabled,
    baseDefaults.esiEligible
  );
  const ptEnabled = resolveStatutory(
    source.ptEnabled !== undefined ? source.ptEnabled : source.ptApplicable,
    compDefaults.ptApplicable !== undefined ? compDefaults.ptApplicable : compDefaults.ptEnabled,
    baseDefaults.ptApplicable
  );
  const lwfEnabled = resolveStatutory(
    source.lwfEnabled !== undefined ? source.lwfEnabled : source.lwfApplicable,
    compDefaults.lwfApplicable !== undefined ? compDefaults.lwfApplicable : compDefaults.lwfEnabled,
    baseDefaults.lwfApplicable
  );
  const gratuityEnabled = resolveStatutory(
    source.gratuityEnabled !== undefined ? source.gratuityEnabled : source.gratuityEligible,
    compDefaults.gratuityEligible !== undefined ? compDefaults.gratuityEligible : compDefaults.gratuityEnabled,
    baseDefaults.gratuityEligible
  );
  const ltaEnabled = resolveStatutory(
    source.ltaEnabled !== undefined ? source.ltaEnabled : source.ltaEligible,
    compDefaults.ltaEligible !== undefined ? compDefaults.ltaEligible : compDefaults.ltaEnabled,
    baseDefaults.ltaEligible ?? true
  );
  const includePfInCTC = pfEnabled && source.includePfInCTC === true;
  const includeGratuityInCTC = gratuityEnabled && source.includeGratuityInCTC !== false;

  let basicPercent = !useComponents ? 1.0 : config.basicPercent;
  if (useComponents && source.basicPercent !== undefined && source.basicPercent !== null && Number(source.basicPercent) > 0) {
    basicPercent = Number(source.basicPercent) > 1 ? Number(source.basicPercent) / 100 : Number(source.basicPercent);
  }

  let hraPercent = !useComponents ? 0 : config.hraPercent;
  if (useComponents && source.hraPercent !== undefined && source.hraPercent !== null && Number(source.hraPercent) > 0) {
    hraPercent = Number(source.hraPercent) > 1 ? Number(source.hraPercent) / 100 : Number(source.hraPercent);
  }

  const hasDynamicComponents = config.salaryComponents && config.salaryComponents.length > 0;

  let basicMaster = roundAmount(monthlyCTC * basicPercent);
  const sourceBasic = source.basic !== undefined ? source.basic : source.salaryStructure?.basic;
  if (useComponents && sourceBasic !== undefined && sourceBasic !== null && Number(sourceBasic) > 0) {
    basicMaster = roundAmount(sourceBasic);
  }

  let hraMaster = roundAmount(basicMaster * hraPercent);
  const sourceHra = source.hra !== undefined ? source.hra : source.salaryStructure?.hra;
  if (useComponents && sourceHra !== undefined && sourceHra !== null && Number(sourceHra) > 0) {
    hraMaster = roundAmount(sourceHra);
  }

  if (hasDynamicComponents) {
    const basicComp = config.salaryComponents.find(c => c.id === 'basic');
    if (basicComp) {
      const sourceBasic = source.basic !== undefined ? source.basic : source.salaryStructure?.basic;
      if (!useComponents) {
        basicMaster = monthlyCTC;
      } else if (useComponents && sourceBasic !== undefined && sourceBasic !== null && Number(sourceBasic) > 0) {
        basicMaster = roundAmount(sourceBasic);
      } else {
        let bVal = basicComp.linkValue;
        if (source.basicPercent !== undefined && source.basicPercent !== null && Number(source.basicPercent) > 0) {
          bVal = Number(source.basicPercent) > 1 ? Number(source.basicPercent) / 100 : Number(source.basicPercent);
        }
        if (basicComp.linkedTo === 'ctc_percent') {
          basicMaster = roundAmount(monthlyCTC * bVal);
        } else if (basicComp.linkedTo === 'fixed') {
          const val = source['basic'] !== undefined ? source['basic'] : (source.salaryStructure?.['basic'] !== undefined ? source.salaryStructure['basic'] : 0);
          basicMaster = roundAmount(val);
        }
      }
    }
    const hraComp = config.salaryComponents.find(c => c.id === 'hra');
    if (hraComp) {
      const sourceHra = source.hra !== undefined ? source.hra : source.salaryStructure?.hra;
      if (!useComponents) {
        hraMaster = 0;
      } else if (useComponents && sourceHra !== undefined && sourceHra !== null && Number(sourceHra) > 0) {
        hraMaster = roundAmount(sourceHra);
      } else {
        let hVal = hraComp.linkValue;
        if (source.hraPercent !== undefined && source.hraPercent !== null && Number(source.hraPercent) > 0) {
          hVal = Number(source.hraPercent) > 1 ? Number(source.hraPercent) / 100 : Number(source.hraPercent);
        }
        if (hraComp.linkedTo === 'basic_percent') {
          hraMaster = roundAmount(basicMaster * hVal);
        } else if (hraComp.linkedTo === 'ctc_percent') {
          hraMaster = roundAmount(monthlyCTC * hVal);
        } else if (hraComp.linkedTo === 'fixed') {
          const val = source['hra'] !== undefined ? source['hra'] : (source.salaryStructure?.['hra'] !== undefined ? source.salaryStructure['hra'] : 0);
          hraMaster = roundAmount(val);
        }
      }
    }
  }

  const { pfEmployer, pfEmployee, pfBase, gratuity, lwfEmployer, lwfEmployee, pfEmployerInCTC, gratuityInCTC } = computeStatutoryComponents({
    pfEnabled,
    gratuityEnabled,
    ltaEnabled,
    lwfEnabled,
    monthlyCTC,
    basicMaster,
    config,
    includePfInCTC,
    includeGratuityInCTC
  });

  const insurance = monthlyCTC > 0 ? roundAmount(source.insuranceAmount ?? source.insurance ?? config.defaultInsurance) : 0;
  const employerNPS = roundAmount(source.employerNPS);

  const isInsuranceComp = (c) => c && (
    c.id === 'medical_insurance' ||
    c.id === 'insurance' ||
    (c.name && c.name.toLowerCase().includes('insurance'))
  );

  const hasFlexiInsuranceDeduction = config.salaryComponents?.some(c =>
    c.type === 'deduction' &&
    isInsuranceComp(c) &&
    (c.deductFromFlexi === true || c.includeInCTC === true)
  );
  const flexiInsuranceAmount = hasFlexiInsuranceDeduction ? 0 : insurance;

  const otherAllowances = source.salaryStructure?.otherAllowances || source.otherAllowances || (Array.isArray(source.customAllowances) ? source.customAllowances : []);
  const bonusesList = Array.isArray(source.bonuses) ? source.bonuses : (Array.isArray(source.salaryStructure?.bonuses) ? source.salaryStructure.bonuses : []);
  const customAllowanceVal = (!Array.isArray(source.customAllowances) && !isNaN(Number(source.customAllowances))) ? Number(source.customAllowances) : 0;
  const customAllowInCTC = source.customAllowancesInCTC !== false;

  const isBonusOrNonMonthly = (item) => {
    if (!item) return false;
    const name = String(item.name || '').trim().toLowerCase();
    const freq = String(item.frequency || '').toLowerCase();
    return /bonus|variable|joining/i.test(name) || ['semi_annually', 'semi-annually', 'quarterly', 'annually', 'one_time'].includes(freq);
  };

  const getAnnualItemVal = (item) => {
    return Number(item.amount) || 0;
  };

  // Monthly allowances: regular monthly additions that affect monthly gross & net take-home
  const monthlyOtherAllowances = otherAllowances.filter(item => item && !isBonusOrNonMonthly(item));
  // Annual/Bonus allowances: added into Annual CTC, NOT into monthly gross or take-home
  const annualBonusAllowances = [
    ...otherAllowances.filter(item => item && isBonusOrNonMonthly(item)),
    ...bonusesList.filter(Boolean)
  ];

  const otherAllowancesInCTC = monthlyOtherAllowances.filter(item => item && (item.addedInAnnualCTC !== false && item.inCTC !== false && item.includeInCTC !== false));
  const otherAllowancesInCTCSum = roundAmount(
    otherAllowancesInCTC.reduce((sum, item) => sum + (Number(item.amount) || 0), 0) +
    (customAllowInCTC ? customAllowanceVal : 0)
  );

  const otherAllowancesOutsideCTC = monthlyOtherAllowances.filter(item => item && (item.addedInAnnualCTC === false || item.inCTC === false || item.includeInCTC === false));
  const otherAllowancesOutsideCTCSum = roundAmount(
    otherAllowancesOutsideCTC.reduce((sum, item) => sum + (Number(item.amount) || 0), 0) +
    (!customAllowInCTC ? customAllowanceVal : 0)
  );

  const otherAllowancesSum = roundAmount(otherAllowancesInCTCSum + otherAllowancesOutsideCTCSum);

  const annualBonusInCTC = annualBonusAllowances.filter(item => item.addedInAnnualCTC !== false && item.inCTC !== false && item.includeInCTC !== false);
  const annualBonusInCTCSum = roundAmount(
    annualBonusInCTC.reduce((sum, item) => sum + getAnnualItemVal(item), 0)
  );
  const annualBonusOutsideCTC = annualBonusAllowances.filter(item => item.addedInAnnualCTC === false || item.inCTC === false || item.includeInCTC === false);
  const annualBonusOutsideCTCSum = roundAmount(
    annualBonusOutsideCTC.reduce((sum, item) => sum + getAnnualItemVal(item), 0)
  );
  const totalAnnualBonus = roundAmount(annualBonusInCTCSum + annualBonusOutsideCTCSum);

  const isComponentEnabled = (c) => {
    if (!c) return false;
    const cid = (c.id || '').toLowerCase();
    const cname = (c.name || '').toLowerCase();

    // LTA check (both earning and deduction)
    if (cid === 'lta' || cname === 'lta' || cname === 'leave travel allowance' || cname.includes('leave travel')) {
      if (!ltaEnabled) return false;
    }

    // Statutory checks
    if (cid === 'pf' || cname === 'provident fund' || cname === 'pf') {
      if (!pfEnabled) return false;
    }
    if (cid === 'esi' || cname === 'employee state insurance' || cname === 'esi') {
      if (!esiEnabled) return false;
    }
    if (cid === 'pt' || cid === 'professional_tax' || cname === 'professional tax') {
      if (!ptEnabled) return false;
    }
    if (cid === 'gratuity' || cname === 'gratuity') {
      if (!gratuityEnabled) return false;
    }
    if (cid === 'lwf' || cname === 'labour welfare fund' || cname === 'lwf') {
      if (!lwfEnabled) return false;
    }

    // Direct flag checks on source: e.g. source[c.id + 'Enabled'], source[c.id + 'Eligible']
    if (source[c.id + 'Enabled'] !== undefined && !parseBoolVal(source[c.id + 'Enabled'], true)) return false;
    if (source[c.id + 'Eligible'] !== undefined && !parseBoolVal(source[c.id + 'Eligible'], true)) return false;
    if (source[c.id] === false) return false;

    // Direct flag checks inside salaryStructure / deductions
    if (source.salaryStructure && source.salaryStructure[c.id + 'Enabled'] !== undefined && !parseBoolVal(source.salaryStructure[c.id + 'Enabled'], true)) return false;
    if (source.salaryStructure && source.salaryStructure[c.id + 'Eligible'] !== undefined && !parseBoolVal(source.salaryStructure[c.id + 'Eligible'], true)) return false;
    if (source.deductions && source.deductions[c.id + 'Enabled'] !== undefined && !parseBoolVal(source.deductions[c.id + 'Enabled'], true)) return false;
    if (source.deductions && source.deductions[c.id + 'Eligible'] !== undefined && !parseBoolVal(source.deductions[c.id + 'Eligible'], true)) return false;

    // Disabled / exempt list checks
    if (Array.isArray(source.disabledComponents) && (source.disabledComponents.includes(c.id) || source.disabledComponents.includes(c.name))) return false;
    if (Array.isArray(source.exemptComponents) && (source.exemptComponents.includes(c.id) || source.exemptComponents.includes(c.name))) return false;

    return true;
  };

  let flexi = 0, broadband = 0, petrol = 0, lta = 0, ltaCap = 0, conveyance = 0, medicalAllowance = 0, specialAllowance = 0;

  const computeEarnings = (esiEmployerPlaceholder) => {
    const em = {};
    if (hasDynamicComponents) {
      ltaCap = roundAmount(basicMaster * config.ltaMaxPercent);
      let sumOfAllNonRemainder = 0;
      let flexiDeductionsSum = 0;
      config.salaryComponents.forEach(c => {
        if (c.type === 'earning' && c.linkedTo !== 'remainder') {
          if (!isComponentEnabled(c)) {
            em[c.id] = 0;
            return;
          }
          let amount = 0;
          if (c.id === 'basic') {
            amount = basicMaster;
          } else if (c.id === 'hra') {
            amount = hraMaster;
          } else if (c.linkedTo === 'ctc_percent') {
            let pct = c.linkValue;
            const overrideVal = source[c.id + 'Percent'];
            if (overrideVal !== undefined && overrideVal !== null && Number(overrideVal) > 0) {
              pct = Number(overrideVal) > 1 ? Number(overrideVal) / 100 : Number(overrideVal);
            }
            amount = roundAmount(monthlyCTC * pct);
          } else if (c.linkedTo === 'basic_percent') {
            let pct = c.linkValue;
            const overrideVal = source[c.id + 'Percent'];
            if (overrideVal !== undefined && overrideVal !== null && Number(overrideVal) > 0) {
              pct = Number(overrideVal) > 1 ? Number(overrideVal) / 100 : Number(overrideVal);
            }
            amount = roundAmount(basicMaster * pct);
          } else if (c.linkedTo === 'fixed') {
            let val = source[c.id] !== undefined ? source[c.id] : (source.salaryStructure?.[c.id] !== undefined ? source.salaryStructure[c.id] : 0);
            if (c.id === 'medical' && val === 0) {
              val = source.medicalAllowance !== undefined ? source.medicalAllowance : (source.salaryStructure?.medicalAllowance !== undefined ? source.salaryStructure.medicalAllowance : 0);
            }
            if (c.id === 'meal' && val === 0) {
              val = source.mealAllowance !== undefined ? source.mealAllowance : (source.salaryStructure?.mealAllowance !== undefined ? source.salaryStructure.mealAllowance : 0);
            }
            if (c.id === 'flexi' && val === 0) {
              val = source.flexiAmount !== undefined ? source.flexiAmount : (source.salaryStructure?.flexiAmount !== undefined ? source.salaryStructure.flexiAmount : 0);
            }
            amount = roundAmount(val);
          }
          const isLta = c.id === 'lta' || (c.name && c.name.toLowerCase() === 'lta') || (c.name && c.name.toLowerCase().includes('leave travel'));
          if (isLta) {
            if (!ltaEnabled) {
              amount = 0;
            } else {
              if (c.linkedTo === 'fixed' && source.lta !== undefined && source.lta !== null && source.lta !== '') {
                amount = roundAmount(source.lta);
              }
              amount = roundAmount(Math.min(amount, ltaCap || amount));
            }
          }
          em[c.id] = amount;
          if (c.includeInCTC !== false) {
            sumOfAllNonRemainder += amount;
          }
        }
      });
      config.salaryComponents.forEach(c => {
        if (c.type === 'deduction' && (c.deductFromFlexi === true || c.includeInCTC === true)) {
          if (!isComponentEnabled(c)) {
            return;
          }
          let amount = 0;
          if (c.linkedTo === 'ctc_percent') {
            let pct = c.linkValue;
            const overrideVal = source[c.id + 'Percent'];
            if (overrideVal !== undefined && overrideVal !== null && Number(overrideVal) > 0) {
              pct = Number(overrideVal) > 1 ? Number(overrideVal) / 100 : Number(overrideVal);
            }
            amount = roundAmount(monthlyCTC * pct);
          } else if (c.linkedTo === 'basic_percent') {
            let pct = c.linkValue;
            const overrideVal = source[c.id + 'Percent'];
            if (overrideVal !== undefined && overrideVal !== null && Number(overrideVal) > 0) {
              pct = Number(overrideVal) > 1 ? Number(overrideVal) / 100 : Number(overrideVal);
            }
            amount = roundAmount(basicMaster * pct);
          } else if (c.linkedTo === 'fixed') {
            let val = source[c.id] !== undefined ? source[c.id] : (source.deductions?.[c.id] !== undefined ? source.deductions[c.id] : (source.salaryStructure?.[c.id] !== undefined ? source.salaryStructure[c.id] : (c.linkValue || 0)));
            if (isInsuranceComp(c)) {
              const insOverride = source.insuranceAmount !== undefined ? source.insuranceAmount
                : (source.insurance !== undefined ? source.insurance
                : (source.medical_insurance !== undefined ? source.medical_insurance : undefined));
              if (insOverride !== undefined && insOverride !== null && insOverride !== '') {
                val = insOverride;
              } else if (insOverride === 0 || insOverride === '0' || insOverride === '') {
                val = 0;
              }
            }
            const isLta = c.id === 'lta' || (c.name && c.name.toLowerCase() === 'lta') || (c.name && c.name.toLowerCase().includes('leave travel'));
            if (isLta && (source.lta !== undefined && source.lta !== null && source.lta !== '')) {
              val = source.lta;
            }
            amount = roundAmount(val);
          }
          const isLta = c.id === 'lta' || (c.name && c.name.toLowerCase() === 'lta') || (c.name && c.name.toLowerCase().includes('leave travel'));
          if (isLta) {
            if (!ltaEnabled) {
              amount = 0;
            } else if (ltaCap > 0) {
              amount = roundAmount(Math.min(amount, ltaCap));
            }
          }
          flexiDeductionsSum += amount;
        }
      });

      config.salaryComponents.forEach(c => {
        if (c.type === 'earning' && c.linkedTo === 'remainder') {
          if (!isComponentEnabled(c)) {
            em[c.id] = 0;
            return;
          }
          em[c.id] = roundAmount(Math.max(
            monthlyCTC - sumOfAllNonRemainder - flexiDeductionsSum - pfEmployerInCTC - gratuityInCTC - lwfEmployer - flexiInsuranceAmount - esiEmployerPlaceholder - employerNPS - otherAllowancesInCTCSum,
            0
          ));
        }
      });
    }
    return em;
  };

  let earningsMap = computeEarnings(0);

  const ltaComp = config.salaryComponents?.find(c => c.id === 'lta' || (c.name && c.name.toLowerCase() === 'lta') || (c.name && c.name.toLowerCase().includes('leave travel')));

  if (hasDynamicComponents) {
    flexi = earningsMap['flexi'] || 0;
    broadband = earningsMap['broadband'] || 0;
    petrol = earningsMap['petrol'] || 0;
    lta = ltaEnabled ? (earningsMap[ltaComp?.id || 'lta'] || 0) : 0;
    conveyance = earningsMap['conveyance'] || 0;
    medicalAllowance = earningsMap['medical'] || 0;
    specialAllowance = earningsMap['special'] || 0;
  } else {
    flexi = roundAmount(source.flexiAmount);
    broadband = roundAmount(source.broadband);
    petrol = roundAmount(source.petrol);
    const ltaRequested = ltaEnabled ? roundAmount(source.lta) : 0;
    ltaCap = roundAmount(basicMaster * config.ltaMaxPercent);
    lta = ltaEnabled ? roundAmount(Math.min(ltaRequested, ltaCap || ltaRequested)) : 0;
    conveyance = roundAmount(source.salaryStructure?.conveyance);
    medicalAllowance = roundAmount(source.salaryStructure?.medicalAllowance);
    specialAllowance = roundAmount(Math.max(
      monthlyCTC - basicMaster - hraMaster - flexi - broadband - petrol - lta - pfEmployerInCTC - gratuityInCTC - lwfEmployer - insurance - employerNPS - conveyance - medicalAllowance - otherAllowancesInCTCSum,
      0
    ));
  }

  if (!useComponents) {
    basicMaster = monthlyCTC;
    hraMaster = 0;
    flexi = 0; broadband = 0; petrol = 0; lta = 0; conveyance = 0; medicalAllowance = 0; specialAllowance = 0;
    if (hasDynamicComponents) {
      Object.keys(earningsMap).forEach(k => { earningsMap[k] = k === 'basic' ? monthlyCTC : 0; });
    }
  }

  const pass1TotalEarnings = hasDynamicComponents
    ? roundAmount(Object.values(earningsMap).reduce((sum, v) => sum + v, 0) + otherAllowancesSum)
    : roundAmount(basicMaster + hraMaster + flexi + broadband + petrol + lta + specialAllowance + conveyance + medicalAllowance + otherAllowancesSum);

  const esiApplicable = esiEnabled && (pass1TotalEarnings <= config.esiBasicThreshold);
  const esiEmployer = roundAmount(esiApplicable ? pass1TotalEarnings * config.esiEmployerRate : 0);
  const esiEmployee = roundAmount(esiApplicable ? pass1TotalEarnings * config.esiEmployeeRate : 0);

  if (esiApplicable) {
    if (hasDynamicComponents) {
      earningsMap = computeEarnings(esiEmployer);
      flexi = earningsMap['flexi'] || 0;
      broadband = earningsMap['broadband'] || 0;
      petrol = earningsMap['petrol'] || 0;
      lta = ltaEnabled ? (earningsMap[ltaComp?.id || 'lta'] || 0) : 0;
      conveyance = earningsMap['conveyance'] || 0;
      medicalAllowance = earningsMap['medical'] || 0;
      specialAllowance = earningsMap['special'] || 0;
      if (!useComponents) {
        basicMaster = monthlyCTC;
        hraMaster = 0;
        Object.keys(earningsMap).forEach(k => { earningsMap[k] = k === 'basic' ? monthlyCTC : 0; });
      }
    } else {
      specialAllowance = roundAmount(Math.max(
        monthlyCTC - basicMaster - hraMaster - flexi - broadband - petrol - lta - pfEmployerInCTC - gratuityInCTC - lwfEmployer - insurance - esiEmployer - employerNPS - conveyance - medicalAllowance - otherAllowancesInCTCSum,
        0
      ));
    }
  }

  const totalEarnings = hasDynamicComponents
    ? roundAmount(Object.values(earningsMap).reduce((sum, v) => sum + v, 0) + otherAllowancesSum)
    : roundAmount(basicMaster + hraMaster + flexi + broadband + petrol + lta + specialAllowance + conveyance + medicalAllowance + otherAllowancesSum);

  const grossSalary = totalEarnings;
  const totalEmployerContributions = roundAmount(
    pfEmployer + esiEmployer + gratuity + lwfEmployer + insurance + employerNPS
  );

  const taxRegime = source.taxRegime || 'new';
  const declarations = source.declarations || {};

  const taxDetails = calculateTaxDetails({
    ...source,
    ptEnabled,
    taxRegime,
    declarations
  }, monthlyCTC, config, basicMaster, hraMaster, totalEarnings);

  const tdsEnabled = parseBoolVal(source.tdsEnabled, true);
  const calculatedTdsMonthly = taxDetails[taxRegime === 'old' ? 'oldRegime' : 'newRegime'].monthlyTax;
  const tds = tdsEnabled ? (Number(source.deductions?.tds) > 0 ? Number(source.deductions?.tds) : roundAmount(calculatedTdsMonthly)) : 0;

  const manualPT = Number(source.deductions?.professionalTax) || 0;
  const computedPT = (ptEnabled && source.ptState)
    ? getMonthlyPT(source.ptState, totalEarnings, source._month)
    : 0;
  const professionalTax = ptEnabled
    ? (manualPT > 0 ? manualPT : computedPT)
    : 0;
  const otherDeductions = source.deductions?.otherDeductions || source.otherDeductions || source.customDeductions || [];
  const otherDeductionsSum = roundAmount(otherDeductions.reduce((sum, item) => sum + (Number(item.amount) || 0), 0));

  const deductionsMap = {};
  let dynamicGrossDeductionsSum = 0;
  let dynamicFlexiDeductionsSum = 0;
  if (hasDynamicComponents) {
    config.salaryComponents.forEach(c => {
      if (c.type === 'deduction') {
        if (!isComponentEnabled(c)) {
          deductionsMap[c.id] = 0;
          return;
        }
        let amount = 0;
        if (c.linkedTo === 'ctc_percent') {
          let pct = c.linkValue;
          const overrideVal = source[c.id + 'Percent'];
          if (overrideVal !== undefined && overrideVal !== null && Number(overrideVal) > 0) {
            pct = Number(overrideVal) > 1 ? Number(overrideVal) / 100 : Number(overrideVal);
          }
          amount = roundAmount(monthlyCTC * pct);
        } else if (c.linkedTo === 'basic_percent') {
          let pct = c.linkValue;
          const overrideVal = source[c.id + 'Percent'];
          if (overrideVal !== undefined && overrideVal !== null && Number(overrideVal) > 0) {
            pct = Number(overrideVal) > 1 ? Number(overrideVal) / 100 : Number(overrideVal);
          }
          amount = roundAmount(basicMaster * pct);
        } else if (c.linkedTo === 'fixed') {
          let val = source[c.id] !== undefined ? source[c.id] : (source.deductions?.[c.id] !== undefined ? source.deductions[c.id] : (source.salaryStructure?.[c.id] !== undefined ? source.salaryStructure[c.id] : (c.linkValue || 0)));
          if (isInsuranceComp(c)) {
            const insOverride = source.insuranceAmount !== undefined ? source.insuranceAmount
              : (source.insurance !== undefined ? source.insurance
              : (source.medical_insurance !== undefined ? source.medical_insurance : undefined));
            if (insOverride !== undefined && insOverride !== null && insOverride !== '') {
              val = insOverride;
            } else if (insOverride === 0 || insOverride === '0' || insOverride === '') {
              val = 0;
            }
          }
          const isLta = c.id === 'lta' || (c.name && c.name.toLowerCase() === 'lta') || (c.name && c.name.toLowerCase().includes('leave travel'));
          if (isLta && (source.lta !== undefined && source.lta !== null && source.lta !== '')) {
            val = source.lta;
          }
          amount = roundAmount(val);
        }
        const isLta = c.id === 'lta' || (c.name && c.name.toLowerCase() === 'lta') || (c.name && c.name.toLowerCase().includes('leave travel'));
        if (isLta) {
          if (!ltaEnabled) {
            amount = 0;
          } else if (ltaCap > 0) {
            amount = roundAmount(Math.min(amount, ltaCap));
          }
        }
        deductionsMap[c.id] = amount;
        if (c.deductFromFlexi === true || c.includeInCTC === true) {
          dynamicFlexiDeductionsSum += amount;
        } else {
          dynamicGrossDeductionsSum += amount;
        }
      }
    });
  }
  if (hasDynamicComponents && ltaComp && ltaComp.type === 'deduction') {
    lta = ltaEnabled ? (deductionsMap[ltaComp.id] || 0) : 0;
  }
  if (!ltaEnabled) {
    lta = 0;
    if (ltaComp) {
      if (earningsMap[ltaComp.id] !== undefined) earningsMap[ltaComp.id] = 0;
      if (deductionsMap[ltaComp.id] !== undefined) deductionsMap[ltaComp.id] = 0;
    }
    if (earningsMap['lta'] !== undefined) earningsMap['lta'] = 0;
    if (deductionsMap['lta'] !== undefined) deductionsMap['lta'] = 0;
  }
  const dynamicDeductionsSum = roundAmount(Object.values(deductionsMap).reduce((sum, v) => sum + v, 0));

  const totalDeductions = roundAmount(
    pfEmployee +
    esiEmployee +
    professionalTax +
    tds +
    lwfEmployee +
    otherDeductionsSum +
    dynamicGrossDeductionsSum
  );

  return {
    config,
    monthlyCTC,
    annualCTC: roundAmount(monthlyCTC * 12),
    basicMaster,
    hraMaster,
    pfBase,
    pfEmployer,
    pfEmployee,
    gratuity,
    lwfEmployer,
    lwfEmployee,
    insurance,
    flexi,
    broadband,
    petrol,
    lta,
    ltaCap,
    employerNPS,
    conveyance,
    medicalAllowance,
    specialAllowance,
    esiApplicable,
    esiEmployer,
    esiEmployee,
    grossSalary,
    monthlyGross: grossSalary,
    totalEarnings,
    totalEmployerContributions: roundAmount(pfEmployer + esiEmployer + gratuity + lwfEmployer + flexiInsuranceAmount + employerNPS + dynamicFlexiDeductionsSum),
    grossTotalSalary: roundAmount(totalEarnings + totalEmployerContributions + dynamicFlexiDeductionsSum),
    totalDeductions,
    dynamicGrossDeductionsSum,
    dynamicFlexiDeductionsSum,
    netTakeHome: roundAmount(Math.max(0, totalEarnings - totalDeductions)),
    diff: roundAmount(monthlyCTC - (
      (hasDynamicComponents
        ? Object.entries(earningsMap).reduce((sum, [id, val]) => {
            const comp = config.salaryComponents?.find(c => c.id === id);
            if (comp && comp.includeInCTC === false) return sum;
            return sum + val;
          }, 0)
        : (basicMaster + hraMaster + flexi + broadband + petrol + lta + conveyance + medicalAllowance + specialAllowance)
      ) +
      pfEmployerInCTC +
      gratuityInCTC +
      lwfEmployer +
      flexiInsuranceAmount +
      esiEmployer +
      employerNPS +
      dynamicFlexiDeductionsSum +
      otherAllowancesSum
    )),
    taxRegime,
    declarations,
    taxDetails,
    tds,
    professionalTax,
    pfEnabled,
    esiEnabled,
    ptEnabled,
    lwfEnabled,
    gratuityEnabled,
    tdsEnabled,
    ltaEnabled,
    includePfInCTC,
    includeGratuityInCTC,
    useSalaryComponents: source.useSalaryComponents !== false,
    earningsMap,
    deductionsMap,
    annualBonus: totalAnnualBonus,
    annualBonusInCTC: annualBonusInCTCSum,
    totalAnnualCTC: roundAmount(monthlyCTC * 12 + annualBonusInCTCSum),
    potentialPackage: roundAmount(monthlyCTC * 12 + totalAnnualBonus),
  };
};

const buildPayrollSnapshot = (employeeInput, configInput, attendance, adjustments = {}, monthNum, yearNum) => {
  const employee = (employeeInput && typeof employeeInput.toObject === 'function')
    ? employeeInput.toObject()
    : employeeInput;
  const config = normalizeConfig(configInput);
  
  const year = Number(yearNum) || Number(attendance?.year) || Number(adjustments?.year) || new Date().getFullYear();
  const month = Number(monthNum) || Number(attendance?.month) || Number(adjustments?.month) || (new Date().getMonth() + 1);

  const master = buildMasterSalaryStructure({ ...employee, _month: month }, config);
  const totalDays = new Date(year, month, 0).getDate();
  const workingDays = Number(attendance?.workingDays) || config.defaultWorkingDays || totalDays;
  const paidDaysRaw = Number(attendance?.paidDays);
  const paidDays = Number.isFinite(paidDaysRaw) ? Math.min(paidDaysRaw, workingDays) : workingDays;
  const lopDays = Math.max(0, workingDays - paidDays);

  const prorationRatio = workingDays > 0 ? Math.min(paidDays / workingDays, 1) : 1;

  const proratedBasic = roundAmount(master.basicMaster * prorationRatio);
  const proratedHra = roundAmount(master.hraMaster * prorationRatio);
  const proratedSpecial = roundAmount(master.specialAllowance * prorationRatio);
  const proratedFlexi = roundAmount(master.flexi * prorationRatio);
  const proratedBroadband = roundAmount(master.broadband * prorationRatio);
  const proratedPetrol = roundAmount(master.petrol * prorationRatio);
  const proratedLta = roundAmount(master.lta * prorationRatio);
  const proratedConveyance = roundAmount(master.conveyance * prorationRatio);
  const proratedMedical = roundAmount(master.medicalAllowance * prorationRatio);

  const shouldIncludeCustomAllowanceInMonth = (item, monthNum) => {
    if (!item) return false;
    const freq = String(item.frequency || 'monthly').toLowerCase();
    if (!freq || freq === 'monthly') return true;
    const payoutMonths = Array.isArray(item.payoutMonths)
      ? item.payoutMonths.map(Number).filter(m => m >= 1 && m <= 12)
      : (item.payoutMonth ? [Number(item.payoutMonth)] : []);
    if (payoutMonths.length === 0) return false;
    return payoutMonths.includes(Number(monthNum));
  };

  const customAllowancesRaw = employee.salaryStructure?.customAllowances || employee.customAllowances || employee.salaryStructure?.otherAllowances || employee.otherAllowances || [];
  const bonusesRaw = employee.salaryStructure?.bonuses || employee.bonuses || [];
  const customAllowances = [...customAllowancesRaw, ...bonusesRaw].filter(a => shouldIncludeCustomAllowanceInMonth(a, month));
  const proratedCustomAllowances = customAllowances.map(a => ({
    name: a.name,
    amount: roundAmount((Number(a.amount) || 0) * prorationRatio)
  }));
  const masterCustomAllowances = customAllowances.map(a => ({
    name: a.name,
    amount: roundAmount(Number(a.amount) || 0)
  }));
  const customAllowancesSum = roundAmount(proratedCustomAllowances.reduce((sum, a) => sum + a.amount, 0));

  const ltaComp = config.salaryComponents?.find(
    c => c.id === 'lta' || (c.name && c.name.toLowerCase() === 'lta') || (c.name && c.name.toLowerCase().includes('leave travel'))
  );
  const isLtaDeduction = Boolean(master.useSalaryComponents && config.salaryComponents?.length && ltaComp && ltaComp.type === 'deduction');

  const proratedEarningsMap = {};
  if (master.earningsMap) {
    Object.entries(master.earningsMap).forEach(([k, v]) => {
      proratedEarningsMap[k] = roundAmount((Number(v) || 0) * prorationRatio);
    });
  }

  const proratedDeductionsMap = {};
  if (master.deductionsMap) {
    Object.entries(master.deductionsMap).forEach(([k, v]) => {
      proratedDeductionsMap[k] = roundAmount((Number(v) || 0) * prorationRatio);
    });
  }
  const dynamicGrossDeductionsSum = roundAmount((master.dynamicGrossDeductionsSum || 0) * prorationRatio);
  const dynamicFlexiDeductionsSum = roundAmount((master.dynamicFlexiDeductionsSum || 0) * prorationRatio);

  const hasDynamicEarningsMap = master.useSalaryComponents && config.salaryComponents?.length && Object.keys(proratedEarningsMap).length > 0;
  const totalProratedEarnings = hasDynamicEarningsMap
    ? roundAmount(Object.values(proratedEarningsMap).reduce((sum, v) => sum + v, 0) + customAllowancesSum)
    : roundAmount(
        proratedBasic + proratedHra + proratedSpecial + proratedFlexi +
        proratedBroadband + proratedPetrol + (isLtaDeduction ? 0 : proratedLta) + proratedConveyance +
        proratedMedical + customAllowancesSum
      );

  let pfEmployee = 0, pfEmployer = 0;
  if (master.pfEnabled && master.basicMaster > 0 && master.monthlyCTC > 0) {
    if (config.pfCalculationType === 'fixed') {
      pfEmployer = roundAmount(config.pfAmountEmployer);
      pfEmployee = roundAmount(config.pfAmountEmployee);
    } else {
      const proratedPfBase = Math.min(proratedBasic, config.pfCap);
      pfEmployee = roundAmount(proratedPfBase * config.pfRate);
      pfEmployer = roundAmount(proratedPfBase * config.pfEmployerRate);
    }
    const vpfPct = Number(employee.vpfPercent ?? master.vpfPercent ?? 0);
    if (vpfPct > 0 && proratedBasic > 0) {
      pfEmployee = roundAmount(pfEmployee + proratedBasic * (vpfPct / 100));
    }
  }

  const periodRatio = workingDays > 0 ? Math.min(paidDays / workingDays, 1) : 1;
  const projectedMonthlyGross = periodRatio > 0 ? (totalProratedEarnings / periodRatio) : totalProratedEarnings;
  const esiApplicable = master.esiEnabled && (projectedMonthlyGross <= config.esiBasicThreshold) && totalProratedEarnings > 0;
  const esiEmployee = roundAmount(esiApplicable ? totalProratedEarnings * config.esiEmployeeRate : 0);
  const esiEmployer = roundAmount(esiApplicable ? totalProratedEarnings * config.esiEmployerRate : 0);

  const ptEnabled = master.ptEnabled;
  const manualPT = Number(employee.deductions?.professionalTax) || 0;
  const computedPT = (ptEnabled && employee.ptState && totalProratedEarnings > 0) ? getMonthlyPT(employee.ptState, totalProratedEarnings, month) : 0;
  const professionalTax = (ptEnabled && totalProratedEarnings > 0) ? (manualPT > 0 ? manualPT : computedPT) : 0;

  const lwfEmployer = (master.lwfEnabled && master.monthlyCTC > 0 && totalProratedEarnings > 0) ? roundAmount(config.lwfEmployer) : 0;
  const lwfEmployee = (master.lwfEnabled && master.monthlyCTC > 0 && totalProratedEarnings > 0) ? roundAmount(config.lwfEmployee) : 0;
  const gratuity = (master.gratuityEnabled && master.monthlyCTC > 0 && proratedBasic > 0) ? roundAmount(proratedBasic * config.gratuityRate) : 0;

  const hasManualTds = adjustments.tds !== undefined && adjustments.tds !== '' && Number.isFinite(Number(adjustments.tds));
  const tds = master.tdsEnabled === false
    ? 0
    : (hasManualTds ? roundAmount(Math.max(0, Number(adjustments.tds))) : ((master.tds && master.monthlyCTC > 0) ? master.tds : 0));

  const customDeductions = employee.deductions?.customDeductions || employee.customDeductions || [];
  const customDeductionsSum = roundAmount(customDeductions.reduce((sum, d) => sum + (Number(d.amount) || 0), 0));

  const adjOtherEarnings = Array.isArray(adjustments.otherEarnings)
    ? adjustments.otherEarnings
        .filter(e => e && e.enabled !== false && String(e.name || '').trim() !== '' && (Number(e.amount) || 0) > 0)
        .map(e => ({ name: String(e.name).trim(), amount: roundAmount(Number(e.amount) || 0) }))
    : [];
  const otherEarningsSum = roundAmount(adjOtherEarnings.reduce((sum, e) => sum + e.amount, 0));

  const adjOtherDeductions = Array.isArray(adjustments.otherDeductions)
    ? adjustments.otherDeductions
        .filter(d => d && String(d.name || '').trim() !== '' && (Number(d.amount) || 0) > 0)
        .map(d => ({ name: String(d.name).trim(), amount: roundAmount(Number(d.amount) || 0) }))
    : [];
  const otherDeductionsSum = roundAmount(adjOtherDeductions.reduce((sum, d) => sum + d.amount, 0));

  const totalDeductions = roundAmount(
    pfEmployee + esiEmployee + professionalTax + tds + lwfEmployee + customDeductionsSum + otherDeductionsSum + dynamicGrossDeductionsSum
  );

  const finalTotalEarnings = roundAmount(totalProratedEarnings + otherEarningsSum);
  const netSalary = roundAmount(Math.max(0, finalTotalEarnings - totalDeductions));

  return {
    employeeId: employee._id,
    month,
    year,
    workingDays,
    paidDays,
    lopDays,
    prorationRatio,
    basic: proratedBasic,
    hra: proratedHra,
    specialAllowance: proratedSpecial,
    flexi: proratedFlexi,
    broadband: proratedBroadband,
    petrol: proratedPetrol,
    lta: proratedLta,
    conveyance: proratedConveyance,
    medicalAllowance: proratedMedical,
    customAllowances: proratedCustomAllowances,
    customAllowancesSum,
    otherEarnings: adjOtherEarnings,
    otherEarningsSum,
    totalEarnings: finalTotalEarnings,
    grossSalary: finalTotalEarnings,
    earningsMap: proratedEarningsMap,
    masterEarnings: master.earningsMap || {},
    masterCustomAllowances,
    earnings: {
      ...proratedEarningsMap,
      basic: proratedBasic,
      hra: proratedHra,
      specialAllowance: proratedSpecial,
      flexiAmount: proratedFlexi,
      broadband: proratedBroadband,
      petrol: proratedPetrol,
      lta: isLtaDeduction ? 0 : proratedLta,
      conveyance: proratedConveyance,
      medicalAllowance: proratedMedical,
      customAllowances: proratedCustomAllowances,
      otherEarnings: adjOtherEarnings,
      totalEarnings: finalTotalEarnings
    },
    pfEmployee,
    pfEmployer,
    esiEmployee,
    esiEmployer,
    professionalTax,
    tds,
    lwfEmployee,
    lwfEmployer,
    gratuity,
    insurance: master.insurance || 0,
    employerNPS: master.employerNPS || 0,
    customDeductions,
    customDeductionsSum,
    otherDeductions: adjOtherDeductions,
    otherDeductionsSum,
    deductionsMap: proratedDeductionsMap,
    masterDeductions: master.deductionsMap || {},
    dynamicGrossDeductionsSum,
    dynamicFlexiDeductionsSum,
    deductions: {
      ...proratedDeductionsMap,
      pfEmployee,
      esiEmployee,
      professionalTax,
      tds,
      lwfEmployee,
      customDeductions,
      otherDeductions: adjOtherDeductions,
      totalDeductions
    },
    employerContributions: {
      pfEmployer,
      esiEmployer,
      gratuity,
      lwfEmployer,
      grossTotalSalary: roundAmount(finalTotalEarnings + pfEmployer + gratuity + lwfEmployer + esiEmployer)
    },
    totalDeductions,
    netSalary,
    master: master,
    masterStructure: master,
  };
};

const processCalculatedSalary = (calculatedSalary = {}, config = {}, annualCTC, monthlyCTC) => {
  const source = {
    ...calculatedSalary,
    annualCTC: annualCTC ? String(annualCTC) : calculatedSalary.annualCTC,
    monthlyCTC: monthlyCTC ? String(monthlyCTC) : calculatedSalary.monthlyCTC,
    compensationType: calculatedSalary.compensationType || calculatedSalary.payType || 'monthly_salary',
    attendanceMode: calculatedSalary.attendanceMode || 'attendance',
    basicPercent: calculatedSalary.basicPercent !== undefined && calculatedSalary.basicPercent !== null ? Number(calculatedSalary.basicPercent) : 50,
    hraPercent: calculatedSalary.hraPercent !== undefined && calculatedSalary.hraPercent !== null ? Number(calculatedSalary.hraPercent) : 50,
    vpfPercent: calculatedSalary.vpfPercent !== undefined && calculatedSalary.vpfPercent !== null ? Number(calculatedSalary.vpfPercent) : 0,
    componentFrequencies: calculatedSalary.componentFrequencies || {},
    pfEnabled: parseBoolVal(calculatedSalary.pfEnabled, true),
    esiEnabled: parseBoolVal(calculatedSalary.esiEnabled, true),
    ptEnabled: parseBoolVal(calculatedSalary.ptEnabled, true),
    lwfEnabled: parseBoolVal(calculatedSalary.lwfEnabled, true),
    gratuityEnabled: parseBoolVal(calculatedSalary.gratuityEnabled, true),
    tdsEnabled: parseBoolVal(calculatedSalary.tdsEnabled, true),
    ltaEnabled: parseBoolVal(calculatedSalary.ltaEnabled, true),
    includePfInCTC: parseBoolVal(calculatedSalary.includePfInCTC, false),
    includeGratuityInCTC: parseBoolVal(calculatedSalary.includeGratuityInCTC, true),
    useSalaryComponents: parseBoolVal(calculatedSalary.useSalaryComponents, true),
    ptState: calculatedSalary.ptState || 'MH',
    insuranceAmount: parseFloat(calculatedSalary.insuranceAmount !== undefined ? calculatedSalary.insuranceAmount : calculatedSalary.insurance) || 0,
    employerNPS: parseFloat(calculatedSalary.employerNPS) || 0,
    hourlyRate: parseFloat(calculatedSalary.hourlyRate) || 0,
    hoursWorked: parseFloat(calculatedSalary.hoursWorked) || 160,
    dailyRate: parseFloat(calculatedSalary.dailyRate) || 0,
    weeklyRate: parseFloat(calculatedSalary.weeklyRate) || 0,
    projectFee: parseFloat(calculatedSalary.projectFee) || 0,
    milestoneAmount: parseFloat(calculatedSalary.milestoneAmount) || 0,
    commissionNotes: calculatedSalary.commissionNotes || '',
    joiningBonus: parseFloat(calculatedSalary.joiningBonus) || 0,
    rateCard: Array.isArray(calculatedSalary.rateCard) ? calculatedSalary.rateCard : [],
    otherAllowances: Array.isArray(calculatedSalary.customAllowances) ? calculatedSalary.customAllowances : (Array.isArray(calculatedSalary.otherAllowances) ? calculatedSalary.otherAllowances : []),
    bonuses: Array.isArray(calculatedSalary.bonuses) ? calculatedSalary.bonuses : [],
    otherDeductions: Array.isArray(calculatedSalary.customDeductions) ? calculatedSalary.customDeductions : (Array.isArray(calculatedSalary.otherDeductions) ? calculatedSalary.otherDeductions : []),
    deductions: {
      professionalTax: calculatedSalary.ptState === 'custom' ? (parseFloat(calculatedSalary.professionalTax) || 0) : 0,
    }
  };

  // Write native booleans back onto calculatedSalary so they are stored
  // as native booleans in the Map — never as strings.
  calculatedSalary.pfEnabled = source.pfEnabled;
  calculatedSalary.esiEnabled = source.esiEnabled;
  calculatedSalary.ptEnabled = source.ptEnabled;
  calculatedSalary.lwfEnabled = source.lwfEnabled;
  calculatedSalary.gratuityEnabled = source.gratuityEnabled;
  calculatedSalary.tdsEnabled = source.tdsEnabled;
  calculatedSalary.ltaEnabled = source.ltaEnabled;
  calculatedSalary.includePfInCTC = source.includePfInCTC;
  calculatedSalary.includeGratuityInCTC = source.includeGratuityInCTC;
  calculatedSalary.useSalaryComponents = source.useSalaryComponents;
  calculatedSalary.componentFrequencies = source.componentFrequencies;
  calculatedSalary.customAllowances = source.otherAllowances;
  calculatedSalary.bonuses = source.bonuses;
  calculatedSalary.customDeductions = source.otherDeductions;

  if (config.salaryComponents) {
    config.salaryComponents.forEach(c => {
      if (c.linkedTo === 'fixed') {
        let customVal = calculatedSalary[c.id];
        if (customVal === undefined && c.id === 'flexi') {
          customVal = calculatedSalary['flexiAmount'];
        }
        if (customVal === undefined && c.id === 'medical') {
          customVal = calculatedSalary['medicalAllowance'];
        }
        const isIns = c.id === 'medical_insurance' || c.id === 'insurance' || c.id === 'insuranceAmount' || (c.name && c.name.toLowerCase().includes('insurance'));
        if (isIns) {
          const insVal = calculatedSalary.insuranceAmount !== undefined ? calculatedSalary.insuranceAmount
            : (calculatedSalary.insurance !== undefined ? calculatedSalary.insurance
            : (calculatedSalary.medical_insurance !== undefined ? calculatedSalary.medical_insurance : undefined));
          if (insVal !== undefined && insVal !== null && insVal !== '') {
            customVal = insVal;
          } else if (insVal === 0 || insVal === '0' || insVal === '') {
            customVal = 0;
          }
          const finalInsStr = String(parseFloat(customVal) || 0);
          calculatedSalary.insuranceAmount = finalInsStr;
          calculatedSalary.insurance = finalInsStr;
          calculatedSalary.medical_insurance = finalInsStr;
          calculatedSalary[c.id] = finalInsStr;
        }
        source[c.id] = customVal !== undefined ? parseFloat(customVal) || 0 : (c.linkValue || 0);
      }
    });
  }

  const master = buildMasterSalaryStructure(source, config);
  if (master) {
    calculatedSalary.annualCTC = String(annualCTC || master.annualCTC || 0);
    calculatedSalary.monthlyCTC = String(Math.round(monthlyCTC || master.monthlyCTC || 0));
    calculatedSalary.basic = String(master.basicMaster);
    calculatedSalary.hra = String(master.hraMaster);
    calculatedSalary.specialAllowance = String(master.specialAllowance);
    calculatedSalary.monthlyGross = String(master.totalEarnings);

    calculatedSalary.pfEmployer = String(master.pfEmployer || 0);
    calculatedSalary.pfEmployee = String(master.pfEmployee || 0);
    calculatedSalary.gratuity = String(master.gratuity || 0);
    calculatedSalary.lwfEmployer = String(master.lwfEmployer || 0);
    calculatedSalary.lwfEmployee = String(master.lwfEmployee || 0);
    calculatedSalary.esiEmployer = String(master.esiEmployer || 0);
    calculatedSalary.esiEmployee = String(master.esiEmployee || 0);
    calculatedSalary.professionalTax = String(master.professionalTax || 0);
    calculatedSalary.tds = String(master.tds || 0);
    calculatedSalary.netTakeHome = String(master.netTakeHome || 0);

    if (master.earningsMap) {
      Object.entries(master.earningsMap).forEach(([id, val]) => {
        calculatedSalary[id] = String(val);
      });
    }
    if (master.deductionsMap) {
      Object.entries(master.deductionsMap).forEach(([id, val]) => {
        calculatedSalary[id] = String(val);
      });
    }
  }

  return { source, master, calculatedSalary };
};

module.exports = {
  DEFAULT_PAYROLL_CONFIG,
  normalizeConfig,
  getMonthlyCTCValue,
  calculateHRAExemption,
  calculateTaxForRegime,
  calculateTaxDetails,
  buildMasterSalaryStructure,
  buildPayrollSnapshot,
  roundAmount,
  sumNamedAmounts,
  clamp,
  getSegmentLops,
  getDayProrateArray,
  resolveStrategyMonthlyCTC,
  computeStatutoryComponents,
  processCalculatedSalary,
};
