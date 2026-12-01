/*
 * 准入王朝 · 医疗福利版 — 第二轮引擎 (MAD2)
 * Pure logic, no DOM. Works as a classic <script> (global MADEngine) and in Node (require / default import).
 * 所有商业数字均为“游戏化估算”。所有厂商、药品品牌、payer、GPO、MSO 均为虚构；竞品只用分子/类别名。仅作游戏与研究用途。
 * Evidence tags used: Observed (directly verifiable public fact) / Derived (follows from an Observed rule) /
 * Simulated (game mechanic) / Assumption (stated hypothesis) / Unknown.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.MADEngine = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const VERSION = 'MAD2-engine-2.0';
  const QUARTERS = 12;
  const START_YEAR = 2027; // 虚构日历：game Q1 = 2027 Q1 (Assumption)

  // ------------------------------------------------------------------ RNG (seeded, stored in save state)
  function hashSeed(seed) {
    const s = String(seed);
    let h = 2166136261 >>> 0;
    for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619) >>> 0; }
    return h >>> 0;
  }
  function rand(state) { // mulberry32; mutates state.rng
    let t = (state.rng = (state.rng + 0x6D2B79F5) >>> 0);
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  }
  function randInt(state, lo, hi) { return lo + Math.floor(rand(state) * (hi - lo + 1)); }
  const clamp = (x, lo, hi) => Math.max(lo, Math.min(hi, x));
  const r2 = (x) => Math.round(x * 100) / 100;
  const clone = (o) => JSON.parse(JSON.stringify(o));
  const sum = (arr) => arr.reduce((a, b) => a + b, 0);

  // ------------------------------------------------------------------ constants
  const LOB = { COM: 'Commercial', MA: 'Medicare Advantage', MCD: 'Managed Medicaid', FFS: 'Traditional Medicare FFS' };
  // Observed: SSA §1847A(b)(1) ASP+6%; 2% sequestration reduces the Medicare program payment (80%), not beneficiary coinsurance.
  const MEDICARE_ADDON = 0.06;
  const SEQ_FACTOR = 0.2 + 0.8 * (1 - 0.02); // 0.984 of allowed collected by provider (Derived; assumes coinsurance fully collected)
  const NEWDRUG_WAC_ADDON = 0.03;            // Observed: §1847A(c)(4)(A)(ii) ≤103% WAC during initial period
  const BIOSIM_ADDON_STD = 0.06;             // Observed: §1847A(b)(8)(A)(ii) 6% of reference product ASP
  const BIOSIM_ADDON_IRA = 0.08;             // Observed: §1847A(b)(8)(B) (IRA §11403) 8% of reference ASP, qualifying biosimilars
  const BIOSIM_FIRST_ASP_DEADLINE_Q = 4;     // statute: first paid on ASP between 2022-10-01 and 2027-12-31 → game Q4 = 2027 Q4 (Derived mapping)
  const BIOSIM_WINDOW_Q = 20;                // 5-year period = 20 quarters from first ASP-paid quarter (Observed rule)
  const ASP_LAG = 2;                         // Observed (MedPAC): two-quarter lag between sales data and payment rates
  const LAG_WINDOW_Q = 4;                    // Observed: 42 CFR 414.804(a)(3) lagged concessions estimated with most recent 12-month ratio
  const PROMPT_PAY = 0.02;                   // prompt-pay discount to distributor; price concession in ASP (type Observed; rate Assumption)
  const DIST_FEE = 0.02;                     // distributor fee treated as bona fide service fee, excluded from ASP (Assumption: FMV test not verifiable)
  const GPO_ADMIN_FEE = 0.03;                // GPO admin fee treated as BFSF, excluded (Assumption)
  const CPI_Q = 0.007;                       // Assumption
  const INFL_BENCH_Q = 4, INFL_FIRST_Q = 7;  // simplified Part B inflation rebate timing (Assumption mapping)
  const MA_LOOKBACK_DAYS = 365;              // Observed floor: 42 CFR 422.136 "at least 365 days"; game uses exactly 365 (Assumption)
  const COINS = { 'Commercial': 0.15, 'Medicare Advantage': 0.2, 'Managed Medicaid': 0, 'Traditional Medicare FFS': 0.06 }; // Assumption
  const BETA_OOP = 0.35, CHURN = 0.2, BETA_MARGIN = 0.42; // Simulated
  const DME_PER_1000 = { [LOB.COM]: 2.0, [LOB.MA]: 7.0, [LOB.MCD]: 3.0, [LOB.FFS]: 7.0 }; // treated DME patients per 1000 lives (Assumption)
  const BCVA_WAIVER_SHARE = 0.35;            // share of treated DME patients with BCVA ≤20/50 (Assumption)
  const ANNUAL_BUDGET = 45e6;                // discretionary medical/commercial budget per calendar year (Simulated)
  const STUDY_CAPACITY = 2;                  // medical-affairs team can run at most 2 studies at once (Simulated)

  // ------------------------------------------------------------------ status vocabulary (external = internal)
  const STATUSES = ['preferred_no_st', 'pa_only', 'step_bev', 'step_aflibercept_any', 'step_aflibercept_all', 'launch_review',
    'exception_only', 'coding_review_only', 'not_dme_indicated', 'Unknown'];
  const STATUS_ZH = {
    preferred_no_st: '优选·无需 ST', pa_only: '仅需 PA', step_bev: '须先用分装贝伐', step_aflibercept_any: '须先用任一优选 aflibercept',
    step_aflibercept_all: '须先用全部优选 aflibercept', launch_review: '上市审查期', exception_only: '仅限例外',
    coding_review_only: '无 PA/ST·仅编码理赔审核', not_dme_indicated: '无 DME 适应症', Unknown: 'Unknown',
  };
  // round-1 internal names → round-2 vocabulary (README mapping)
  const R1_STATUS_MAP = { PREFERRED_NO_ST: 'preferred_no_st', PA_ONLY: 'pa_only', STEP_BEV: 'step_bev', STEP_AFLI_ANY: 'step_aflibercept_any',
    STEP_AFLI_ALL: 'step_aflibercept_all', LAUNCH_REVIEW: 'launch_review', EXCEPTION_ONLY: 'exception_only', FFS_CLAIM_EDIT_ONLY: 'coding_review_only',
    OFFLABEL_STEP_AGENT: 'not_dme_indicated', NOT_DME_ELIGIBLE: 'not_dme_indicated', UNKNOWN: 'Unknown' };
  const NO_ST = new Set(['preferred_no_st', 'pa_only', 'coding_review_only']);
  const STEP = new Set(['step_bev', 'step_aflibercept_any', 'step_aflibercept_all']);

  // ------------------------------------------------------------------ drug catalog (game's own; passed into decide)
  const CATEGORIES = ['novel_long_acting', 'compounded_bevacizumab', 'aflibercept_2mg', 'aflibercept_high_dose', 'dual_target_antibody',
    'aflibercept_biosimilar_a', 'aflibercept_biosimilar_b', 'aflibercept_biosimilar_c', 'ranibizumab', 'ranibizumab_biosimilar'];
  const AFLI_CATS = new Set(['aflibercept_2mg', 'aflibercept_high_dose', 'aflibercept_biosimilar_a', 'aflibercept_biosimilar_b', 'aflibercept_biosimilar_c']);
  const CATALOG = {
    PLAYER: { cat: 'novel_long_acting', name: 'ORV-7（玩家药，虚构新分子，Q12W–Q16W）', has_dme_indication: true, offlabel_prereq: false, clin: 1.9, injQ: 1.1, launchQ: 1 },
    BEV: { cat: 'compounded_bevacizumab', name: '分装贝伐珠单抗（标签外）', has_dme_indication: false, offlabel_prereq: true, clin: 0.25, injQ: 2.2, launchQ: -40, wac: 80, asp0: 70, acq: 0.8 },
    AFL2: { cat: 'aflibercept_2mg', name: 'aflibercept 2 mg 参照药', has_dme_indication: true, offlabel_prereq: false, clin: 1.0, injQ: 1.9, launchQ: -40, wac: 1850, asp0: 1560, acq: 0.965 },
    AFLHD: { cat: 'aflibercept_high_dose', name: 'aflibercept 高剂量', has_dme_indication: true, offlabel_prereq: false, clin: 1.45, injQ: 1.25, launchQ: -8, wac: 2650, asp0: 2400, acq: 0.97 },
    BISP: { cat: 'dual_target_antibody', name: '双靶点抗体（VEGF/Ang-2 类）', has_dme_indication: true, offlabel_prereq: false, clin: 1.45, injQ: 1.35, launchQ: -12, wac: 2250, asp0: 2050, acq: 0.97 },
    BSA: { cat: 'aflibercept_biosimilar_a', name: 'aflibercept 生物类似药 A', has_dme_indication: true, offlabel_prereq: false, clin: 0.92, injQ: 1.9, launchQ: 2, acq: 0.90, ref: 'AFL2' },
    BSB: { cat: 'aflibercept_biosimilar_b', name: 'aflibercept 生物类似药 B', has_dme_indication: true, offlabel_prereq: false, clin: 0.92, injQ: 1.9, launchQ: 4, acq: 0.89, ref: 'AFL2' },
    BSC: { cat: 'aflibercept_biosimilar_c', name: 'aflibercept 生物类似药 C', has_dme_indication: true, offlabel_prereq: false, clin: 0.92, injQ: 1.9, launchQ: 7, acq: 0.88, ref: 'AFL2' },
    RANI: { cat: 'ranibizumab', name: 'ranibizumab 参照药', has_dme_indication: true, offlabel_prereq: false, clin: 0.6, injQ: 2.4, launchQ: -60, wac: 1250, asp0: 1100, acq: 0.97 },
    RBS1: { cat: 'ranibizumab_biosimilar', name: 'ranibizumab 生物类似药 R1（标签无 DME）', has_dme_indication: false, offlabel_prereq: false, clin: 0.5, injQ: 2.4, launchQ: -12, wac: 1000, asp0: 820, acq: 0.92, ref: 'RANI' },
    RBS2: { cat: 'ranibizumab_biosimilar', name: 'ranibizumab 生物类似药 R2（标签含 DME）', has_dme_indication: true, offlabel_prereq: false, clin: 0.5, injQ: 2.4, launchQ: -8, wac: 1000, asp0: 800, acq: 0.92, ref: 'RANI' },
  };
  const PRODUCTS = CATALOG; // alias kept for round-1 callers
  const PRODUCT_IDS = Object.keys(CATALOG);
  const BIOSIMS = PRODUCT_IDS.filter((id) => CATALOG[id].ref);

  // ------------------------------------------------------------------ payers (fictional). archetype = PERSP-xx (hypotheses from Personas.json)
  // prefThreshold: minimum medical-benefit rebate (fraction of WAC) the payer requires before it will consider preferred placement (Simulated).
  // null = archetype does not trade placement for rebates.
  const PAYERS = [
    { id: 'P1', name: '蓝岭健康·商业', archetype: 'PERSP-01', lob: LOB.COM, lives: 9.0e6, markup: 0.10, prefThreshold: 0.20 },
    { id: 'P2', name: '枫叶长者优选（MA）', archetype: 'PERSP-01', lob: LOB.MA, lives: 1.8e6, markup: 0, prefThreshold: 0.18 },
    { id: 'P3', name: '合众健康·商业', archetype: 'PERSP-02', lob: LOB.COM, lives: 7.5e6, markup: 0.12, prefThreshold: 0.12 },
    { id: 'P4', name: '合众社区计划（Managed Medicaid）', archetype: 'PERSP-02', lob: LOB.MCD, lives: 4.0e6, markup: 0, prefThreshold: 0.10 },
    { id: 'P5', name: '远景健康·商业', archetype: 'PERSP-03', lob: LOB.COM, lives: 12.0e6, markup: 0.14, prefThreshold: 0.15 },
    { id: 'P6', name: '晨星健康·商业', archetype: 'PERSP-04', lob: LOB.COM, lives: 5.0e6, markup: 0.12, prefThreshold: null },
    { id: 'P7', name: '银松优享（MA）', archetype: 'PERSP-05', lob: LOB.MA, lives: 2.6e6, markup: 0, prefThreshold: 0.10 },
    { id: 'P8', name: '传统 Medicare FFS（虚构 MAC 辖区合并）', archetype: 'PERSP-06', lob: LOB.FFS, lives: 20.0e6, markup: 0, prefThreshold: null },
  ];
  const ARCH_LOBS = {
    'PERSP-01': [LOB.COM, LOB.MA], 'PERSP-02': [LOB.MA, LOB.MCD, LOB.COM], 'PERSP-03': [LOB.COM],
    'PERSP-04': [LOB.COM, LOB.MA], 'PERSP-05': [LOB.MA], 'PERSP-06': [LOB.FFS],
  };
  const ARCH_NAMES = {
    'PERSP-01': '分装贝伐优先·成本最小化', 'PERSP-02': '参照药+选定生物类似药·签约驱动', 'PERSP-03': '广覆盖+剂量上限+上市闸门',
    'PERSP-04': '临床耐久性·视网膜专科导向', 'PERSP-05': 'MA 合规护栏', 'PERSP-06': '传统 Medicare 编码精确',
  };
  // per-archetype patient-level exemptions (Assumption, derived from Personas.json decision criteria)
  const ARCH_EXEMPT = {
    'PERSP-01': { bcva: true, continuation: true, shortage: true },
    'PERSP-02': { bcva: false, continuation: true, shortage: true },
    'PERSP-03': { bcva: false, continuation: false, shortage: true }, // persona: mandatory switch for existing utilizers of non-preferred
    'PERSP-04': { bcva: true, continuation: true, shortage: true },
    'PERSP-05': { bcva: true, continuation: true, shortage: true },
    'PERSP-06': { bcva: false, continuation: false, shortage: false },
  };
  const COMP_CONTRACTED = { BSA: ['P3', 'P4', 'P5', 'P7', 'P1', 'P2'], AFL2: ['P3', 'P4', 'P7'], AFLHD: ['P3', 'P4'] };

  const GPOS = {
    G1: { name: '清源专科采购联盟（GPO-α，按量阶梯）', basis: 'volume', unit: '本季经该 GPO 采购的本品针数',
      ladders: { medium: [[0, 0.04], [12000, 0.06], [24000, 0.08]], deep: [[0, 0.08], [12000, 0.12], [24000, 0.16]] } },
    G2: { name: '联合眼科采购网（GPO-β，按份额阶梯）', basis: 'share', unit: '本季该 GPO 诊所内本品患者份额',
      ladders: { medium: [[0, 0.03], [0.065, 0.06], [0.10, 0.09]], deep: [[0, 0.07], [0.065, 0.11], [0.10, 0.15]] } },
  };
  const MSOS = {
    M1: { name: '澄视眼科伙伴（私募背景，扩张型）', pe: true, gpo: 'G1', shareTarget: 0.15 },
    M2: { name: '北岸视网膜联盟（医生所有）', pe: false, gpo: 'G2', shareTarget: 0.15 },
    M3: { name: '太平洋视网膜管理集团（私募背景）', pe: true, gpo: 'G1', shareTarget: 0.15 },
  };
  const SEGMENTS0 = { M1: 0.14, M2: 0.10, M3: 0.09, I1: 0.35, I2: 0.32 };
  const SEG_GPO = { M1: 'G1', M2: 'G2', M3: 'G1', I1: 'G1', I2: 'G2' };
  const SEG_NAME = { M1: MSOS.M1.name, M2: MSOS.M2.name, M3: MSOS.M3.name, I1: '独立诊所（经 GPO-α 采购）', I2: '独立诊所（经 GPO-β 采购）' };

  const REP_LEVELS = [{ reps: 30, cost: 3e6, u: 0.0 }, { reps: 60, cost: 6e6, u: 0.25 }, { reps: 100, cost: 10e6, u: 0.45 }, { reps: 150, cost: 15e6, u: 0.58 }];
  const HUB_COST = 3.5e6;
  const EVIDENCE = {
    interval: { name: '给药间隔（Q16W 维持）数据', cost: 18e6, dur: 3, clin: 0.12 },
    bcva: { name: 'BCVA ≤20/50 亚组分析', cost: 8e6, dur: 2, clin: 0.05 },
    h2h: { name: '与参照药头对头研究', cost: 40e6, dur: 5, clin: 0.15 },
    rwd: { name: '真实世界数据（RWD）', cost: 10e6, dur: 3, clin: 0.08 },
  };

  function yearQ(q) { return { year: START_YEAR + Math.floor((q - 1) / 4), qn: ((q - 1) % 4) + 1 }; }
  function qLabel(q) { const y = yearQ(q); return `${y.year} Q${y.qn}（第${q}季）`; }

  // ------------------------------------------------------------------ input normalisation
  function normLob(x) {
    const s = String(x || '').toLowerCase().replace(/[^a-z]/g, '');
    if (['commercial', 'com', 'comm'].includes(s)) return LOB.COM;
    if (['medicareadvantage', 'ma'].includes(s)) return LOB.MA;
    if (['managedmedicaid', 'medicaid', 'mcd', 'medicaidcommunityplan'].includes(s)) return LOB.MCD;
    if (['traditionalmedicareffs', 'medicareffs', 'ffs', 'traditionalmedicare', 'originalmedicare'].includes(s)) return LOB.FFS;
    return null;
  }
  function normArch(x) {
    const m = String(x || '').trim().toUpperCase().match(/^(?:PERSP-?)?0?([1-6])$/);
    return m ? 'PERSP-0' + m[1] : null;
  }
  /** tri-state boolean: true / false / 'Unknown' (blank, Unknown, garbage → 'Unknown'; undefined → undefined) */
  function tri(v) {
    if (v === undefined) return undefined;
    if (v === true || v === false) return v;
    const s = String(v ?? '').trim().toLowerCase();
    if (['true', 'yes', 'y', '1'].includes(s)) return true;
    if (['false', 'no', 'n', '0'].includes(s)) return false;
    return 'Unknown';
  }
  function parseQuarter(x) {
    if (typeof x === 'number') return Number.isInteger(x) && x >= 1 && x <= QUARTERS ? x : null;
    const s = String(x ?? '').trim().toUpperCase();
    let m = s.match(/^Q?(\d{1,2})$/);
    if (m) { const n = Number(m[1]); return n >= 1 && n <= QUARTERS ? n : null; }
    m = s.match(/^(\d{4})[\s\-_]*Q([1-4])$/);
    if (m) { const n = (Number(m[1]) - START_YEAR) * 4 + Number(m[2]); return n >= 1 && n <= QUARTERS ? n : null; }
    return null;
  }
  /** Snellen "20/50" → denominator (bigger = worse). 'Unknown' if unparsable. */
  function parseSnellen(x) {
    if (x === undefined || x === null || String(x).trim() === '') return undefined;
    const m = String(x).trim().match(/^20\s*\/\s*(\d{2,4})$/);
    return m ? Number(m[1]) : 'Unknown';
  }
  function parseDays(x) {
    if (x === undefined || x === null || String(x).trim() === '') return undefined;
    const s = String(x).trim();
    if (/^unknown$/i.test(s)) return 'Unknown';
    const n = Number(s);
    return Number.isFinite(n) && n >= 0 ? Math.floor(n) : 'Unknown';
  }
  function normCat(x) {
    const s = String(x || '').trim().toLowerCase();
    return CATEGORIES.includes(s) ? s : null;
  }

  // ------------------------------------------------------------------ the two separate drug questions
  function catalogEntries(catalog, cat) {
    const c = catalog || CATALOG;
    const arr = Array.isArray(c) ? c : Object.values(c);
    return arr.filter((d) => d && (d.cat === cat || d.category === cat));
  }
  /** Q1: does the candidate drug have an FDA-approved DME indication? External input wins; else catalog; else Unknown. */
  function hasDmeIndication(drug, catalog) {
    const cat = normCat(drug && (drug.cat || drug.category));
    const inp = tri(drug && drug.has_dme_indication);
    const ents = cat ? catalogEntries(catalog, cat) : [];
    const vals = [...new Set(ents.map((e) => tri(e.has_dme_indication)))];
    const catVal = vals.length === 1 ? vals[0] : (vals.length > 1 ? 'Unknown' : undefined);
    if (inp === true || inp === false) {
      const conflict = catVal !== undefined && catVal !== 'Unknown' && catVal !== inp;
      return { value: inp, source: 'input', conflict, catalogValue: catVal ?? 'Unknown', tag: 'Observed-input' };
    }
    if (catVal === true || catVal === false) return { value: catVal, source: 'catalog', conflict: false, catalogValue: catVal, tag: 'Simulated' };
    return { value: 'Unknown', source: vals.length > 1 ? 'catalog-ambiguous' : 'none', conflict: false, catalogValue: 'Unknown', tag: 'Unknown' };
  }
  /** Q2: can the drug serve as an OFF-LABEL prerequisite (step agent)? Independent of Q1. */
  function offLabelPrerequisiteEligible(drug, catalog) {
    const cat = normCat(drug && (drug.cat || drug.category));
    if (!cat) return { value: 'Unknown', basis: '类别无法识别' };
    const ents = catalogEntries(catalog, cat);
    const vals = [...new Set(ents.map((e) => !!e.offlabel_prereq))];
    if (vals.length === 1) return { value: vals[0], basis: vals[0] ? '目录：标签外、但被 payer 指定为前置治疗（compendia/指南支持，Assumption）' : '目录：不作为标签外前置治疗' };
    return { value: 'Unknown', basis: '目录中该类别无条目或口径不一' };
  }

  // ------------------------------------------------------------------ decide(payer, drug, quarter, context)
  function mk(status, o) {
    return Object.assign({ status, status_zh: STATUS_ZH[status], pa: false, st: false, prerequisites: [], logic: '', confidence: 0.5,
      evidence_tag: 'Simulated', level: 'plan', queries: {} }, o);
  }
  function flags(status) {
    if (status === 'preferred_no_st' || status === 'coding_review_only' || status === 'not_dme_indicated') return { pa: false, st: false };
    if (status === 'pa_only' || status === 'launch_review') return { pa: true, st: false };
    if (STEP.has(status) || status === 'exception_only') return { pa: true, st: true };
    return { pa: 'Unknown', st: 'Unknown' };
  }
  const PREREQ = {
    step_bev: ['compounded_bevacizumab'],
    step_aflibercept_any: ['any_of:aflibercept_2mg|aflibercept_high_dose|contracted_aflibercept_biosimilar'],
    step_aflibercept_all: ['aflibercept_2mg', 'contracted_aflibercept_biosimilar'],
    exception_only: ['all_preferred_agents'],
  };

  /** core plan-level rule with definite booleans. returns internal decision. */
  function planCore(arch, lob, cat, dme, q, ctx, launchQ) {
    const c = ctx.contracted === true;
    const ev = Object.assign({ interval: false, bcva: false, h2h: false, rwd: false }, ctx.evidence || {});
    const E = (ev.interval ? 1 : 0) + (ev.bcva ? 1 : 0) + (ev.h2h ? 1 : 0) + (ev.rwd ? 1 : 0);
    const ci = Number(ctx.costIndex) || 1.0;
    const codingNote = (ctx.jcode ?? q >= 4) ? '已有永久 J-code' : '尚无永久 J-code（杂项码申报，需附 NDC/剂量/发票，人工审核更多）';
    if (!dme) return { status: 'not_dme_indicated', tag: 'Derived', conf: 0.9, logic: '候选药无获批 DME 适应症；不外推湿性 AMD 或肿瘤条款，判为 DME 不适用。' };
    if (lob === LOB.FFS) {
      return { status: 'coding_review_only', tag: 'Derived', conf: 0.9,
        logic: '传统 Medicare FFS：MAC 不设 PA/step therapy，只做编码层面理赔审核（HCPCS–ICD-10 配对、注射操作码、左右眼及废弃量修饰符）。' + codingNote + '。' };
    }
    if (!ARCH_LOBS[arch].includes(lob)) return { status: 'Unknown', tag: 'Unknown', conf: null, logic: `原型 ${arch} 的假设不覆盖 ${lob}；不做猜测。` };
    if (cat !== 'novel_long_acting') {
      // established competitor products (Simulated, from persona decision criteria)
      let st;
      const safety = ctx.safetySignalCat === cat;
      const isBsA = cat.startsWith('aflibercept_biosimilar');
      if (arch === 'PERSP-01') {
        if (cat === 'compounded_bevacizumab') st = 'preferred_no_st';
        else if (ctx.prefShift && (cat === 'aflibercept_2mg' || (isBsA && c))) st = 'pa_only';
        else if (ctx.prefShift) st = 'step_aflibercept_any';
        else st = ctx.bevShortage ? 'pa_only' : 'step_bev';
      } else if (arch === 'PERSP-02') {
        st = (cat === 'aflibercept_2mg' || cat === 'aflibercept_high_dose' || (isBsA && c)) ? 'preferred_no_st' : 'step_aflibercept_any';
      } else if (arch === 'PERSP-03') {
        if (isBsA && !c) st = q - (launchQ ?? -40) < 4 ? 'launch_review' : 'exception_only';
        else if (cat === 'ranibizumab_biosimilar' && !c) st = 'exception_only';
        else st = 'preferred_no_st';
      } else if (arch === 'PERSP-04') {
        st = (cat === 'ranibizumab' || cat === 'ranibizumab_biosimilar') ? 'pa_only' : 'preferred_no_st';
      } else if (arch === 'PERSP-05') {
        if (cat === 'aflibercept_2mg' || (isBsA && c)) st = 'preferred_no_st';
        else if (cat === 'aflibercept_high_dose' || cat === 'dual_target_antibody') st = 'pa_only';
        else st = 'step_aflibercept_any';
      }
      if (safety && st === 'preferred_no_st') st = 'pa_only';
      return { status: st, tag: 'Simulated', conf: 0.55,
        logic: `${ARCH_NAMES[arch]}：已上市竞品按原型规则判定（签约=${c ? '是' : '否'}${safety ? '，安全信号收紧' : ''}${ctx.bevShortage && arch === 'PERSP-01' ? '，分装贝伐短缺暂免贝伐 step' : ''}）。` };
    }
    // ---- player's novel long-acting drug
    const qsl = q - (launchQ ?? 1);
    if (qsl < 0) return { status: 'Unknown', tag: 'Unknown', conf: null, logic: '产品尚未上市。' };
    const baseL = { 'PERSP-01': 2, 'PERSP-02': 2, 'PERSP-03': 4, 'PERSP-04': 1, 'PERSP-05': 0 }[arch];
    let L = 0;
    if (lob === LOB.COM || lob === LOB.MCD) {
      L = (lob === LOB.MCD ? 1 : baseL) + (ctx.reviewJitter ? 1 : 0) - (ev.h2h ? 1 : 0) - (ev.rwd ? 1 : 0) - (c ? 1 : 0) + (ci > 1.05 ? 1 : 0);
      L = Math.max(arch === 'PERSP-03' ? 2 : 0, L);
    }
    if (qsl < L) {
      return { status: 'launch_review', tag: 'Simulated', conf: 0.6,
        logic: `${ARCH_NAMES[arch]}：新药上市审查期（预计 ${L} 季，已过 ${qsl}）。${codingNote}。` };
    }
    let st, logic = ARCH_NAMES[arch] + '：';
    if (arch === 'PERSP-01') {
      if (ctx.prefShift) { st = c ? 'pa_only' : 'step_aflibercept_any'; logic += '首选改为指定 aflibercept；' + (c ? '达到返利门槛 → 并列优选仅需 PA。' : '未达门槛 → 须先用指定 aflibercept。'); }
      else if (c && (ev.h2h || E >= 3) && ci <= 1.0) { st = 'pa_only'; logic += '达标返利 + 强证据 + 成本可接受 → 免贝伐 step。'; }
      else if (!c && ci > 1.15) { st = 'step_aflibercept_all'; logic += '未签约且年治疗成本显著高于参照 → 贝伐 + 全部优选 aflibercept。'; }
      else { st = 'step_bev'; logic += '默认分装贝伐第一步' + (c ? '（返利达标但证据不足 → 仍不给优选）' : '') + '。'; }
      if (ctx.bevShortage && st === 'step_bev') { st = 'pa_only'; logic += ' 分装贝伐短缺期间暂免贝伐 step（计划层供应例外）。'; }
    } else if (arch === 'PERSP-02') {
      if (c) { st = 'preferred_no_st'; logic += '返利达标 → 与参照药/选定生物类似药并列优选。'; }
      else if (ci > 1.1) { st = 'step_aflibercept_all'; logic += '未签约且成本高 → 须先用全部优选 aflibercept。'; }
      else { st = 'step_aflibercept_any'; logic += '未签约 → 须先用任一优选 aflibercept。'; }
    } else if (arch === 'PERSP-03') {
      if (c) { st = 'preferred_no_st'; logic += '返利达标 → 进入优选清单（≤12 针/年/眼）。'; }
      else if (ev.interval && ev.h2h) { st = 'pa_only'; logic += '未签约但有间隔 + 头对头证据 → 仅需 PA。'; }
      else { st = 'exception_only'; logic += '未签约的非优选新药 → 须全部优选药失败。'; }
    } else if (arch === 'PERSP-04') {
      if (!c && ci > 1.2) { st = 'step_aflibercept_any'; logic += '年治疗成本过高 → 先用 aflibercept。'; }
      else if (ev.interval || ev.h2h) { st = 'preferred_no_st'; logic += '耐久性/头对头证据 → 优选。'; }
      else { st = 'pa_only'; logic += '临床导向：需 PA 确认 DME 诊断与 BCVA/OCT。'; }
    } else if (arch === 'PERSP-05') {
      if (c) { st = 'pa_only'; logic += '返利达标 → 免 step，仅需 PA。'; }
      else { st = 'step_aflibercept_any'; logic += '未签约 → 新启用者须先用优选 aflibercept。'; }
    }
    if (ctx.safetySignalCat === 'novel_long_acting' && st === 'preferred_no_st') { st = 'pa_only'; logic += ' 安全信号 → 降为仅需 PA。'; }
    logic += ` 证据数=${E}，返利达标=${c ? '是' : '否'}，成本指数=${r2(ci)}。${codingNote}。`;
    return { status: st, tag: 'Simulated', conf: 0.55, logic };
  }

  function dosingFor(arch, cat) {
    const label = cat === 'novel_long_acting' ? '维持期 Q12W–Q16W（玩家药标签假设），最短间隔 8 周' : '按该类别标签';
    return { label, min_interval_weeks: cat === 'novel_long_acting' ? 8 : 4, max_per_year_per_eye: arch === 'PERSP-03' ? 12 : null,
      continuation_rule: arch === 'PERSP-06' ? '无续用审批；事后审计' : '每 12 个月提交 BCVA/OCT 获益记录（Assumption）', tag: 'Assumption' };
  }

  /** patient-level layer. pt fields already parsed. Returns {status, notes[], exemptions[], newStart} */
  function patientLayer(arch, lob, cat, base, pt) {
    const notes = [];
    const ex = ARCH_EXEMPT[arch] || {};
    const exemptions = [];
    let status = base;
    const d = pt.same_drug_days_ago, hc = pt.history_complete, bcva = pt.bcva_snellen, short = pt.prerequisite_shortage;
    // new-start determination (relevant to MA rule and continuation exemptions)
    let newStart;
    if (typeof d === 'number') newStart = d > MA_LOOKBACK_DAYS ? true : false;
    else if (d === undefined && hc === true) newStart = true;
    else newStart = 'Unknown';
    const newStartInfo = { value: newStart, lookback_days: MA_LOOKBACK_DAYS, basis: typeof d === 'number' ? `同药距今 ${d} 天，${d <= MA_LOOKBACK_DAYS ? '≤' : '>'}${MA_LOOKBACK_DAYS} 天` : (d === undefined && hc === true ? '回溯记录完整且无同药使用' : '同药使用未知或回溯记录不完整') };
    if (!STEP.has(status) && status !== 'exception_only') {
      return { status, notes: ['计划层结论不含 step，患者层信息不改变结论。'], exemptions, newStart: newStartInfo };
    }
    // 1) continuation / MA new-start rule
    const contApplies = lob === LOB.MA ? true : !!ex.continuation; // MA: required by 42 CFR 422.136; others by archetype
    if (contApplies && status !== 'exception_only') {
      exemptions.push({ id: 'continuation', label: lob === LOB.MA ? `MA 仅对新启用者做 ST（${MA_LOOKBACK_DAYS} 天回溯）` : '既往已用本药者续用豁免', applies: newStart === 'Unknown' ? 'Unknown' : !newStart });
      if (newStart === false) { notes.push(`${newStartInfo.basis} → 非新启用，ST 不适用，按续用授权处理。`); return { status: 'pa_only', notes, exemptions, newStart: newStartInfo }; }
    } else if (contApplies && status === 'exception_only' && newStart === false) {
      exemptions.push({ id: 'continuation', label: '既往已用本药者续用豁免', applies: true });
      notes.push('续用豁免 → 仅需 PA。'); return { status: 'pa_only', notes, exemptions, newStart: newStartInfo };
    } else if (!contApplies && typeof d === 'number' && d <= MA_LOOKBACK_DAYS) {
      notes.push('该原型对非优选药的既往使用者不设续用豁免（强制换药假设）。');
    }
    // 2) prerequisite shortage
    let unknownPending = contApplies && newStart === 'Unknown' ? '同药使用/回溯记录未知' : null;
    if (short !== undefined && ex.shortage) {
      const sc = normCat(short);
      if (status === 'step_bev') {
        const hit = sc === 'compounded_bevacizumab' ? true : (short === 'Unknown' || sc === null ? 'Unknown' : false);
        exemptions.push({ id: 'prerequisite_shortage', label: '指定前置药（分装贝伐）短缺', applies: hit });
        if (hit === true) { notes.push('分装贝伐短缺 → 免贝伐 step，仅需 PA。'); return { status: 'pa_only', notes, exemptions, newStart: newStartInfo }; }
      } else if (status === 'step_aflibercept_all' && sc && AFLI_CATS.has(sc)) {
        exemptions.push({ id: 'prerequisite_shortage', label: `前置药 ${sc} 短缺`, applies: true });
        notes.push(`${sc} 短缺 → 从“全部”降为“任一”剩余优选 aflibercept。`); status = 'step_aflibercept_any';
      } else if (status === 'step_aflibercept_any' && sc && AFLI_CATS.has(sc)) {
        exemptions.push({ id: 'prerequisite_shortage', label: `前置药 ${sc} 短缺`, applies: false });
        notes.push(`${sc} 短缺，但“任一”仍有其他优选 aflibercept 可用 → 不豁免。`);
      }
    }
    // 3) BCVA ≤ 20/50 waiver (only for bevacizumab step, per persona criteria)
    if (status === 'step_bev' && ex.bcva) {
      const hit = typeof bcva === 'number' ? bcva >= 50 : (bcva === undefined ? undefined : 'Unknown');
      if (hit !== undefined) {
        exemptions.push({ id: 'bcva_le_20_50', label: 'BCVA ≤20/50 免贝伐 step', applies: hit });
        if (hit === true) { notes.push('BCVA ≤20/50 → 免贝伐 step，仅需 PA。'); return { status: 'pa_only', notes, exemptions, newStart: newStartInfo }; }
        if (hit === 'Unknown') unknownPending = (unknownPending ? unknownPending + '；' : '') + 'BCVA 无法解析';
      }
    }
    if (unknownPending) { notes.push(`${unknownPending}，且会改变结论 → Unknown。`); return { status: 'Unknown', notes, exemptions, newStart: newStartInfo }; }
    if (lob === LOB.MA && newStart === true) notes.push(`${newStartInfo.basis} → 新启用者，MA ST 适用。`);
    return { status, notes, exemptions, newStart: newStartInfo };
  }

  /**
   * decide(payer, drug, quarter, context)
   *  payer: { archetype:'PERSP-0x', lob }
   *  drug: { cat|category, has_dme_indication?: true|false|'Unknown', launchQ? }
   *  quarter: 1..12 or 'YYYYQn'
   *  context: { catalog (default: game CATALOG), contracted: true|false|'Unknown', evidence, costIndex, bevShortage, prefShift,
   *             safetySignalCat, reviewJitter, jcode, patient: { same_drug_days_ago, history_complete, bcva_snellen, prerequisite_shortage } }
   */
  function decide(payer, drug, quarter, context) {
    const ctx = Object.assign({ catalog: CATALOG, contracted: false }, context || {});
    const lob = normLob(payer && payer.lob);
    const arch = normArch(payer && payer.archetype);
    const cat = normCat(drug && (drug.cat || drug.category));
    const q = parseQuarter(quarter);
    const dmeQ = hasDmeIndication(drug || {}, ctx.catalog);
    const offQ = offLabelPrerequisiteEligible(drug || {}, ctx.catalog);
    const queries = { has_dme_indication: dmeQ, offlabel_prerequisite: offQ };
    if (!lob || !arch || !cat || q == null) {
      return mk('Unknown', { pa: 'Unknown', st: 'Unknown', confidence: 'Unknown', evidence_tag: 'Unknown', queries,
        logic: `输入无法识别（${!arch ? '原型 ' : ''}${!lob ? '业务线 ' : ''}${!cat ? '药品类别 ' : ''}${q == null ? '季度' : ''}），不做猜测。` });
    }
    const ents = catalogEntries(ctx.catalog, cat);
    const launchQ = drug.launchQ ?? (ents.length ? Math.min(...ents.map((e) => e.launchQ ?? 1)) : 1);
    queries.dosing = dosingFor(arch, cat);
    // enumerate unknown inputs (contracted, has_dme_indication)
    const cVals = ctx.contracted === 'Unknown' || tri(ctx.contracted) === 'Unknown' ? [false, true] : [tri(ctx.contracted) === true];
    const dVals = dmeQ.value === 'Unknown' ? [false, true] : [dmeQ.value];
    const results = [];
    for (const dv of dVals) for (const cv of cVals) results.push(planCore(arch, lob, cat, dv, q, Object.assign({}, ctx, { contracted: cv }), launchQ));
    const uniq = [...new Set(results.map((r) => r.status))];
    let plan;
    if (uniq.length > 1) {
      const why = [dVals.length > 1 ? 'DME 适应症未知' : null, cVals.length > 1 ? '签约状态未知' : null].filter(Boolean).join('、');
      return mk('Unknown', { pa: 'Unknown', st: 'Unknown', confidence: 'Unknown', evidence_tag: 'Unknown', queries,
        logic: `${why}，且会改变结论（可能为 ${uniq.join(' / ')}）→ 保留 Unknown。`, alternatives: uniq });
    }
    plan = results[0];
    let status = plan.status, logic = plan.logic, tag = plan.tag, conf = plan.conf, level = 'plan';
    if (dmeQ.conflict) { logic += `（注意：外部输入 has_dme_indication=${dmeQ.value} 与游戏目录 ${dmeQ.catalogValue} 不一致，按输入判定）`; conf = conf == null ? null : Math.min(conf, 0.4); }
    if (status === 'not_dme_indicated' && offQ.value === true) logic += ' 另：该药可作为标签外前置治疗（独立问题，见 queries.offlabel_prerequisite）。';
    // patient layer
    const pr = ctx.patient || {};
    const pt = { same_drug_days_ago: parseDays(pr.same_drug_days_ago), history_complete: tri(pr.history_complete),
      bcva_snellen: parseSnellen(pr.bcva_snellen),
      prerequisite_shortage: (pr.prerequisite_shortage === undefined || String(pr.prerequisite_shortage).trim() === '') ? undefined : String(pr.prerequisite_shortage).trim() };
    if (pt.history_complete === 'Unknown' && (pr.history_complete === undefined || String(pr.history_complete).trim() === '')) pt.history_complete = undefined;
    const hasPatient = Object.values(pt).some((v) => v !== undefined);
    if (hasPatient && status !== 'Unknown') {
      level = 'patient';
      const pl = patientLayer(arch, lob, cat, status, pt);
      queries.new_start = pl.newStart; queries.exemptions = pl.exemptions;
      if (pl.status !== status) { tag = pl.status === 'Unknown' ? 'Unknown' : 'Simulated'; }
      status = pl.status; logic += ' 患者层：' + pl.notes.join(' ');
      if (status === 'Unknown') conf = null;
    } else {
      queries.exemptions = ((ARCH_EXEMPT[arch] || {}).bcva ? [{ id: 'bcva_le_20_50', label: 'BCVA ≤20/50 免贝伐 step', applies: 'Unknown' }] : [])
        .concat(lob === LOB.MA || (ARCH_EXEMPT[arch] || {}).continuation ? [{ id: 'continuation', label: lob === LOB.MA ? `MA 新启用者才做 ST（${MA_LOOKBACK_DAYS} 天回溯）` : '续用豁免', applies: 'Unknown' }] : [])
        .concat((ARCH_EXEMPT[arch] || {}).shortage ? [{ id: 'prerequisite_shortage', label: '指定前置药短缺', applies: 'Unknown' }] : []);
      if (lob === LOB.MA && STEP.has(status)) logic += ` MA：ST 只适用于新启用者（${MA_LOOKBACK_DAYS} 天回溯内有同药已付理赔者豁免）。`;
    }
    const f = flags(status);
    return mk(status, { pa: f.pa, st: f.st, prerequisites: PREREQ[status] ? PREREQ[status].slice() : [], logic, confidence: conf == null ? 'Unknown' : conf,
      evidence_tag: tag, level, queries });
  }

  // ------------------------------------------------------------------ access & continuation (Simulated)
  function accessFactor(status, opts) {
    const o = Object.assign({ hub: false, waiver: BCVA_WAIVER_SHARE }, opts || {});
    const paF = o.hub ? 0.93 : 0.84;
    switch (status) {
      case 'preferred_no_st': return o.hub ? 0.98 : 0.95;
      case 'pa_only': return paF;
      case 'step_bev': return (o.waiver + (1 - o.waiver) * 0.2) * paF;
      case 'step_aflibercept_any': return 0.38 * paF;
      case 'step_aflibercept_all': return 0.18 * paF;
      case 'launch_review': return 0.12;
      case 'exception_only': return 0.10;
      case 'coding_review_only': return 1.0;
      case 'not_dme_indicated': return 0;
      default: return 0.1;
    }
  }
  /** fraction of existing users kept per quarter (before churn). MA/FFS never force switch (MA ST = new starts only). */
  function continuationFactor(lob, status, arch) {
    if (lob === LOB.MA || lob === LOB.FFS) return 1;
    if (status === 'not_dme_indicated') return 0;
    if (NO_ST.has(status)) return 1;
    return (ARCH_EXEMPT[arch] || {}).continuation ? 0.97 : 0.85;
  }

  // ------------------------------------------------------------------ payment
  /** biosimilar add-on per §1847A(b)(8): rate applied to REFERENCE product ASP. */
  function biosimilarAddon(o) {
    const { bsAsp, refAsp, firstAspPaidQ, q } = o;
    const reasons = [];
    const inWindowStart = firstAspPaidQ != null && firstAspPaidQ <= BIOSIM_FIRST_ASP_DEADLINE_Q;
    if (!inWindowStart) reasons.push(`首次按 ASP 支付在第${firstAspPaidQ}季，晚于 2027-12-31（游戏第${BIOSIM_FIRST_ASP_DEADLINE_Q}季）→ 不适用 8%`);
    const inPeriod = inWindowStart && q >= firstAspPaidQ && q < firstAspPaidQ + BIOSIM_WINDOW_Q;
    if (inWindowStart && !inPeriod) reasons.push('不在 5 年适用期内');
    const notMore = bsAsp <= refAsp; // statute: "not more than"; 42 CFR 414.902 & CMS ASP page say "less than" — see design doc
    if (!notMore) reasons.push('本季 ASP 高于参照药 ASP → 非 qualifying');
    const qualifying = inPeriod && notMore;
    return { rate: qualifying ? BIOSIM_ADDON_IRA : BIOSIM_ADDON_STD, qualifying, base: 'reference_asp', reasons };
  }
  /**
   * provider payment per injection (allowed amount actually collected).
   * aspPub = ASP published for this payment quarter (= sales quarter q-2), null in the initial WAC period.
   */
  function reimbursement(lob, markup, aspPub, wac, opt) {
    const o = Object.assign({ biosim: false, refAspPub: 0, addonRate: BIOSIM_ADDON_STD, refPayment: null, maSequester: true }, opt || {});
    const seqF = lob === LOB.FFS || (lob === LOB.MA && o.maSequester) ? SEQ_FACTOR : 1;
    if (aspPub == null) {
      if (lob === LOB.FFS || lob === LOB.MA) {
        let p = wac * (1 + NEWDRUG_WAC_ADDON);
        if (o.biosim && o.refPayment != null) p = Math.min(p, o.refPayment); // §1847A(c)(4)(B) cap for biosimilars (from 2024-07-01)
        return p * seqF;
      }
      if (lob === LOB.COM) return wac * 1.0;
      return wac * 0.97;
    }
    if (lob === LOB.FFS || lob === LOB.MA) {
      if (o.biosim) return (aspPub + o.addonRate * o.refAspPub) * seqF;
      return aspPub * (1 + MEDICARE_ADDON) * seqF;
    }
    if (lob === LOB.COM) return aspPub * (1 + markup);
    return aspPub * 1.02; // Managed Medicaid fee schedule (Assumption)
  }
  function paymentBreakdown(lob, markup, aspPub, wac, maSequester) {
    if (aspPub == null) {
      const base = wac, mult = (lob === LOB.FFS || lob === LOB.MA) ? 1 + NEWDRUG_WAC_ADDON : (lob === LOB.COM ? 1 : 0.97);
      const seq = (lob === LOB.FFS || (lob === LOB.MA && maSequester)) ? SEQ_FACTOR : 1;
      return { basis: 'WAC（初始期，尚无 ASP）', base, multiplier: mult, sequestration: seq, paid: base * mult * seq };
    }
    const mult = (lob === LOB.FFS || lob === LOB.MA) ? 1 + MEDICARE_ADDON : (lob === LOB.COM ? 1 + markup : 1.02);
    const seq = (lob === LOB.FFS || (lob === LOB.MA && maSequester)) ? SEQ_FACTOR : 1;
    return { basis: '滞后两季公布的 ASP', base: aspPub, multiplier: mult, sequestration: seq, paid: aspPub * mult * seq };
  }
  function gpoTierRate(gpoId, level, metric) {
    if (!level || level === 'none') return 0;
    const lad = GPOS[gpoId].ladders[level];
    let rate = lad[0][1];
    for (const [th, r] of lad) if (metric >= th) rate = r;
    return rate;
  }

  // ------------------------------------------------------------------ events (6+ with consequences)
  const EVENT_DEFS = {
    BEV_SHORTAGE: { title: '分装贝伐短缺', text: '多家 503B 外包配制机构暂停供货，PERSP-01 型 payer 暂停“须先用分装贝伐”2 个季度。', window: [3, 6],
      choices: [{ id: 'push', label: '加推代表拜访 + 供应保障（$3M，占用年度预算）', cost: 3e6 }, { id: 'hold', label: '按兵不动', cost: 0 }] },
    MSO_MERGER: { title: '私募 MSO 合并扩张', text: '澄视眼科伙伴（M1）收购一批独立诊所（GPO-α 渠道），集团份额扩大；被并购诊所执行集团采购协议。', window: [4, 7],
      choices: [{ id: 'extend', label: '若已与 M1 签约：合同按原条款覆盖新诊所；未签约则无变化', cost: 0 }, { id: 'pass', label: '不处理（已签约时新诊所不执行协议首选）', cost: 0 }] },
    PREF_SHIFT: { title: 'payer 首选改为指定 aflibercept', text: '蓝岭健康·商业（P1，PERSP-01）宣布：首选从分装贝伐改为指定 aflibercept（参照药 + 签约生物类似药 A）。', window: [6, 9],
      choices: [{ id: 'rebate', label: '向 P1 提供达到门槛的返利（20%）争取并列优选', cost: 0 }, { id: 'decline', label: '不提供，接受“须先用指定 aflibercept”', cost: 0 }] },
    SAFETY_SIGNAL: { title: '竞品安全信号', text: '双靶点抗体出现视网膜血管炎病例报告（虚构），payer 对其收紧为仅需 PA，医生转向谨慎。', window: [5, 10],
      choices: [{ id: 'educate', label: '加强本药安全性学术沟通（$4M，占用年度预算）', cost: 4e6 }, { id: 'quiet', label: '不做针对性动作', cost: 0 }] },
    GUIDELINE: { title: '指南更新（虚构学会）', text: '指南把长效药列为 BCVA ≤20/50 患者可选一线；PERSP-01/04 扩大豁免。', window: [7, 10],
      choices: [{ id: 'rwd', label: '追加 RWD 研究（若未做：立即启动、少 1 季，占预算与研究产能）', cost: 0 }, { id: 'none', label: '不追加', cost: 0 }] },
    ASP_COMPLAINT: { title: 'ASP 下滑引发诊所抱怨', text: '生物类似药价格战拉低类别 ASP，诊所抱怨每针利润被压缩。', window: [8, 11],
      choices: [{ id: 'credit', label: '向诊所发放价差补偿（每针 $60，按上季针数；计入 ASP 折让）', cost: 0 }, { id: 'ignore', label: '不补偿', cost: 0 }] },
    JCODE_DELAY: { title: '永久 J-code 延迟', text: '编码申请错过一轮，永久 J-code 推迟 1 季生效。', window: [2, 3], prob: 0.4,
      choices: [{ id: 'hubsurge', label: '报销中心临时扩编（$1.5M，本季拒付率减半）', cost: 1.5e6 }, { id: 'none', label: '不处理', cost: 0 }] },
  };

  // ------------------------------------------------------------------ new game
  function newGame(seed, opts) {
    const o = Object.assign({ payerRebateInASP: true, maSequester: true }, opts || {});
    const s = {
      version: VERSION, seed: String(seed ?? 1), rng: hashSeed(seed ?? 1), quarter: 1, finished: false,
      config: { payerRebateInASP: !!o.payerRebateInASP, maSequester: !!o.maSequester },
      player: { wac: 2350, repLevel: 2, repLevelEff: 2, hub: true, evidence: {} },
      budget: { year: START_YEAR, left: ANNUAL_BUDGET, spentLog: [] },
      contracts: { gpo: {}, mso: {}, payer: {} },
      segments: clone(SEGMENTS0),
      sat: { M1: 60, M2: 60, M3: 60, I1: 60, I2: 60 },
      asp: { PLAYER: {} }, aspTrace: [], lagLedger: [],
      compAsp: {}, shares: {}, lastUnits: {}, lastShareSeg: {},
      expect: { gpoBack: { G1: 0, G2: 0 }, msoAch: { M1: 0.5, M2: 0.5, M3: 0.5 } },
      statuses: {}, flags: { jcodeQ: 4, bevShortageUntil: 0, prefShift: false, safetySignalCat: null, guideline: false, mergerDone: false },
      review: {}, events: { schedule: [], pending: [], resolved: [] },
      pendingCost: 0, pendingCredit: 0, hubSurgeQ: 0, researchQueue: [],
      history: [], actions: [], log: [],
    };
    for (const id of PRODUCT_IDS) if (id !== 'PLAYER') s.compAsp[id] = { '-1': CATALOG[id].asp0 ?? null, '0': CATALOG[id].asp0 ?? null };
    for (const p of PAYERS) s.review[p.id] = { offset: randInt(s, 0, 1), jitter: rand(s) < 0.3 ? 1 : 0 };
    s.launch = { BSA: 2, BSB: randInt(s, 3, 5), BSC: randInt(s, 6, 8) };
    s.flags.bsErosion = 0.025 + rand(s) * 0.025;
    s.flags.mergerSize = 0.3 + rand(s) * 0.2;
    for (const [id, d] of Object.entries(EVENT_DEFS)) {
      if (d.prob != null && rand(s) >= d.prob) continue;
      s.events.schedule.push({ id, q: randInt(s, d.window[0], d.window[1]) });
    }
    const init = { BEV: 0.30, AFL2: 0.33, AFLHD: 0.12, BISP: 0.14, RANI: 0.07, RBS1: 0.0, RBS2: 0.04 };
    for (const p of PAYERS) for (const seg of Object.keys(SEGMENTS0)) {
      const sh = {}; for (const id of PRODUCT_IDS) sh[id] = init[id] || 0; s.shares[p.id + '|' + seg] = sh;
    }
    triggerEvents(s);
    return s;
  }
  function triggerEvents(s) {
    for (const e of s.events.schedule) if (e.q === s.quarter && !e.fired) { e.fired = true; s.events.pending.push({ id: e.id, q: s.quarter }); }
  }

  // ------------------------------------------------------------------ state helpers
  function evidenceDone(s, q) {
    const out = {};
    for (const k of Object.keys(EVIDENCE)) { const e = s.player.evidence[k]; out[k] = !!(e && e.doneQ <= q); }
    return out;
  }
  function compAspAt(s, id, q) { const t = s.compAsp[id]; return t && t[q] !== undefined ? t[q] : null; }
  function launchQOf(s, id) { return (s.launch && s.launch[id] != null) ? s.launch[id] : CATALOG[id].launchQ; }
  function launchedS(s, id, q) { return launchQOf(s, id) <= q; }
  function costIndex(s, qq) {
    const q = qq ?? s.quarter;
    const pAsp = s.asp.PLAYER[q - 1] ?? s.player.wac * (1 - PROMPT_PAY);
    const afl = compAspAt(s, 'AFL2', q - 1) ?? CATALOG.AFL2.asp0;
    const bs = ['BSA', 'BSB', 'BSC'].map((b) => compAspAt(s, b, q - 1)).filter((x) => x != null);
    const bench = bs.length ? (afl + Math.min(...bs)) / 2 : afl;
    return (pAsp * CATALOG.PLAYER.injQ) / (bench * CATALOG.AFL2.injQ);
  }
  /** payer contract qualifies for preferred consideration only if the offered rate meets the payer's threshold */
  function payerQualifies(s, p) {
    const c = s.contracts.payer[p.id];
    return !!(c && p.prefThreshold != null && c.rebate >= p.prefThreshold - 1e-9);
  }
  function payerOffer(s, payerId) {
    const p = PAYERS.find((x) => x.id === payerId);
    if (!p) return null;
    const out = { payer: p.id, lob: p.lob, archetype: p.archetype, threshold: p.prefThreshold, tradesPlacement: p.prefThreshold != null, note: '' };
    if (p.lob === LOB.FFS) out.note = 'MAC 不谈返利、不设优选。';
    else if (p.prefThreshold == null) out.note = '该原型不以返利换优选（临床导向）→ 无可达门槛。';
    else if (p.archetype === 'PERSP-01') out.note = '达到门槛只是必要条件：无分装贝伐短缺/首选变更时，还需头对头或 ≥3 项证据且成本指数 ≤1.0 才给优选。';
    else out.note = '达到门槛后，在下一个 P&T 复审季生效；上市审查期内不生效。';
    return out;
  }
  function payerContext(s, p, prodId, q) {
    const isPlayer = prodId === 'PLAYER';
    return {
      catalog: CATALOG,
      contracted: isPlayer ? payerQualifies(s, p) : (COMP_CONTRACTED[prodId] || []).includes(p.id),
      evidence: isPlayer ? evidenceDone(s, q) : {},
      costIndex: isPlayer ? costIndex(s, q) : 0.9,
      bevShortage: s.flags.bevShortageUntil >= q && p.archetype === 'PERSP-01',
      prefShift: s.flags.prefShift && p.id === 'P1',
      safetySignalCat: s.flags.safetySignalCat,
      reviewJitter: s.review[p.id].jitter,
      jcode: q >= s.flags.jcodeQ,
    };
  }
  function drugFor(s, id) { const d = CATALOG[id]; return { cat: d.cat, has_dme_indication: d.has_dme_indication, launchQ: launchQOf(s, id) }; }
  function err(msg) { const e = new Error(msg); e.illegal = true; return e; }
  function rollBudget(s, q) {
    const y = yearQ(q).year;
    if (s.budget.year !== y) { s.budget.year = y; s.budget.left = ANNUAL_BUDGET; }
  }
  function spend(s, amt, why) {
    rollBudget(s, s.quarter);
    if (amt > s.budget.left + 1e-6) throw err(`资源不足：${why} 需要 $${(amt / 1e6).toFixed(1)}M，本年度剩余预算 $${(s.budget.left / 1e6).toFixed(1)}M`);
    s.budget.left -= amt; s.budget.spentLog.push({ q: s.quarter, amt, why });
  }
  function activeStudies(s, q) { return Object.values(s.player.evidence).filter((e) => e.startQ <= q && e.doneQ > q).length; }
  function startStudy(s, kind, dur) {
    const d = EVIDENCE[kind]; const q = s.quarter;
    if (activeStudies(s, q) >= STUDY_CAPACITY) throw err(`资源不足：医学团队同时最多进行 ${STUDY_CAPACITY} 项研究`);
    spend(s, d.cost, d.name);
    s.player.evidence[kind] = { startQ: q, doneQ: q + dur, cost: d.cost };
    for (let i = 0; i < dur; i++) s.researchQueue.push({ q: q + i, amt: d.cost / dur, kind }); // cash booked over study duration
  }

  // ------------------------------------------------------------------ actions
  function applyAction(state, action) {
    const s = clone(state);
    const a = action || {};
    if (s.finished && a.type !== 'noop') throw err('游戏已结束，不能再操作。');
    const q = s.quarter;
    rollBudget(s, q);
    switch (a.type) {
      case 'signGPO': {
        if (!GPOS[a.id]) throw err(`未知 GPO：${a.id}`);
        if (!['none', 'medium', 'deep'].includes(a.level)) throw err('GPO 档位只能是 none / medium / deep');
        const cur = s.contracts.gpo[a.id];
        if (a.level === 'none') { if (cur && q - cur.sinceQ < 4) throw err('GPO 合同 4 季内不能退出'); delete s.contracts.gpo[a.id]; }
        else s.contracts.gpo[a.id] = { level: a.level, sinceQ: cur ? cur.sinceQ : q, termEndQ: (cur ? cur.sinceQ : q) + 3 };
        break;
      }
      case 'signMSO': {
        if (!MSOS[a.id]) throw err(`未知 MSO：${a.id}`);
        const rate = Number(a.rebate);
        if (!(rate >= 0.04 && rate <= 0.18)) throw err('MSO 份额返利须在 4%–18% 之间');
        const cur = s.contracts.mso[a.id];
        if (cur && rate < cur.rebate && q - cur.sinceQ < 4) throw err('MSO 合同 4 季锁定期内不能下调返利');
        s.contracts.mso[a.id] = { rebate: rate, shareTarget: MSOS[a.id].shareTarget, sinceQ: cur ? cur.sinceQ : q, termEndQ: (cur ? cur.sinceQ : q) + 3 };
        break;
      }
      case 'cancelMSO': {
        const cur = s.contracts.mso[a.id]; if (!cur) throw err('该 MSO 无合同');
        if (q - cur.sinceQ < 4) throw err('MSO 合同 4 季锁定期内不能解约');
        delete s.contracts.mso[a.id]; break;
      }
      case 'signPayer': {
        const p = PAYERS.find((x) => x.id === a.id); if (!p) throw err(`未知 payer：${a.id}`);
        if (p.lob === LOB.FFS) throw err('传统 Medicare（MAC）不谈返利、不设优选，不能签 payer 返利合同');
        const rate = Number(a.rebate);
        if (!(rate >= 0.05 && rate <= 0.25)) throw err('payer 医疗福利返利须在 5%–25% 之间');
        const cur = s.contracts.payer[a.id];
        s.contracts.payer[a.id] = { rebate: rate, sinceQ: cur ? cur.sinceQ : q, termEndQ: (cur ? cur.sinceQ : q) + 3, meetsThreshold: p.prefThreshold != null && rate >= p.prefThreshold - 1e-9 };
        break;
      }
      case 'cancelPayer': {
        const cur = s.contracts.payer[a.id]; if (!cur) throw err('该 payer 无合同');
        if (q - cur.sinceQ < 4) throw err('payer 合同 4 季锁定期内不能解约');
        delete s.contracts.payer[a.id]; break;
      }
      case 'setWAC': {
        if (yearQ(q).qn !== 1) throw err('WAC 只能在每年 Q1 调整（当前不是 Q1）');
        if (s.player.wacSetQ === q) throw err('本季度已调过价');
        const w = Number(a.wac);
        if (!Number.isFinite(w) || w < s.player.wac * 0.75 || w > s.player.wac * 1.10) throw err('单次调价幅度须在 −25% 到 +10% 之间');
        s.player.wac = Math.round(w); s.player.wacSetQ = q; break;
      }
      case 'setReps': {
        const l = Number(a.level); if (!Number.isInteger(l) || l < 0 || l > 3) throw err('代表规模档位 0–3');
        s.player.repLevel = l; s.player.repChangeQ = q; break; // cost from this quarter, effect from next quarter (hiring/training)
      }
      case 'setHub': s.player.hub = !!a.on; break;
      case 'invest': {
        const d = EVIDENCE[a.kind]; if (!d) throw err(`未知证据类型：${a.kind}`);
        if (s.player.evidence[a.kind]) throw err('该证据已投资过');
        if (q + d.dur > QUARTERS + 1) throw err(`第 ${q} 季启动的 ${d.name} 在第 12 季前来不及完成`);
        startStudy(s, a.kind, d.dur); break;
      }
      case 'resolveEvent': {
        const idx = s.events.pending.findIndex((e) => e.id === a.id);
        if (idx < 0) throw err('没有待处理的该事件');
        const def = EVENT_DEFS[a.id]; const ch = def.choices.find((c) => c.id === a.choice);
        if (!ch) throw err('无效的事件选项');
        if (ch.cost) spend(s, ch.cost, def.title + '：' + ch.label);
        resolveEvent(s, a.id, ch);
        s.events.pending.splice(idx, 1); s.events.resolved.push({ id: a.id, q, choice: ch.id });
        break;
      }
      case 'advance': {
        if (s.events.pending.length) throw err('有未处理的事件，先处理再推进季度');
        simulateQuarter(s); break;
      }
      case 'noop': break;
      default: throw err(`未知操作：${a.type}`);
    }
    s.actions.push(a);
    return s;
  }
  function resolveEvent(s, id, ch) {
    const q = s.quarter;
    s.pendingCost += ch.cost || 0;
    if (id === 'BEV_SHORTAGE') { s.flags.bevShortageUntil = q + 1; if (ch.id === 'push') s.flags.pushUntil = q + 1; }
    if (id === 'MSO_MERGER') {
      const add = s.segments.M1 * (s.flags.mergerSize || 0.4); s.segments.M1 += add; s.segments.I1 = Math.max(0.05, s.segments.I1 - add); s.flags.mergerDone = true;
      if (ch.id !== 'extend' && s.contracts.mso.M1) s.flags.m1PrefLapse = true;
    }
    if (id === 'PREF_SHIFT') { s.flags.prefShift = true; if (ch.id === 'rebate') { const cur = s.contracts.payer.P1; s.contracts.payer.P1 = { rebate: Math.max(0.20, cur ? cur.rebate : 0), sinceQ: cur ? cur.sinceQ : q, termEndQ: (cur ? cur.sinceQ : q) + 3, meetsThreshold: true }; } }
    if (id === 'SAFETY_SIGNAL') { s.flags.safetySignalCat = 'dual_target_antibody'; if (ch.id === 'educate') s.flags.educateUntil = q + 2; }
    if (id === 'GUIDELINE') {
      s.flags.guideline = true;
      if (ch.id === 'rwd') {
        const e = s.player.evidence.rwd;
        if (!e) startStudy(s, 'rwd', EVIDENCE.rwd.dur - 1); else e.doneQ = Math.max(q, e.doneQ - 1);
      }
    }
    if (id === 'ASP_COMPLAINT') {
      if (ch.id === 'credit') { const u = sum(Object.values(s.lastUnits)); s.pendingCredit += 60 * u; s.flags.creditQ = q; }
      else s.flags.complaintPenaltyUntil = q + 1;
    }
    if (id === 'JCODE_DELAY') { s.flags.jcodeQ += 1; if (ch.id === 'hubsurge') s.hubSurgeQ = q; }
  }

  // ------------------------------------------------------------------ core quarter simulation
  function updateCompAsp(s, q) {
    const nBS = ['BSA', 'BSB', 'BSC'].filter((b) => launchedS(s, b, q)).length;
    for (const id of PRODUCT_IDS) {
      if (id === 'PLAYER') continue;
      const prev = compAspAt(s, id, q - 1);
      let v;
      if (!launchedS(s, id, q)) v = null;
      else if (BIOSIMS.includes(id) && prev == null) { const ref = compAspAt(s, CATALOG[id].ref, q - 1) || CATALOG[CATALOG[id].ref].asp0; v = ref * 0.82; }
      else if (id === 'AFL2') v = prev * (1 - 0.013 * nBS);
      else if (id === 'AFLHD' || id === 'BISP') v = prev * (1 - 0.004 * nBS);
      else if (['BSA', 'BSB', 'BSC'].includes(id)) v = Math.max(CATALOG.AFL2.asp0 * 0.45, prev * (1 - s.flags.bsErosion - 0.01 * nBS));
      else v = prev ?? CATALOG[id].asp0;
      s.compAsp[id][q] = v;
    }
  }
  function compPayment(s, id, p, q) {
    if (id === 'BEV') return p.lob === LOB.COM ? 95 : 75;
    const d = CATALOG[id];
    const lq = launchQOf(s, id);
    const pubQ = q - ASP_LAG;
    const aspPub = pubQ >= lq ? compAspAt(s, id, pubQ) : null;
    const wac = d.wac || (compAspAt(s, id, q) || 0) * 1.08;
    if (!d.ref) return reimbursement(p.lob, p.markup, aspPub ?? (lq < 1 ? compAspAt(s, id, q) : null), wac, { maSequester: s.config.maSequester });
    const refPub = compAspAt(s, d.ref, pubQ) ?? CATALOG[d.ref].asp0;
    const add = biosimilarAddon({ bsAsp: aspPub ?? Infinity, refAsp: refPub, firstAspPaidQ: lq + ASP_LAG, q });
    const refPayment = refPub * (1 + MEDICARE_ADDON);
    return reimbursement(p.lob, p.markup, aspPub, wac, { biosim: true, refAspPub: refPub, addonRate: add.rate, refPayment, maSequester: s.config.maSequester });
  }

  function simulateQuarter(s) {
    const q = s.quarter;
    rollBudget(s, q);
    // renewal rule: contracts run 4-quarter terms and auto-renew on the same terms unless cancelled
    const renewals = [];
    for (const k of ['gpo', 'mso', 'payer']) for (const [id, c] of Object.entries(s.contracts[k])) if (c.termEndQ != null && q === c.termEndQ + 1) { c.termEndQ += 4; renewals.push({ kind: k, id, untilQ: c.termEndQ }); }
    updateCompAsp(s, q);
    // fixed number of RNG draws per quarter, independent of player actions → previews share the random path
    const demandShock = 1 + (rand(s) - 0.5) * 0.04;
    const denialNoise = 0.9 + 0.2 * rand(s);
    const ev = evidenceDone(s, q);
    const hub = s.player.hub;
    const jcode = q >= s.flags.jcodeQ;
    let denialP = (jcode ? (hub ? 0.015 : 0.025) : (hub ? 0.06 : 0.11)) * denialNoise;
    if (s.hubSurgeQ === q) denialP /= 2;
    const delayP = jcode ? 35 : (hub ? 55 : 75);
    const rep = REP_LEVELS[s.player.repLevelEff];
    const repCost = REP_LEVELS[s.player.repLevel].cost;
    const wac = s.player.wac;
    const aspPub = q - ASP_LAG >= 1 ? s.asp.PLAYER[q - ASP_LAG] : null;

    // payer decisions
    const dec = {}, counterfactual = {};
    for (const p of PAYERS) {
      dec[p.id] = {};
      const prevP = (s.statuses[p.id] || {}).PLAYER;
      for (const id of PRODUCT_IDS) {
        if (!launchedS(s, id, q)) continue;
        const ctx = payerContext(s, p, id, q);
        const d = decide(p, drugFor(s, id), q, ctx);
        if (id === 'PLAYER' && prevP && prevP.status !== 'launch_review' && d.status !== prevP.status && ((q + s.review[p.id].offset) % 2 !== 0)) {
          dec[p.id][id] = Object.assign({}, prevP, { logic: prevP.logic.replace(/（本季非 P&T 复审周期，维持上次决定）$/, '') + '（本季非 P&T 复审周期，维持上次决定）' });
        } else dec[p.id][id] = d;
        if (id === 'PLAYER' && s.contracts.payer[p.id]) {
          counterfactual[p.id] = decide(p, drugFor(s, id), q, Object.assign({}, ctx, { contracted: false })).status;
        }
      }
    }
    s.statuses = dec;

    // expected contract economics (what clinics plan with)
    const gpoInv = {}, gpoBackExp = {};
    for (const g of Object.keys(GPOS)) { const c = s.contracts.gpo[g]; gpoInv[g] = c ? GPOS[g].ladders[c.level][0][1] : 0; gpoBackExp[g] = c ? s.expect.gpoBack[g] : 0; }
    const msoExp = {};
    for (const seg of Object.keys(SEGMENTS0)) { const c = s.contracts.mso[seg]; msoExp[seg] = c ? c.rebate * s.expect.msoAch[seg] : 0; }
    const acqExp = {};
    for (const seg of Object.keys(SEGMENTS0)) { const g = SEG_GPO[seg]; acqExp[seg] = wac * (1 - gpoInv[g] - gpoBackExp[g] - msoExp[seg]); }

    const reimbP = {};
    for (const p of PAYERS) reimbP[p.id] = reimbursement(p.lob, p.markup, aspPub, wac, { maSequester: s.config.maSequester });
    let totalPatients = 0, playerPatients = 0, noStPatients = 0, units = 0, totalInj = 0;
    const unitsSeg = {}, patSeg = {}, playerPatSeg = {}, unitsPayer = {}, unitsCell = {};
    const waiver = (ev.bcva ? 0.5 : BCVA_WAIVER_SHARE) + (s.flags.guideline ? 0.1 : 0);
    for (const p of PAYERS) {
      const pts = p.lives / 1000 * DME_PER_1000[p.lob] * demandShock;
      for (const seg of Object.keys(SEGMENTS0)) {
        const key = p.id + '|' + seg;
        const npat = pts * s.segments[seg];
        const sh = s.shares[key];
        const util = {}, acc = {}, cont = {};
        for (const id of PRODUCT_IDS) {
          if (!launchedS(s, id, q) || !dec[p.id][id]) { acc[id] = 0; continue; }
          const d = dec[p.id][id];
          if (id === 'BEV') acc[id] = p.lob === LOB.FFS ? 1.0 : 0.97; // off-label agent used via its own (compendia/payer-designated) path, not via DME-indicated status
          else acc[id] = accessFactor(d.status, { hub: id === 'PLAYER' ? hub : true, waiver });
          let margin, injQ = CATALOG[id].injQ, clin = CATALOG[id].clin, fr = 0.02 * 10 + 35 / 120, allowed;
          if (id === 'PLAYER') {
            margin = reimbP[p.id] - acqExp[seg];
            allowed = reimbP[p.id];
            clin += (ev.interval ? EVIDENCE.interval.clin : 0) + (ev.h2h ? EVIDENCE.h2h.clin : 0) + (ev.bcva ? EVIDENCE.bcva.clin : 0) + (ev.rwd ? EVIDENCE.rwd.clin : 0) + (s.flags.guideline ? 0.1 : 0);
            fr = denialP * 10 + delayP / 120;
            clin += rep.u + (s.flags.pushUntil >= q ? 0.15 : 0) + (s.flags.educateUntil >= q ? 0.12 : 0);
            clin += (s.sat[seg] - 55) / 45 * 0.6;
            if (s.flags.complaintPenaltyUntil >= q) clin -= 0.15;
            if (s.contracts.mso[seg]) clin += (seg === 'M1' && s.flags.m1PrefLapse) ? 0.45 : 0.7; // protocol first choice
          } else {
            const a = compAspAt(s, id, q);
            const r = compPayment(s, id, p, q);
            const acq = id === 'BEV' ? 55 : a * CATALOG[id].acq;
            margin = r - acq; allowed = id === 'BEV' ? 90 : r;
            if (MSOS[seg] && !s.contracts.mso[seg] && ['BSA', 'BSB'].includes(id)) clin += 0.35;
            if (s.flags.safetySignalCat === CATALOG[id].cat) clin -= 0.6;
          }
          const oop = allowed * injQ * (COINS[p.lob] || 0);
          util[id] = clin + BETA_MARGIN * (margin * injQ) / 100 - fr - BETA_OOP * oop / 1000;
          cont[id] = id === 'PLAYER' ? continuationFactor(p.lob, d.status, p.archetype) : 1;
        }
        let wsum = 0; const w = {};
        for (const id of PRODUCT_IDS) { w[id] = acc[id] > 0 ? Math.exp(util[id]) * acc[id] : 0; wsum += w[id]; }
        let retained = 0; const ret = {};
        for (const id of PRODUCT_IDS) { ret[id] = (sh[id] || 0) * (1 - CHURN) * (acc[id] > 0 || (sh[id] || 0) > 0 ? (cont[id] ?? 1) : 0); retained += ret[id]; }
        const free = 1 - retained;
        for (const id of PRODUCT_IDS) sh[id] = ret[id] + free * (wsum > 0 ? w[id] / wsum : 0);
        const pp = npat * sh.PLAYER;
        const u = pp * CATALOG.PLAYER.injQ;
        totalPatients += npat; playerPatients += pp; units += u;
        for (const id of PRODUCT_IDS) totalInj += npat * (sh[id] || 0) * CATALOG[id].injQ;
        // no-ST numerator: patients who can get the player drug without a step this quarter
        const stt = dec[p.id].PLAYER.status;
        let noStFrac = 0;
        if (NO_ST.has(stt)) noStFrac = 1;
        else if (STEP.has(stt) || stt === 'exception_only') {
          const contOK = p.lob === LOB.MA || (ARCH_EXEMPT[p.archetype] || {}).continuation;
          const existing = contOK ? ret.PLAYER : 0; // continuing users (MA: not new starts within 365-day lookback)
          const bcvaOK = stt === 'step_bev' && (ARCH_EXEMPT[p.archetype] || {}).bcva ? waiver : 0;
          noStFrac = Math.min(1, existing + (1 - existing) * bcvaOK);
        }
        noStPatients += npat * noStFrac;
        unitsSeg[seg] = (unitsSeg[seg] || 0) + u; patSeg[seg] = (patSeg[seg] || 0) + npat; playerPatSeg[seg] = (playerPatSeg[seg] || 0) + pp;
        unitsPayer[p.id] = (unitsPayer[p.id] || 0) + u; unitsCell[key] = u;
      }
    }

    // ---- actual contract outcomes (achievement-based payout)
    const contractOutcomes = { gpo: {}, mso: {}, payer: {} };
    const gpoBackAct = {};
    for (const g of Object.keys(GPOS)) {
      const c = s.contracts.gpo[g];
      const segs = Object.keys(SEG_GPO).filter((x) => SEG_GPO[x] === g);
      const metric = GPOS[g].basis === 'volume' ? sum(segs.map((x) => unitsSeg[x] || 0)) : sum(segs.map((x) => playerPatSeg[x] || 0)) / (sum(segs.map((x) => patSeg[x] || 0)) || 1);
      if (!c) { gpoBackAct[g] = 0; continue; }
      const tier = gpoTierRate(g, c.level, metric);
      gpoBackAct[g] = Math.max(0, tier - gpoInv[g]);
      const lad = GPOS[g].ladders[c.level];
      const nextT = lad.find(([th]) => metric < th);
      contractOutcomes.gpo[g] = { level: c.level, metric: GPOS[g].basis === 'volume' ? Math.round(metric) : r2(metric * 100) / 100, basis: GPOS[g].basis,
        invoiceRate: gpoInv[g], achievedTierRate: tier, backEndRate: gpoBackAct[g], nextThreshold: nextT ? nextT[0] : null, expectedBackEndRate: gpoBackExp[g] };
    }
    const msoPaidRate = {};
    for (const seg of Object.keys(SEGMENTS0)) {
      const c = s.contracts.mso[seg];
      if (!c) { msoPaidRate[seg] = 0; continue; }
      const shareSeg = patSeg[seg] ? playerPatSeg[seg] / patSeg[seg] : 0;
      const achieved = shareSeg >= c.shareTarget;
      msoPaidRate[seg] = achieved ? c.rebate : 0;
      contractOutcomes.mso[seg] = { rebate: c.rebate, target: c.shareTarget, share: shareSeg, achieved, paid: 0 };
    }
    const creditPerUnit = units > 0 ? s.pendingCredit / units : 0;
    const acqAct = {}, acqParts = {};
    for (const seg of Object.keys(SEGMENTS0)) {
      const g = SEG_GPO[seg];
      acqParts[seg] = { wac, gpoInvoice: wac * gpoInv[g], gpoBackEnd: wac * gpoBackAct[g], msoRebate: wac * msoPaidRate[seg], clinicCredit: creditPerUnit };
      acqAct[seg] = wac - acqParts[seg].gpoInvoice - acqParts[seg].gpoBackEnd - acqParts[seg].msoRebate - creditPerUnit;
    }
    let marginNum = 0, reimbNum = 0;
    const marginSegNum = {}, cellsOut = [];
    for (const p of PAYERS) for (const seg of Object.keys(SEGMENTS0)) {
      const u = unitsCell[p.id + '|' + seg] || 0, m = reimbP[p.id] - acqAct[seg];
      marginNum += m * u; reimbNum += reimbP[p.id] * u; marginSegNum[seg] = (marginSegNum[seg] || 0) + m * u;
      cellsOut.push({ payer: p.id, seg, units: u, reimb: reimbP[p.id], acq: acqAct[seg], margin: m });
    }
    // ---- manufacturer gross-to-net
    const gross = units * wac;
    let gpoInvoiceTot = 0, gpoBackTot = 0, msoTot = 0, gpoAdmin = 0, payerReb = 0;
    for (const seg of Object.keys(SEGMENTS0)) {
      const u = unitsSeg[seg] || 0;
      gpoInvoiceTot += u * acqParts[seg].gpoInvoice; gpoBackTot += u * acqParts[seg].gpoBackEnd; msoTot += u * acqParts[seg].msoRebate;
      if (contractOutcomes.mso[seg]) contractOutcomes.mso[seg].paid = u * acqParts[seg].msoRebate;
      if (s.contracts.gpo[SEG_GPO[seg]]) gpoAdmin += u * wac * GPO_ADMIN_FEE;
    }
    for (const p of PAYERS) {
      const c = s.contracts.payer[p.id]; if (!c) continue;
      const st = dec[p.id].PLAYER.status;
      const granted = payerQualifies(s, p) && counterfactual[p.id] !== st && NO_ST.has(st);
      const paid = granted ? (unitsPayer[p.id] || 0) * wac * c.rebate : 0;
      payerReb += paid;
      contractOutcomes.payer[p.id] = { rebate: c.rebate, threshold: p.prefThreshold, meetsThreshold: payerQualifies(s, p), status: st, statusWithoutContract: counterfactual[p.id], preferredGranted: granted, paid };
    }
    let inflRebate = 0;
    const payAmt = (qq) => { const a2 = qq - ASP_LAG >= 1 ? s.asp.PLAYER[qq - ASP_LAG] : null; return a2 == null ? null : a2 * (1 + MEDICARE_ADDON); };
    if (q >= INFL_FIRST_Q && payAmt(INFL_BENCH_Q) != null) {
      const bench = payAmt(INFL_BENCH_Q) * Math.pow(1 + CPI_Q, q - INFL_BENCH_Q);
      inflRebate = Math.max(0, payAmt(q) - bench) * (unitsPayer.P8 || 0);
    }
    const promptPay = gross * PROMPT_PAY, distFee = gross * DIST_FEE, credit = s.pendingCredit;
    const deductions = { gpoInvoiceChargebacks: gpoInvoiceTot, gpoBackEndRebates: gpoBackTot, msoRebates: msoTot, payerRebates: payerReb, promptPay,
      clinicCredits: credit, gpoAdminFee: gpoAdmin, distributionFee: distFee, partBInflationRebate: inflRebate };
    const totalDed = sum(Object.values(deductions));
    const net = gross - totalDed;
    // ---- ASP for this sales quarter (42 CFR 414.804): on-invoice concessions in full; lagged concessions via 12-month ratio
    const onInvoice = gpoInvoiceTot + promptPay;
    const laggedActual = gpoBackTot + msoTot + credit + (s.config.payerRebateInASP ? payerReb : 0);
    const win = s.lagLedger.filter((e) => e.q >= q - LAG_WINDOW_Q && e.q <= q - 1);
    const winGross = sum(win.map((e) => e.gross)), winLag = sum(win.map((e) => e.lagged));
    const lagRatio = winGross > 0 ? winLag / winGross : 0;
    const lagEstimate = lagRatio * gross;
    s.lagLedger.push({ q, gross, lagged: laggedActual });
    const asp = units > 0 ? (gross - onInvoice - lagEstimate) / units : wac * (1 - PROMPT_PAY);
    s.asp.PLAYER[q] = asp;
    const trace = { saleQ: q, saleLabel: qLabel(q), units, gross, onInvoice, laggedActualAccrued: laggedActual, lagWindow: win.map((e) => e.q), lagRatio, lagEstimate,
      excludedFromASP: { gpoAdminFee: gpoAdmin, distributionFee: distFee, payerRebates: s.config.payerRebateInASP ? 0 : payerReb, partBInflationRebate: inflRebate },
      asp, paymentQ: q + ASP_LAG, paymentLabel: q + ASP_LAG <= QUARTERS ? qLabel(q + ASP_LAG) : `第${q + ASP_LAG}季（游戏结束后）` };
    s.aspTrace.push(trace);
    const research = sum(s.researchQueue.filter((r) => r.q === q).map((r) => r.amt));
    const opex = repCost + (hub ? HUB_COST : 0) + s.pendingCost;
    s.pendingCost = 0; s.pendingCredit = 0;
    // ---- clinic satisfaction & expectations for next quarter
    for (const seg of Object.keys(SEGMENTS0)) {
      const m = unitsSeg[seg] ? marginSegNum[seg] / unitsSeg[seg] : (reimbP.P8 - acqAct[seg]);
      let target = 55 + (m * CATALOG.PLAYER.injQ - 150) / 6 - denialP * 300 + (hub ? 4 : 0) + (s.flags.creditQ === q ? 12 : 0);
      if (s.flags.complaintPenaltyUntil >= q) target -= 10;
      s.sat[seg] = clamp(s.sat[seg] + 0.35 * (clamp(target, 0, 100) - s.sat[seg]), 0, 100);
      s.lastShareSeg[seg] = patSeg[seg] ? playerPatSeg[seg] / patSeg[seg] : 0;
    }
    for (const g of Object.keys(GPOS)) s.expect.gpoBack[g] = gpoBackAct[g];
    for (const m of Object.keys(MSOS)) if (contractOutcomes.mso[m]) s.expect.msoAch[m] = contractOutcomes.mso[m].achieved ? 1 : 0.25;
    s.lastUnits = unitsSeg;
    s.player.repLevelEff = s.player.repLevel;

    const rec = {
      q, label: qLabel(q), wac, asp: asp, aspUsedForPayment: aspPub, paymentBasis: aspPub == null ? 'WAC 基准（初始期，尚无公布 ASP）' : `第${q - ASP_LAG}季销售形成的 ASP`,
      units, patients: playerPatients, totalPatients, totalInjections: totalInj,
      patientShare: playerPatients / totalPatients, unitShare: units / totalInj, share: playerPatients / totalPatients,
      noStShare: noStPatients / totalPatients, avgClinicMargin: units ? marginNum / units : 0, avgReimb: units ? reimbNum / units : 0,
      gross, deductions, totalDeductions: totalDed, net, opex, research, contribution: net - opex - research,
      denialRate: denialP, paymentDelayDays: delayP, jcode, repLevelEffective: rep.reps, refAsp: compAspAt(s, 'AFL2', q), sat: clone(s.sat),
      statuses: Object.fromEntries(PAYERS.map((p) => [p.id, { status: dec[p.id].PLAYER.status, evidence_tag: dec[p.id].PLAYER.evidence_tag }])),
      contractOutcomes, renewals, budgetLeft: s.budget.left,
      econ: {
        payment: Object.fromEntries(PAYERS.map((p) => [p.id, paymentBreakdown(p.lob, p.markup, aspPub, wac, s.config.maSequester)])),
        acqParts, acqBySeg: acqAct, cells: cellsOut,
        marginBySeg: Object.fromEntries(Object.keys(SEGMENTS0).map((k) => [k, unitsSeg[k] ? marginSegNum[k] / unitsSeg[k] : 0])),
        unitsBySeg: unitsSeg, unitsByPayer: unitsPayer, shareBySeg: clone(s.lastShareSeg),
      },
    };
    s.history.push(rec);
    s.log.push(`${qLabel(q)}：患者份额 ${(rec.patientShare * 100).toFixed(1)}%，针数份额 ${(rec.unitShare * 100).toFixed(1)}%，净收入 $${(net / 1e6).toFixed(1)}M，ASP $${asp.toFixed(0)}（第${q + ASP_LAG}季起用于报销），诊所每针利润 $${rec.avgClinicMargin.toFixed(0)}`);
    if (q >= QUARTERS) { s.finished = true; s.score = finalScore(s); }
    else { s.quarter = q + 1; rollBudget(s, q + 1); triggerEvents(s); }
  }

  /** identity checks a third party can recompute from a history record */
  function checkIdentities(rec) {
    const dedSum = sum(Object.values(rec.deductions));
    const netOK = Math.abs(rec.gross - dedSum - rec.net) < 1e-3;
    const marginOK = rec.econ.cells.every((c) => Math.abs(c.reimb - c.acq - c.margin) < 1e-6);
    const acqOK = Object.entries(rec.econ.acqParts).every(([seg, a]) => Math.abs(a.wac - a.gpoInvoice - a.gpoBackEnd - a.msoRebate - a.clinicCredit - rec.econ.acqBySeg[seg]) < 1e-6);
    const contribOK = Math.abs(rec.net - rec.opex - rec.research - rec.contribution) < 1e-3;
    return { netOK, marginOK, acqOK, contribOK };
  }
  function aspTrace(s) { return s.aspTrace.map((t) => ({ saleQ: t.saleQ, asp: t.asp, paymentQ: t.paymentQ, usedInGame: t.paymentQ <= QUARTERS, lagRatio: t.lagRatio })); }

  // ------------------------------------------------------------------ scoring (internal; for strategy comparison within this version only)
  const SCORE = { netTarget: 900e6, shareTarget: 0.18, marginLo: -50, marginHi: 350, w: { R: 0.40, S: 0.25, M: 0.20, A: 0.15 } };
  function finalScore(s) {
    const h = s.history;
    const cumNet = sum(h.map((r) => r.net));
    const cumContribution = sum(h.map((r) => r.contribution));
    const last4 = h.slice(-4);
    const shareY3 = sum(last4.map((r) => r.patientShare)) / last4.length;
    const u = sum(h.map((r) => r.units));
    const margin = u ? sum(h.map((r) => r.avgClinicMargin * r.units)) / u : 0;
    const noSt = sum(h.map((r) => r.noStShare)) / h.length;
    const pub = h.filter((r) => r.aspUsedForPayment != null);
    const R = clamp(cumContribution / SCORE.netTarget, 0, 1.2);
    const S = clamp(shareY3 / SCORE.shareTarget, 0, 1.2);
    const M = clamp((margin - SCORE.marginLo) / (SCORE.marginHi - SCORE.marginLo), 0, 1.2);
    const A = clamp(noSt, 0, 1);
    const total = 100 * (SCORE.w.R * R + SCORE.w.S * S + SCORE.w.M * M + SCORE.w.A * A);
    return { cumNet, cumContribution, shareY3, avgClinicMargin: margin, noStShare: noSt,
      meanPublishedAsp: pub.length ? sum(pub.map((r) => r.aspUsedForPayment)) / pub.length : null, publishedAspQuarters: pub.map((r) => r.q),
      components: { R, S, M, A }, total };
  }

  // ------------------------------------------------------------------ "sign now" vs "status quo" preview (Q..Q+2, truncated at Q12)
  const DEFAULT_EVENT_CHOICE = { BEV_SHORTAGE: 'hold', MSO_MERGER: 'pass', PREF_SHIFT: 'decline', SAFETY_SIGNAL: 'quiet', GUIDELINE: 'none', ASP_COMPLAINT: 'ignore', JCODE_DELAY: 'none' };
  function previewContract(state, action, opts) {
    const o = Object.assign({ horizon: 3, eventChoice: DEFAULT_EVENT_CHOICE }, opts || {});
    if (state.finished) throw err('游戏已结束，无法预估');
    const H = Math.min(o.horizon, QUARTERS - state.quarter + 1);
    const run = (st) => {
      for (let i = 0; i < H && !st.finished; i++) {
        for (const e of st.events.pending.slice()) st = applyAction(st, { type: 'resolveEvent', id: e.id, choice: (o.eventChoice[e.id] || DEFAULT_EVENT_CHOICE[e.id]) });
        st = applyAction(st, { type: 'advance' });
      }
      return st.history.slice(state.history.length).map((r) => ({ q: r.q, label: r.label, saleAsp: r.asp, paymentAsp: r.aspUsedForPayment, clinicMargin: r.avgClinicMargin,
        net: r.net, contribution: r.contribution, patientShare: r.patientShare, unitShare: r.unitShare, noSt: r.noStShare }));
    };
    const now = run(applyAction(state, action));       // throws if the action is illegal
    const quo = run(clone(state));
    const rows = now.map((n, i) => {
      const b = quo[i];
      return { q: n.q, label: n.label, now: n, statusQuo: b,
        delta: { saleAsp: n.saleAsp - b.saleAsp, paymentAsp: (n.paymentAsp ?? 0) - (b.paymentAsp ?? 0), clinicMargin: n.clinicMargin - b.clinicMargin, net: n.net - b.net,
          contribution: n.contribution - b.contribution, patientShare: n.patientShare - b.patientShare, unitShare: n.unitShare - b.unitShare } };
    });
    return { fromQ: state.quarter, toQ: state.quarter + H - 1, horizon: H, rows,
      total: { net: sum(rows.map((r) => r.delta.net)), contribution: sum(rows.map((r) => r.delta.contribution)) },
      note: '两种情景从同一存档副本出发、共用同一随机路径与事件处理规则（未决事件按默认无成本选项）；存档本身不变。期末截断至第 12 季。数值为游戏化估算。注意：本季签约的折让在第 q 季进入 ASP、第 q+2 季才影响报销，预估窗口内可见。' };
  }
  const previewAction = (state, action, horizon) => previewContract(state, action, { horizon: horizon || 3 });

  function summary(s) {
    const last = s.history[s.history.length - 1];
    return {
      seed: s.seed, quarter: s.quarter, label: qLabel(s.quarter), finished: s.finished, wac: s.player.wac, canSetWAC: yearQ(s.quarter).qn === 1 && s.player.wacSetQ !== s.quarter && !s.finished,
      repLevel: s.player.repLevel, repLevelEff: s.player.repLevelEff, hub: s.player.hub, evidence: s.player.evidence, contracts: s.contracts, budgetLeft: s.budget.left,
      activeStudies: activeStudies(s, s.quarter),
      pendingEvents: s.events.pending.map((e) => ({ id: e.id, title: EVENT_DEFS[e.id].title, text: EVENT_DEFS[e.id].text, choices: EVENT_DEFS[e.id].choices })),
      last, sat: s.sat, segments: s.segments, score: s.score || null, jcodeQ: s.flags.jcodeQ,
    };
  }

  // ------------------------------------------------------------------ fixed strategies (balance) — only contracts differ
  const FROZEN_SETUP = [{ type: 'invest', kind: 'bcva' }]; // identical across strategies: WAC 2350 fixed, reps level 2, hub on, BCVA subgroup study at Q1
  function payerStrategySetup() {
    return PAYERS.filter((p) => p.lob === LOB.COM).slice().sort((a, b) => (a.prefThreshold ?? 9) - (b.prefThreshold ?? 9))
      .map((p) => (p.prefThreshold == null ? { type: 'note', id: p.id, text: `${p.id} ${p.archetype} 无可达返利门槛（不以返利换优选），未签` } : { type: 'signPayer', id: p.id, rebate: p.prefThreshold }));
  }
  const STRATEGIES = {
    none: { name: '①不签任何合同', setup: [], hasMSO: false, payerEvents: false },
    gpo: { name: '②仅全部可签 GPO 深档', setup: [{ type: 'signGPO', id: 'G1', level: 'deep' }, { type: 'signGPO', id: 'G2', level: 'deep' }], hasMSO: false, payerEvents: false },
    mixed: { name: '③中档 GPO + 可签 MSO 份额合同', setup: [{ type: 'signGPO', id: 'G1', level: 'medium' }, { type: 'signGPO', id: 'G2', level: 'medium' },
      { type: 'signMSO', id: 'M1', rebate: 0.10 }, { type: 'signMSO', id: 'M2', rebate: 0.10 }, { type: 'signMSO', id: 'M3', rebate: 0.10 }], hasMSO: true, payerEvents: false },
    payer: { name: '④仅向 Commercial payer 提供达到优选门槛的返利', setup: payerStrategySetup(), hasMSO: false, payerEvents: true },
  };
  /** common, pre-declared event rule */
  function strategyEventChoice(strat, s, id) {
    if (id === 'MSO_MERGER') return strat.hasMSO && s.contracts.mso.M1 ? 'extend' : 'pass';
    if (id === 'PREF_SHIFT') return strat.payerEvents ? 'rebate' : 'decline';
    return DEFAULT_EVENT_CHOICE[id];
  }
  function autoPlay(seed, strategyId, opts) {
    const strat = STRATEGIES[strategyId]; if (!strat) throw err(`未知策略：${strategyId}`);
    let s = newGame(seed, opts);
    const log = [];
    const L = (q, kind, detail) => log.push({ strategy: strategyId, seed: String(seed), q, kind, detail });
    for (const a of FROZEN_SETUP.concat(strat.setup)) {
      if (a.type === 'note') { L(1, 'note', a.text); continue; }
      try { s = applyAction(s, a); L(1, 'action', `${a.type} ${a.id || a.kind || ''} ${a.level || ''}${a.rebate != null ? ' ' + (a.rebate * 100).toFixed(0) + '%' : ''}`.trim()); }
      catch (e) { L(1, 'rejected', `${a.type} ${a.id || a.kind}: ${e.message}`); }
    }
    while (!s.finished) {
      for (const e of s.events.pending.slice()) {
        let choice = strategyEventChoice(strat, s, e.id);
        try { s = applyAction(s, { type: 'resolveEvent', id: e.id, choice }); }
        catch (ex) { // resource shortfall → fall back to the cost-free option
          const fb = EVENT_DEFS[e.id].choices.find((c) => !c.cost).id;
          L(s.quarter, 'fallback', `${e.id} ${choice} 被拒（${ex.message}）→ 改选 ${fb}`); choice = fb;
          s = applyAction(s, { type: 'resolveEvent', id: e.id, choice });
        }
        L(s.quarter, 'event', `${e.id} → ${choice}`);
      }
      s = applyAction(s, { type: 'advance' });
      const r = s.history[s.history.length - 1];
      for (const x of r.renewals) L(r.q, 'renew', `${x.kind.toUpperCase()} ${x.id} 按原条款自动续约 4 季（至第${x.untilQ}季）`);
      for (const [g, o] of Object.entries(r.contractOutcomes.gpo)) L(r.q, 'gpo_tier', `${g} ${o.level} 指标=${o.metric} 档位=${(o.achievedTierRate * 100).toFixed(0)}%（发票 ${(o.invoiceRate * 100).toFixed(0)}% + 后返 ${(o.backEndRate * 100).toFixed(0)}%）`);
      for (const [m, o] of Object.entries(r.contractOutcomes.mso)) L(r.q, 'mso_share', `${m} 份额 ${(o.share * 100).toFixed(1)}% vs 目标 ${(o.target * 100).toFixed(0)}% → ${o.achieved ? '达标' : '未达标'}，兑现 $${Math.round(o.paid)}`);
      for (const [p, o] of Object.entries(r.contractOutcomes.payer)) L(r.q, 'payer_rebate', `${p} 返利 ${(o.rebate * 100).toFixed(0)}%（门槛 ${o.threshold == null ? '无' : (o.threshold * 100).toFixed(0) + '%'}）状态 ${o.status}，无合同时 ${o.statusWithoutContract} → ${o.preferredGranted ? '获得优选' : '未获得优选'}，兑现 $${Math.round(o.paid)}`);
    }
    s.actionLog = log;
    return s;
  }
  function replay(seed, actions, opts) { let s = newGame(seed, opts); for (const a of actions) s = applyAction(s, a); return s; }
  function serialize(s) { return JSON.stringify(s); }
  function deserialize(txt) { const s = JSON.parse(txt); if (!s || s.version !== VERSION) throw err('存档版本不匹配或格式错误'); return s; }

  return {
    VERSION, QUARTERS, START_YEAR, LOB, STATUSES, STATUS_ZH, R1_STATUS_MAP, NO_ST_STATUSES: [...NO_ST], CATEGORIES, CATALOG, PRODUCTS, PAYERS, ARCH_LOBS, ARCH_NAMES, ARCH_EXEMPT,
    GPOS, MSOS, SEG_NAME, SEG_GPO, SEGMENTS0, EVIDENCE, REP_LEVELS, HUB_COST, EVENT_DEFS, STRATEGIES, FROZEN_SETUP, SCORE, SEQ_FACTOR, MEDICARE_ADDON,
    BIOSIM_ADDON_IRA, BIOSIM_ADDON_STD, NEWDRUG_WAC_ADDON, PROMPT_PAY, MA_LOOKBACK_DAYS, ASP_LAG, ANNUAL_BUDGET, STUDY_CAPACITY,
    decide, hasDmeIndication, offLabelPrerequisiteEligible, parseSnellen, parseQuarter, normLob, normArch, accessFactor, continuationFactor, reimbursement, paymentBreakdown,
    biosimilarAddon, gpoTierRate, newGame, applyAction, previewContract, previewAction, payerOffer, summary, finalScore, checkIdentities, aspTrace,
    autoPlay, replay, serialize, deserialize, qLabel, yearQ, costIndex, hashSeed, strategyEventChoice,
  };
});
