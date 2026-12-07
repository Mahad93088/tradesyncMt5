import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import {
  countDistinctTraders,
  resolvePlanFollowerLimit,
} from '../src/components/common/dashboardHelpers.js';

function readSrc(relPath: string): string {
  return fs.readFileSync(path.resolve(process.cwd(), relPath), 'utf8');
}

function runTests() {
  console.log('=== TradeSync MT5 Frontend Client Requirements Tests ===\n');

  // 1. Distinct trader counting deduplicates multiple child accounts per trader
  const sampleLinks = [
    { traderId: 'trader-1', status: 'active' },
    { traderId: 'trader-1', status: 'active' },
    { traderId: 'trader-2', status: 'active' },
    { traderId: 'trader-3', status: 'paused' },
    { traderId: 'trader-4', status: 'suspended' },
  ];
  assert.strictEqual(countDistinctTraders(sampleLinks, ['active']), 2);
  assert.strictEqual(countDistinctTraders(sampleLinks, []), 4);
  assert.strictEqual(countDistinctTraders(sampleLinks, ['suspended']), 1);
  console.log('[PASS] 1. countDistinctTraders deduplicates multiple child accounts owned by the same trader.');

  // 2. Authoritative plan follower limits (Trial=2, Silver=50, Gold=100, legacy fallback)
  assert.strictEqual(
    resolvePlanFollowerLimit({ code: 'trial', name: 'Trial', maxFollowers: 99, maxChildAccounts: 99 }),
    2
  );
  assert.strictEqual(
    resolvePlanFollowerLimit({ code: 'free_demo', name: 'Free Demo', maxFollowers: 10 }),
    2
  );
  assert.strictEqual(
    resolvePlanFollowerLimit({ code: 'silver', name: 'Silver', maxFollowers: 10 }),
    50
  );
  assert.strictEqual(
    resolvePlanFollowerLimit({ code: 'gold', name: 'Gold', maxFollowers: 25 }),
    100
  );
  assert.strictEqual(
    resolvePlanFollowerLimit({ code: 'legacy_vip', name: 'Legacy VIP', maxFollowers: 15 }),
    15
  );
  assert.strictEqual(resolvePlanFollowerLimit(null), 2);
  console.log('[PASS] 2. resolvePlanFollowerLimit enforces Trial=2, Silver=50, Gold=100 with legacy fallback.');

  // 3. Student UI privacy restrictions: never expose mentor login, parent tickets, parent lots, or mentor strategy stats
  const studentPrivacyFiles = [
    'src/components/trader/TraderDashboard.tsx',
    'src/components/trader/MentorLinkView.tsx',
    'src/components/trader/CopiedTradesTable.tsx',
    'src/components/trader/FailedTradesTable.tsx',
    'src/components/trader/TraderSubscriptionView.tsx',
  ];
  const forbiddenStudentTokens = [
    'parentAccountNumber',
    'parentTradeTicket',
    'parentTicket',
    'parentLots',
    'requestedVolume',
    'strategyName',
    'monthlyFee',
    'totalFollowers',
    'm.profitFactor',
    'linkedMentorProfile',
  ];

  for (const rel of studentPrivacyFiles) {
    const content = readSrc(rel);
    for (const token of forbiddenStudentTokens) {
      assert.strictEqual(
        content.includes(token),
        false,
        `Privacy violation: ${rel} must not reference or render "${token}"`
      );
    }
    assert.strictEqual(
      /\.winRate\b/.test(content),
      false,
      `Privacy violation: ${rel} must not reference .winRate`
    );
    if (rel !== 'src/components/trader/TraderDashboard.tsx') {
      assert.strictEqual(content.includes('winRate'), false, `Privacy violation in ${rel}: winRate`);
      assert.strictEqual(content.includes('profitFactor'), false, `Privacy violation in ${rel}: profitFactor`);
    }
  }
  console.log('[PASS] 3. Student workspace views scrub mentor login, parent tickets, parent lots, and strategy stats.');

  // 4. LotSettingsModal: lot-size selection only, copyPendingOrders forced false, broker spec validation
  const lotModal = readSrc('src/components/trader/LotSettingsModal.tsx');
  assert.strictEqual(lotModal.includes('copyPendingOrders: false'), true);
  assert.strictEqual(lotModal.includes('verifiedSymbolSpecs'), true);
  assert.strictEqual(lotModal.includes('Copy 1:1 Ratio'), true);
  assert.strictEqual(lotModal.includes('Multiplier Ratio'), true);
  assert.strictEqual(lotModal.includes('Fixed Lot Size'), true);
  assert.strictEqual(lotModal.includes('Volume will not be silently increased'), true);

  for (const bannedLotInput of [
    'equity_ratio',
    'risk_percent',
    'setRiskPercent',
    'setMaxLotCap',
    'setMinLotClamp',
    'setMaxDrawdownProtectionPercent',
    'setSlippageMaxPips',
    'setSymbolPrefix',
    'setSymbolSuffix',
    'setCopyPendingOrders',
    'setSyncSlTp',
  ]) {
    assert.strictEqual(
      lotModal.includes(bannedLotInput),
      false,
      `LotSettingsModal must not expose advanced risk/pending/prefix input: ${bannedLotInput}`
    );
  }
  console.log('[PASS] 4. LotSettingsModal restricts student selection to lot size only and validates broker specs.');

  // 5. Student Dashboard prevents self-unsuspend and shows suspended / balance-paused / volume error banners
  const traderDash = readSrc('src/components/trader/TraderDashboard.tsx');
  const appCtx = readSrc('src/context/AppContext.tsx');
  assert.strictEqual(traderDash.includes('Suspended (Mentor/Admin Only)'), true);
  assert.strictEqual(traderDash.includes('Copy Assignment Suspended'), true);
  assert.strictEqual(traderDash.includes('Balance Protection Pause Active'), true);
  assert.strictEqual(traderDash.includes('Broker / Volume Validation Notice'), true);
  assert.strictEqual(
    appCtx.includes('Students cannot unsuspend a mentor- or admin-suspended assignment'),
    true
  );
  console.log('[PASS] 5. Student Dashboard enforces self-unsuspend block and renders suspension, balance-pause, and volume error banners.');

  // 6. Mentor Dashboard & ChildAccountsList & SubscriptionCard: no Emergency Close, no manual trade activation, read-only plan cap
  const mentorDash = readSrc('src/components/mentor/MentorDashboard.tsx');
  const childList = readSrc('src/components/mentor/ChildAccountsList.tsx');
  const mentorSubCard = readSrc('src/components/mentor/MentorSubscriptionCard.tsx');
  const appTsx = readSrc('src/App.tsx');

  for (const bannedMentorToken of [
    'Emergency Close',
    'emergencyCloseParentTicket',
    'pendingEmergencyTicket',
    'handleConfirmEmergencyClose',
    'isClosingTicket',
  ]) {
    assert.strictEqual(
      mentorDash.includes(bannedMentorToken),
      false,
      `MentorDashboard must not contain "${bannedMentorToken}"`
    );
  }
  assert.strictEqual(mentorDash.includes('countDistinctTraders'), true);
  assert.strictEqual(mentorDash.includes('resolvePlanFollowerLimit'), true);
  assert.strictEqual(appTsx.includes('<SimulationToolbar'), false, 'Customer UI must not mount SimulationToolbar');
  assert.strictEqual(appTsx.includes('!isAuthenticated'), true, 'Unauthenticated users must land on LoginPage');
  assert.strictEqual(childList.includes('balance_paused'), true);
  assert.strictEqual(childList.includes('pendingSuspend'), true);
  assert.strictEqual(childList.includes('handleReactivate'), true);
  assert.strictEqual(mentorSubCard.includes('Authoritative Follower Limit'), true);
  assert.strictEqual(mentorSubCard.includes('resolvePlanFollowerLimit'), true);
  console.log('[PASS] 6. Mentor console removes Emergency Close & manual execution, App.tsx removes SimulationToolbar, exposes Suspend/Reactivate & balance_paused.');

  // 7. Admin views: distinct trader counts, authoritative limits, balance_paused status, Suspend/Reactivate controls
  const adminDash = readSrc('src/components/admin/AdminDashboard.tsx');
  const mentorsMgmt = readSrc('src/components/admin/MentorsManagement.tsx');
  const subsView = readSrc('src/components/admin/SubscriptionsView.tsx');
  const plansView = readSrc('src/components/admin/SubscriptionPlansView.tsx');
  const relView = readSrc('src/components/admin/AccountRelationshipsView.tsx');
  const monitorView = readSrc('src/components/admin/TradeCopierMonitoringView.tsx');
  const tradersMgmt = readSrc('src/components/admin/TradersManagement.tsx');

  assert.strictEqual(adminDash.includes('countDistinctTraders'), true);
  assert.strictEqual(adminDash.includes('balance_paused'), true);
  assert.strictEqual(mentorsMgmt.includes('countDistinctTraders'), true);
  assert.strictEqual(mentorsMgmt.includes('resolvePlanFollowerLimit'), true);
  assert.strictEqual(subsView.includes('countDistinctTraders'), true);
  assert.strictEqual(subsView.includes('resolvePlanFollowerLimit'), true);
  assert.strictEqual(plansView.includes('resolvePlanFollowerLimit'), true);
  assert.strictEqual(relView.includes('balance_paused') && relView.includes('handleConfirmSuspend') && relView.includes('handleReactivateLink'), true);
  assert.strictEqual(monitorView.includes('balance_paused') && monitorView.includes('handleConfirmSuspend') && monitorView.includes('reactivate'), true);
  assert.strictEqual(tradersMgmt.includes('balance_paused') && tradersMgmt.includes('suspensionReason'), true);
  console.log('[PASS] 7. Admin dashboard & management views display distinct counts, Trial/Silver/Gold limits, balance_paused, and Suspend/Reactivate controls.');

  // 8. Final UI cleanup checks: no stale Pro Yearly mock log, read-only follower limit in Edit Mentor modal, clarified schema tier labels
  const mockDataSrc = readSrc('src/data/mockData.ts');
  assert.strictEqual(mockDataSrc.includes('Pro Yearly'), false, 'mockData.ts must not contain stale "Pro Yearly" label');
  assert.strictEqual(mockDataSrc.includes('Gold Yearly subscription plan'), true);

  assert.strictEqual(
    mentorsMgmt.includes('Authoritative Follower Limit (Read-Only)'),
    true,
    'MentorsManagement Edit modal must display read-only Authoritative Follower Limit'
  );
  assert.strictEqual(
    mentorsMgmt.includes('setEditMaxFollowers(parseInt'),
    false,
    'MentorsManagement Edit modal must not allow editing maxFollowers'
  );

  assert.strictEqual(plansView.includes('value="free_demo"'), true);
  assert.strictEqual(plansView.includes('value="trader_pro"'), true);
  assert.strictEqual(plansView.includes('value="mentor_pro"'), true);
  assert.strictEqual(plansView.includes('value="enterprise"'), true);
  assert.strictEqual(plansView.includes('Enterprise / Business'), false);
  assert.strictEqual(plansView.includes('>Trader Pro<'), false);
  assert.strictEqual(plansView.includes('>Mentor Pro<'), false);
  console.log('[PASS] 8. Stale mock log updated, Edit Mentor follower limit is read-only, and SubscriptionPlansView tier labels are clarified.');

  // 9. Customer-facing SaaS cleanup: no Demo Simulator / Demo Sandbox entrypoints or wording
  const customerUiFiles = [
    'src/App.tsx',
    'src/components/common/LoginPage.tsx',
    'src/components/common/AuthModal.tsx',
    'src/components/common/Navbar.tsx',
    'src/components/common/Sidebar.tsx',
    'src/components/common/AccountSettingsView.tsx',
    'src/components/trader/TraderDashboard.tsx',
    'src/components/trader/TraderSubscriptionView.tsx',
    'src/components/mentor/MentorDashboard.tsx',
    'src/components/mentor/MentorSubscriptionCard.tsx',
    'src/components/mentor/MentorActivityView.tsx',
    'src/components/mentor/InviteTraderModal.tsx',
    'src/components/admin/AdminDashboard.tsx',
    'src/components/admin/MT5AccountsManagementView.tsx',
    'src/components/admin/SystemHealthView.tsx',
    'src/components/admin/PaymentsRevenueView.tsx',
  ];
  const bannedCustomerDemoStrings = [
    'Enter Demo Sandbox',
    'Use Demo Mode',
    'Demo Simulator Mode',
    'Local Demo Mode',
    'Switch Persona (Demo)',
    'Exit Sandbox to Login',
    'Reset Demo State',
    'DEMO SANDBOX',
    'Local Demo Simulator',
    'Demo Copy Simulator',
    'Seed Sandbox Demo Accounts',
    'ts_demo_sandbox_token_',
  ];
  for (const rel of customerUiFiles) {
    const src = readSrc(rel);
    for (const banned of bannedCustomerDemoStrings) {
      assert.strictEqual(
        src.includes(banned),
        false,
        `Customer-facing file ${rel} must not contain demo/simulator label "${banned}"`
      );
    }
  }
  console.log('[PASS] 9. Customer-facing UI removes Demo Simulator controls, sandbox entrypoints, and simulator labels.');

  // 10. Account creation modals remove Balance, Currency, and Leverage inputs and hardcoded defaults
  const regModalSrc = readSrc('src/components/admin/RegisterMT5AccountModal.tsx');
  const demoModalSrc = readSrc('src/components/admin/CreateDemoAccountModal.tsx');
  for (const bannedInputToken of [
    'parseStrictNonNegativeBalance',
    'setBalance',
    'setCurrency',
    'setLeverage',
    'Financial Details (Balance, Currency, Leverage)',
    '>Balance<',
    '>Currency<',
    '>Leverage<',
    '>Simulated Balance<',
    '>Demo Leverage<',
  ]) {
    assert.strictEqual(
      regModalSrc.includes(bannedInputToken),
      false,
      `RegisterMT5AccountModal.tsx must not contain "${bannedInputToken}"`
    );
    assert.strictEqual(
      demoModalSrc.includes(bannedInputToken),
      false,
      `CreateDemoAccountModal.tsx must not contain "${bannedInputToken}"`
    );
  }
  assert.strictEqual(lotModal.includes('?? 10000'), false, 'LotSettingsModal must not hardcode fallback equity 10000');
  assert.strictEqual(lotModal.includes('|| 500'), false, 'LotSettingsModal must not hardcode fallback leverage 500');
  console.log('[PASS] 10. Account creation modals omit Balance, Currency, and Leverage inputs without fake defaults.');

  console.log('\nALL FRONTEND CLIENT REQUIREMENTS TESTS PASSED.');
}

runTests();
