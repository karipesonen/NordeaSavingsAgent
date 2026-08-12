import 'dotenv/config';
import express from 'express';
import OpenAI from 'openai';
import { fileURLToPath } from 'url';
import { dirname, join } from 'path';
import { readFileSync } from 'fs';
import {
  NORA_ORCHESTRATOR_SYSTEM,
  PLAN_BUILDER_SYSTEM,
  EXPENSE_REVIEW_SYSTEM,
  EDUCATION_RISK_SYSTEM,
  ACTION_APPROVAL_SYSTEM,
} from './agents/prompts.js';
import { ensureCardMentions } from './agents/cardMentions.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const app = express();

const client = new OpenAI({
  apiKey: process.env.AALTO_API_KEY,
  baseURL: process.env.AALTO_BASE_URL || 'https://llm-gateway.k8s.aalto.fi/api/v1',
});

const MODEL = process.env.AALTO_MODEL || 'RedHatAI/gemma-4-31B-it-FP8-Dynamic';

// ── Claude client, native tool-calling orchestrator (Phase 1) ────────────────
// Anthropic exposes an OpenAI-compatible endpoint, so the same `openai`
// package covers both providers — no new dependency, and the provider is a
// config change (env vars), never a hardcoded model or base URL.
const claudeClient = new OpenAI({
  apiKey: process.env.ANTHROPIC_API_KEY,
  baseURL: process.env.CLAUDE_BASE_URL || 'https://api.anthropic.com/v1/',
});
const CLAUDE_MODEL = process.env.CLAUDE_MODEL || 'claude-haiku-4-5';
const SCRIPTED_PROFILE_ID = 'scripted_emma';
const SOFIA_PROFILE_ID = 'U005';
const LUCA_SPENDING_ACCOUNT_ID = 'acc_001';
const TEST_DATA_PATH = join(__dirname, '..', 'synthetic_data', 'generated', 'nordea_5users_2025.json');
const WEEKS_PER_MONTH = 4.33;
const LUCA_URL = process.env.LUCA_URL || 'http://localhost:8001';       // server.py — web research
const LUCA_API_URL = process.env.LUCA_API_URL || 'http://localhost:8000'; // api.py — banking, investment, daily recap

// ── Load curated education resources ──────────────────────────────────────────
const RESOURCES = JSON.parse(
  readFileSync(join(__dirname, 'public', 'data', 'education-resources.json'), 'utf-8')
).resources;
const RESOURCE_BY_ID = Object.fromEntries(RESOURCES.map(r => [r.id, r]));

// Compact catalog string to inject into the education agent's system prompt.
function buildCatalogBlock() {
  const lines = RESOURCES.map(r =>
    `- id: ${r.id} | format: ${r.format} | domain: ${r.domain} | title: "${r.title}" | triggers: [${r.triggerKeywords.slice(0, 6).join(', ')}]`
  );
  return `<catalog>\n${lines.join('\n')}\n</catalog>`;
}
const CATALOG_BLOCK = buildCatalogBlock();

// ── Demo customer profiles ───────────────────────────────────────────────────
function parseJsonFile(path) {
  return JSON.parse(readFileSync(path, 'utf-8').replace(/^\uFEFF/, ''));
}

function eur(n) {
  return `EUR ${Math.round(Number(n || 0)).toLocaleString('en-US')}`;
}

function weeklyToMonthlyDisplay(value) {
  return Math.round(Number(value || 0) * WEEKS_PER_MONTH);
}

function monthlyToWeeklyDisplay(value) {
  return Math.round(Number(value || 0) / WEEKS_PER_MONTH);
}

function roundToNearest(value, step = 10) {
  return Math.max(0, Math.round(Number(value || 0) / step) * step);
}

function monthlyFromPlanValue(monthlyValue, weeklyValue) {
  const monthly = Number(monthlyValue);
  if (Number.isFinite(monthly) && monthly > 0) return Math.round(monthly);
  const weekly = Number(weeklyValue);
  if (Number.isFinite(weekly) && weekly > 0) return weeklyToMonthlyDisplay(weekly);
  return 0;
}

function enrichGoalPlanData(data = {}) {
  const monthlyTransfer = monthlyFromPlanValue(data.monthlyTransfer, data.weeklyTransfer);
  const altOption = data.altOption ? {
    ...data.altOption,
    monthlyTransfer: monthlyFromPlanValue(data.altOption.monthlyTransfer, data.altOption.weeklyTransfer),
  } : data.altOption;

  return {
    ...data,
    monthlyTransfer,
    altOption,
  };
}

function normalizeMonthlyActionText(value = '') {
  return String(value)
    .replace(/€\s?(\d+(?:\.\d+)?)\s*(?:\/\s*week|per week|every Monday|weekly)/gi, (_match, amount) => {
      const monthly = weeklyToMonthlyDisplay(Number(amount));
      return `€${monthly} / month`;
    });
}

function enrichActionApprovalData(data = {}) {
  return {
    ...data,
    actions: Array.isArray(data.actions)
      ? data.actions.map(action => ({
          ...action,
          value: normalizeMonthlyActionText(action.value),
        }))
      : [],
    trustNote: normalizeMonthlyActionText(data.trustNote || ''),
  };
}

function textFromMessages(messages = []) {
  return messages.map(m => m?.content || '').join('\n').toLowerCase();
}

function inferGoalHorizon(messages = []) {
  const text = textFromMessages(messages);
  if (/\b(retirement|pension|long[- ]term|first home|apartment|down payment|mortgage|invest(?:ing|ment)?|funds?|etf|index)\b/i.test(text)) {
    return 'long_or_investing';
  }
  if (/\b(laptop|phone|trip|travel|holiday|festival|concert|emergency|buffer|car|toyota|yaris)\b/i.test(text)) {
    return 'short_or_purchase';
  }
  return 'unknown';
}

function buildInvestmentBridge(monthlyRoom, messages = []) {
  if (!Number.isFinite(monthlyRoom) || monthlyRoom < 80) return null;

  const text = textFromMessages(messages);
  const horizon = inferGoalHorizon(messages);
  const investingCuriosity = /\b(invest|fund|funds|etf|stock|stocks|portfolio|risk|market)\b/i.test(text);
  const futureFundsRatio = horizon === 'long_or_investing' || investingCuriosity ? 0.3 : 0.2;
  const futureFundsAmount = Math.min(
    roundToNearest(monthlyRoom * futureFundsRatio, 10),
    Math.max(0, monthlyRoom - 50)
  );

  if (futureFundsAmount < 20) return null;

  const savingsAmount = Math.max(0, monthlyRoom - futureFundsAmount);
  const mode = horizon === 'short_or_purchase'
    ? 'short_goal_savings_first_funds_later'
    : 'savings_first_with_funds_next';

  return {
    monthlyRoom,
    savingsAmount,
    futureFundsAmount,
    mode,
    noraLine: `A clean split could be about EUR ${savingsAmount} toward the goal and EUR ${futureFundsAmount} as a future fund habit once short-term money is protected.`,
  };
}

function enrichExpenseReviewData(data = {}, { messages = [] } = {}) {
  const weeklyRoom = Number(data.weeklyRoom || 0);
  const monthlyRoom = Number.isFinite(Number(data.monthlyRoom))
    ? Number(data.monthlyRoom)
    : weeklyToMonthlyDisplay(weeklyRoom);
  return {
    ...data,
    monthlyRoom,
    investmentBridge: data.investmentBridge || buildInvestmentBridge(monthlyRoom, messages),
    items: Array.isArray(data.items)
      ? data.items.map(item => ({
          ...item,
          monthlyAmount: Number.isFinite(Number(item.monthlyAmount))
            ? Number(item.monthlyAmount)
            : weeklyToMonthlyDisplay(item.weeklyAmount),
        }))
      : [],
  };
}

function isSofiaDetailedProfile(profile, demoMode = 'scripted_emma', profileId = '') {
  return demoMode === 'test_profile'
    && (profileId === SOFIA_PROFILE_ID || profile?.userId === SOFIA_PROFILE_ID);
}

function formatList(items = [], max = 5) {
  return items.filter(Boolean).slice(0, max).join(', ');
}

function buildLucaSpendingContextBlock(summary) {
  if (!summary?.categories?.length) return '';
  const periodLabel = 'last month';
  const lines = [
    '<luca_spending_context>',
    'Detailed Sofia bank-data mode is active. These are deterministic facts from Luca CSV data, not guesses.',
    `Period: ${periodLabel} (${summary.period?.selection_rule || 'latest complete banking month'}).`,
    `Current account balance: ${eur(summary.totals?.current_balance)}.`,
    `Monthly income: ${eur(summary.totals?.monthly_income)}. Monthly expenses: ${eur(summary.totals?.monthly_expenses)}.`,
    `Loan repayments: ${eur(summary.totals?.loan_repayments)} per month. Goal contributions: ${eur(summary.totals?.goal_contributions)} per month.`,
    `Reviewable spending: ${eur(summary.totals?.reviewable_spending)} per month across flexible categories.`,
  ];

  const topCategories = summary.categories
    .filter(c => c.reviewable || ['loan_repayment', 'savings_goals', 'rent'].includes(c.key))
    .slice(0, 7);
  for (const c of topCategories) {
    const merchantText = c.top_merchants?.length ? ` Top merchants: ${formatList(c.top_merchants)}.` : '';
    const recurringText = c.recurring_count ? ` ${c.recurring_count} recurring.` : '';
    const redirectText = c.suggested_redirect_monthly
      ? ` Possible redirect: ${eur(c.suggested_redirect_monthly)}/month.`
      : ' Treat as commitment/context, not an easy cut.';
    lines.push(`${c.label}: ${eur(c.monthly_amount)}/month, ${c.transaction_count} transactions.${recurringText}${merchantText}${redirectText}`);
  }

  if (summary.largest_flexible_transactions?.length) {
    const examples = summary.largest_flexible_transactions
      .slice(0, 4)
      .map(t => `${t.merchant} ${eur(t.amount)}`)
      .join('; ');
    lines.push(`Largest flexible examples: ${examples}.`);
  }

  lines.push('Use these exact merchant names and amounts when discussing Sofia spending. Do not invent transactions.');
  lines.push('</luca_spending_context>');
  return lines.join('\n');
}

function buildLucaExpenseReviewData(summary, { messages = [] } = {}) {
  const reviewable = (summary?.categories || [])
    .filter(c => c.reviewable && c.suggested_redirect_monthly > 0)
    .sort((a, b) => {
      if (a.key === 'subscriptions') return -1;
      if (b.key === 'subscriptions') return 1;
      return b.suggested_redirect_monthly - a.suggested_redirect_monthly;
    })
    .slice(0, 5);

  const monthlyRoom = reviewable.reduce((sum, c) => sum + Number(c.suggested_redirect_monthly || 0), 0);
  const subscriptions = reviewable.find(c => c.key === 'subscriptions');
  const first = subscriptions || reviewable[0];
  const firstMerchants = first?.top_merchants?.length ? formatList(first.top_merchants) : first?.label;

  const data = {
    source: 'luca_csv',
    period: { ...(summary.period || {}), label: 'Last month' },
    weeklyRoom: monthlyToWeeklyDisplay(monthlyRoom),
    monthlyRoom,
    noraNote: first
      ? `The cleanest review area is ${first.label.toLowerCase()}: ${firstMerchants}.`
      : 'I found the main monthly commitments, but no obvious flexible cut area.',
    reviewHabit: first ? {
      category: first.label,
      action: `Check ${first.label.toLowerCase()} once a month and keep only what still earns its place.`,
      icon: 'calendar-check',
    } : null,
    trustNote: 'Built from last month\'s spending picture: monthly categories, merchants, recurring payments, loan commitments, and goal contributions.',
    items: reviewable.map(c => ({
      name: c.label,
      sub: c.top_merchants?.length ? formatList(c.top_merchants) : `${c.transaction_count} transactions`,
      detail: c.recurring_count
        ? `${c.recurring_count} recurring payment${c.recurring_count === 1 ? '' : 's'}`
        : `${c.transaction_count} transaction${c.transaction_count === 1 ? '' : 's'}`,
      weeklyAmount: monthlyToWeeklyDisplay(c.monthly_amount),
      monthlyAmount: c.monthly_amount,
      redirectMonthly: c.suggested_redirect_monthly,
      icon: c.icon || iconForCategory(c.label),
    })),
    commitments: (summary.categories || [])
      .filter(c => ['rent', 'loan_repayment', 'savings_goals'].includes(c.key))
      .map(c => ({
        name: c.label,
        monthlyAmount: c.monthly_amount,
        icon: c.icon || iconForCategory(c.label),
      })),
    largestFlexibleTransactions: summary.largest_flexible_transactions || [],
    recentExamples: summary.recent_examples || [],
  };

  return enrichExpenseReviewData(data, { messages });
}

function iconForCategory(category = '') {
  const c = category.toLowerCase();
  if (c.includes('food')) return 'utensils';
  if (c.includes('transport')) return 'car';
  if (c.includes('subscription')) return 'tv';
  if (c.includes('leisure') || c.includes('travel')) return 'shopping-bag';
  if (c.includes('health')) return 'heart-pulse';
  if (c.includes('education')) return 'graduation-cap';
  if (c.includes('housing')) return 'home';
  if (c.includes('child')) return 'baby';
  return 'wallet';
}

// Group expenses by (category, description), rank by total spend within each
// category, and keep the top N. Surfaces the merchant-level facts Nora can use
// to say "Subscriptions are mostly Spotify and Netflix" without seeing raw
// transactions. Runs once per profile at load, never per chat turn.
function topMerchantsByCategory(expenses, monthCount, categories, maxPerCategory = 3) {
  const targetCategories = new Set(categories);
  const groups = {};

  for (const tx of expenses) {
    const category = tx.category || 'Other';
    if (!targetCategories.has(category)) continue;
    const description = String(tx.description || '').trim();
    if (!description) continue;
    if (!groups[category]) groups[category] = {};
    if (!groups[category][description]) groups[category][description] = { total: 0, count: 0 };
    groups[category][description].total += Math.abs(Number(tx.amount || 0));
    groups[category][description].count += 1;
  }

  const result = {};
  for (const [category, byDescription] of Object.entries(groups)) {
    const ranked = Object.entries(byDescription)
      .sort((a, b) => b[1].total - a[1].total)
      .slice(0, maxPerCategory)
      .map(([name, { total, count }]) => ({
        name,
        monthly: Math.round(total / monthCount),
        count,
      }));
    if (ranked.length) result[category] = ranked;
  }
  return result;
}

function summarizeTransactions(user) {
  const transactions = Array.isArray(user.transactions) ? user.transactions : [];
  const expenses = transactions.filter(t => t.type === 'Expense' || Number(t.amount) < 0);
  const income = transactions.filter(t => t.type === 'Income' || Number(t.amount) > 0);
  const months = new Set(transactions.map(t => String(t.date || '').slice(0, 7)).filter(Boolean));
  const monthCount = Math.max(1, months.size || 12);
  const categoryTotals = {};

  for (const tx of expenses) {
    const category = tx.category || 'Other';
    categoryTotals[category] = (categoryTotals[category] || 0) + Math.abs(Number(tx.amount || 0));
  }

  const annualExpenses = Object.values(categoryTotals).reduce((sum, n) => sum + n, 0);
  const annualIncome = income.reduce((sum, tx) => sum + Math.abs(Number(tx.amount || 0)), 0);
  const monthlyExpenses = annualExpenses / monthCount;
  const monthlyIncome = Number(user.monthlyIncome || 0) || (annualIncome / monthCount);
  const roughMonthlySurplus = monthlyIncome ? monthlyIncome - monthlyExpenses : 0;
  const subscriptionsAnnual = categoryTotals.Subscriptions || 0;

  const topCategories = Object.entries(categoryTotals)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 8)
    .map(([name, annual]) => ({
      name,
      annual: Math.round(annual),
      monthly: Math.round(annual / monthCount),
      weekly: Math.round(annual / monthCount / 4.33),
      icon: iconForCategory(name),
    }));

  const redirectCandidates = topCategories
    .filter(c => !['Housing', 'Childcare'].includes(c.name))
    .slice(0, 5)
    .map(c => ({
      name: c.name,
      sub: c.name === 'Subscriptions' ? 'Recurring services' : 'Flexible spending area',
      weeklyAmount: Math.max(5, Math.round(c.weekly * 0.15 / 5) * 5),
      icon: c.icon,
    }));

  // Always include Subscriptions if present — recurring services are where
  // merchant detail ("Spotify, Netflix, phone bill") feels most concrete, even
  // when total spend is small relative to other categories.
  const merchantCategories = Array.from(new Set([
    ...redirectCandidates.map(c => c.name),
    ...(categoryTotals.Subscriptions ? ['Subscriptions'] : []),
  ]));
  const topMerchants = topMerchantsByCategory(expenses, monthCount, merchantCategories);

  return {
    transactionCount: transactions.length,
    incomeTransactionCount: income.length,
    expenseTransactionCount: expenses.length,
    monthCount,
    monthlyIncome: Math.round(monthlyIncome),
    monthlyExpenses: Math.round(monthlyExpenses),
    roughMonthlySurplus: Math.round(roughMonthlySurplus),
    subscriptionsMonthly: Math.round(subscriptionsAnnual / monthCount),
    topCategories,
    redirectCandidates,
    topMerchants,
    weeklyRoomEstimate: redirectCandidates.reduce((sum, item) => sum + item.weeklyAmount, 0),
  };
}

function summarizeProfile(user) {
  const spending = summarizeTransactions(user);
  return {
    userId: user.userId,
    fullName: user.fullName,
    firstName: user.firstName,
    age: user.age,
    city: user.city,
    occupation: user.occupation,
    education: user.education,
    monthlyIncome: user.monthlyIncome,
    incomeSource: user.incomeSource,
    nordeaTier: user.nordeaTier,
    savingsGoal: user.savingsGoal,
    familyStatus: user.familyStatus,
    riskProfile: user.riskProfile,
    spending,
  };
}

let TEST_PROFILES = [];
try {
  const testData = parseJsonFile(TEST_DATA_PATH);
  TEST_PROFILES = (testData.users || []).map(summarizeProfile);
} catch (err) {
  console.warn(`Could not load demo profiles: ${err.message}`);
}

const SCRIPTED_PROFILE = {
  userId: SCRIPTED_PROFILE_ID,
  fullName: 'Emma',
  firstName: 'Emma',
  age: 28,
  city: 'Helsinki',
  occupation: 'Young professional',
  education: null,
  monthlyIncome: null,
  incomeSource: 'Salary',
  nordeaTier: 'Demo',
  savingsGoal: 'Open-ended first savings goal',
  familyStatus: 'Not specified',
  riskProfile: 'low',
  spending: null,
};

function getDemoProfile({ demoMode = 'scripted_emma', profileId } = {}) {
  if (demoMode !== 'test_profile') return SCRIPTED_PROFILE;
  return TEST_PROFILES.find(p => p.userId === profileId) || TEST_PROFILES[0] || SCRIPTED_PROFILE;
}

// ── Active context synthesis ─────────────────────────────────────────────────
// Reads memory + recent messages and produces a short <active_context> block
// that the orchestrator can use authoritatively — preventing the profile's
// savingsGoal from silently overriding what the user actually discussed.
function synthesizeActiveContext(messages, memory, profile) {
  const lines = ['<active_context>'];

  // --- Most recently captured goal from memory (written chronologically) ------
  // Memory entries are short factual strings written by the orchestrator itself.
  // The most recent one mentioning a savings goal, trip, or purchase is the
  // authoritative active topic.
  const GOAL_KEYWORDS = ['save', 'saving', 'trip', 'goal', 'apartment', 'buy',
                         'fund', 'laptop', 'car', 'travel', 'holiday', 'vacation'];
  const goalMemory = memory.filter(m =>
    GOAL_KEYWORDS.some(kw => m.toLowerCase().includes(kw))
  );

  if (goalMemory.length > 0) {
    const mostRecent = goalMemory[goalMemory.length - 1];
    lines.push(`Active goal from conversation memory: "${mostRecent}"`);
    lines.push(`This takes priority over the profile's default opening topic.`);
  } else {
    // No memory yet — scan recent user messages for a structured topic signal.
    // Extract rather than quote raw text, so the model gets a clear structured line.
    const recentUserMsgs = messages
      .filter(m => m.role === 'user')
      .slice(-8)
      .map(m => m.content);

    // Topic extractors: ordered by specificity. First match wins.
    const TOPIC_PATTERNS = [
      // Named destinations / trips
      { re: /\b(japan|tokyo|paris|london|barcelona|rome|new york|thailand|bali|iceland|portugal|spain|italy|greece|sweden|norway|denmark|amsterdam|berlin|vienna)\b/i,
        label: m => `trip to ${m[1].charAt(0).toUpperCase() + m[1].slice(1).toLowerCase()}` },
      // Generic trip
      { re: /\b(trip|travel|holiday|vacation|flight)\b/i,
        label: () => 'a trip or travel goal' },
      // Housing
      { re: /\b(apartment|flat|house|home|deposit|mortgage)\b/i,
        label: () => 'buying a home or apartment' },
      // Emergency fund
      { re: /\b(emergency fund|safety net|buffer|rainy day)\b/i,
        label: () => 'building an emergency fund' },
      // Specific purchase
      { re: /\b(laptop|computer|phone|car|bike|bicycle|camera)\b/i,
        label: m => `buying a ${m[1].toLowerCase()}` },
      // Generic saving
      { re: /\b(save|saving|savings)\b/i,
        label: () => 'a savings goal (not yet specified)' },
    ];

    let detectedTopic = null;
    // Search messages from most recent backwards
    outer: for (const msg of [...recentUserMsgs].reverse()) {
      for (const { re, label } of TOPIC_PATTERNS) {
        const m = msg.match(re);
        if (m) { detectedTopic = label(m); break outer; }
      }
    }

    if (detectedTopic) {
      lines.push(`Detected active topic from conversation (not yet in memory): ${detectedTopic}.`);
      lines.push(`Treat this as the active goal. Do not fall back to the profile's default opening topic.`);
    } else {
      lines.push(`No specific goal detected in conversation yet. Fall back to profile's default opening topic if relevant.`);
    }
  }

  // --- Profile goal is explicitly a fallback -----------------------------------
  const isOpenEnded = !profile.savingsGoal ||
    profile.savingsGoal.toLowerCase().includes('open-ended') ||
    profile.savingsGoal.toLowerCase().includes('first savings');
  if (!isOpenEnded) {
    lines.push(`Profile default goal (fallback only — use if conversation above has no goal): ${profile.savingsGoal}`);
  }

  // --- Deferred signals -------------------------------------------------------
  const recentUserLower = messages
    .filter(m => m.role === 'user')
    .slice(-8)
    .map(m => m.content.toLowerCase());
  if (recentUserLower.some(m => m.includes('maybe later') || m.includes('not now') || m.includes('not yet') || m.includes('later'))) {
    lines.push(`The user deferred something earlier this session. Do not re-offer deferred actions unprompted.`);
  }

  // --- Disambiguation instruction ---------------------------------------------
  lines.push(`When the user says "build me a plan" without naming a goal: use the most recently captured goal above. Do not silently default to the profile goal.`);

  lines.push('</active_context>');
  return '\n\n' + lines.join('\n');
}

function buildCustomerContext(profile, demoMode = 'scripted_emma', spendingContext = null) {
  const today = new Date().toISOString().slice(0, 10);
  const lines = [
    '<customer_context>',
    `Demo mode: ${demoMode}.`,
    `Today's date: ${today}. All goal deadlines and plans must use dates after this.`,
    `Customer: ${profile.firstName}${profile.age ? `, age ${profile.age}` : ''}${profile.city ? `, ${profile.city}` : ''}.`,
    profile.occupation ? `Occupation: ${profile.occupation}.` : null,
    profile.familyStatus ? `Family status: ${profile.familyStatus}.` : null,
    profile.monthlyIncome ? `Monthly income: ${eur(profile.monthlyIncome)}.` : null,
    profile.incomeSource ? `Income source: ${profile.incomeSource}.` : null,
    profile.savingsGoal ? `Default opening topic (use only before the customer has expressed any goal in conversation): ${profile.savingsGoal}.` : null,
    profile.riskProfile ? `Risk profile: ${profile.riskProfile}.` : null,
    'Age and basic profile facts are bank-known. Do not ask for them unless missing.',
  ].filter(Boolean);

  if (spendingContext?.source === 'luca_csv') {
    lines.push('Detailed Sofia/Luca spending data is attached below. Prefer it over the synthetic profile summary for expense questions.');
  } else if (spendingContext?.source === 'synthetic_fallback') {
    lines.push('Sofia detailed bank-data mode was requested, but Luca spending data was unavailable. Use the fallback profile summary only.');
  }

  if (profile.spending) {
    const s = profile.spending;
    lines.push(`Transactions in demo data: ${s.transactionCount} total, ${s.expenseTransactionCount} expenses, ${s.incomeTransactionCount} income entries across ${s.monthCount} months.`);
    lines.push(`Estimated monthly expenses: ${eur(s.monthlyExpenses)}. Rough monthly surplus: ${eur(s.roughMonthlySurplus)}.`);
    lines.push(`Subscriptions: about ${eur(s.subscriptionsMonthly)} per month.`);
    lines.push(`Top yearly spending categories: ${s.topCategories.map(c => `${c.name} ${eur(c.annual)}/year`).join('; ')}.`);
    lines.push(`Expense review candidates: ${s.redirectCandidates.map(c => `${c.name} about EUR ${weeklyToMonthlyDisplay(c.weeklyAmount)}/month`).join('; ') || 'none obvious'}.`);
    if (s.topMerchants && Object.keys(s.topMerchants).length) {
      // Subscriptions first when present (recurring services give the most
      // recognizable merchant names), then the rest in whatever order the
      // extractor returned them.
      const orderedCategories = [
        ...(s.topMerchants.Subscriptions ? ['Subscriptions'] : []),
        ...Object.keys(s.topMerchants).filter(c => c !== 'Subscriptions'),
      ].slice(0, 4);
      const merchantParts = orderedCategories.map(
        cat => `${cat} — ${s.topMerchants[cat].map(m => m.name).join(', ')}`,
      );
      lines.push(`Top merchants in flexible categories (deterministic, drawn from real transaction descriptions): ${merchantParts.join('; ')}. Reference these by name when it adds specificity; do not invent merchant names not listed here.`);
    }
  } else {
    lines.push('No transaction summary is attached. Use the scripted demo assumptions if spending review is requested.');
  }

  lines.push('</customer_context>');
  if (spendingContext?.block) {
    lines.push(spendingContext.block);
  }
  return lines.join('\n');
}

function profileLabel(profile) {
  if (profile.userId === SOFIA_PROFILE_ID) {
    return `${profile.firstName} - detailed bank data`;
  }
  return `${profile.firstName} - ${profile.savingsGoal || 'Demo profile'}`;
}

function hardcodedFirstReply(profile) {
  return `Hey ${profile.firstName} — I'm Nora. I help make saving feel smaller: realistic goals, spending patterns, first investing steps, and the questions that feel too basic to ask. Want to start by setting a goal or finding room in your spending?`;
}

function defaultSuggestedReplies(profile) {
  return ['I want to save more', "I'm curious about investing", "I'm planning something"];
}

app.use(express.json({ limit: '1mb' }));
app.use(express.static(join(__dirname, 'public')));

// ── Helpers ────────────────────────────────────────────────────────────────
function extractJson(raw) {
  if (!raw) return null;
  let s = raw.replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/i, '').trim();
  const first = s.indexOf('{');
  const last = s.lastIndexOf('}');
  if (first === -1 || last === -1) return null;
  try { return JSON.parse(s.slice(first, last + 1)); } catch { return null; }
}

async function llmJson({ system, messages, temperature = 0.5, maxTokens = 1024, llmClient = client, model = MODEL }) {
  const response = await llmClient.chat.completions.create({
    model,
    max_tokens: maxTokens,
    temperature,
    messages: [{ role: 'system', content: system }, ...messages],
  });
  return extractJson(response.choices[0]?.message?.content || '');
}

const SUBAGENTS = {
  goal_plan:       PLAN_BUILDER_SYSTEM,
  expense_review:  EXPENSE_REVIEW_SYSTEM,
  risk_lesson:     EDUCATION_RISK_SYSTEM,
  action_approval: ACTION_APPROVAL_SYSTEM,
};

async function runSubAgent(name, conversation, memory, customerContext = '', { llmClient = client, model = MODEL } = {}) {
  const system = SUBAGENTS[name];
  if (!system) return null;
  const memoryBlock = memory.length
    ? `\n\n<memory>\n${memory.map(m => `- ${m}`).join('\n')}\n</memory>`
    : '';

  // Education agent gets the catalog appended so it can pick a resource by id.
  const fullSystem = name === 'risk_lesson'
    ? `${system}\n\n${customerContext}${memoryBlock}\n\n${CATALOG_BLOCK}`
    : `${system}\n\n${customerContext}${memoryBlock}`;

  // Calls the client directly (not llmJson) so the raw text is available if
  // JSON parsing fails — sub-agents sometimes ask a clarifying question in
  // prose instead of committing to the required JSON schema (found via a
  // real conversation test: "show me a safe example" produced a fully blank
  // Nora turn, since the failed card silently swallowed the sub-agent's own
  // question). Surfacing that text beats a blank reply.
  const response = await llmClient.chat.completions.create({
    model,
    max_tokens: 1024,
    temperature: 0.4,
    messages: [{ role: 'system', content: fullSystem }, ...conversation],
  });
  const rawText = response.choices[0]?.message?.content || '';
  const data = extractJson(rawText);
  if (!data) {
    return rawText.trim() ? { __textFallback: rawText.trim() } : null;
  }

  // Education agent can return one of three kinds: lesson, resource (catalog pick),
  // or generated_resource (drafted on the spot). Reshape the latter two so the
  // frontend always sees a consistent "resource" envelope.
  if (name === 'risk_lesson' && data) {
    if (data.kind === 'resource') {
      const r = RESOURCE_BY_ID[data.resourceId];
      if (!r) {
        return { kind: 'lesson', headline: 'A quick note',
          body: data.noraNote || 'Nora wanted to point you at something but the link didn\'t resolve.',
          noraNote: 'Try asking again — or just keep chatting.' };
      }
      return { kind: 'resource', resource: r, noraNote: data.noraNote || '' };
    }
    if (data.kind === 'generated_resource') {
      // Synthesize a resource record so the UI can render it like a catalog item
      // (but flagged generated:true so it gets the "Drafted by Nora" treatment).
      const generated = {
        id: `generated_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
        title: data.title || 'Drafted by Nora',
        format: 'explainer',
        domain: data.domain || 'Custom',
        source: 'Drafted by Nora',
        summary: data.summary || '',
        body: data.body || '',
        keyTakeaways: Array.isArray(data.keyTakeaways) ? data.keyTakeaways : [],
        suggestedReading: Array.isArray(data.suggestedReading) ? data.suggestedReading : [],
        estimatedMinutes: data.estimatedMinutes || 3,
        whyNora: data.whyNora || '',
        generated: true,
        createdAt: Date.now(),
      };
      return { kind: 'resource', resource: generated, noraNote: data.noraNote || '' };
    }
  }
  return data;
}

// ── Native tool-calling orchestrator (Phase 1) ────────────────────────────────
// Replaces the `{invoke:[...]}` JSON-blob-plus-regex-extraction pattern with
// real function-calling: Claude decides which tool(s) to call via the native
// `tools` API, we read `message.tool_calls` directly (no extractJson), and
// each dispatched tool still uses the existing runSubAgent() card-building
// call underneath, so card JSON stays byte-compatible with the React side.
const ORCHESTRATOR_TOOLS = [
  {
    type: 'function',
    function: {
      name: 'goal_plan',
      description: 'Build a concrete savings or investing goal plan (target amount, deadline, monthly transfer) from what the customer has said. Call this when the customer wants a plan, has named a goal, or asks to turn a discussion into a real savings target.',
      parameters: { type: 'object', properties: {}, required: [] },
    },
  },
  {
    type: 'function',
    function: {
      name: 'risk_lesson',
      description: 'Short educational content — either an interactive lesson card or one recommended resource (article/video/podcast) on emergency funds, volatility, monthly saving, DCA, motivation, index funds, student loans, etc. Call when the customer asks about risk, funds, saving, borrowing, motivation, or any topic where a learning piece would help.',
      parameters: { type: 'object', properties: {}, required: [] },
    },
  },
  {
    type: 'function',
    function: {
      name: 'action_approval',
      description: 'Surface an explicit confirmation summary before anything moves. Call when the customer says they are ready, want to confirm, or accept a plan that was just shown.',
      parameters: { type: 'object', properties: {}, required: [] },
    },
  },
  {
    type: 'function',
    function: {
      name: 'expense_review',
      description: 'Review the customer\'s spending and find room to redirect toward savings. Call this when the customer asks about their spending, wants to find money to save, or asks what they could cut back on.',
      parameters: { type: 'object', properties: {}, required: [] },
    },
  },
  {
    type: 'function',
    function: {
      name: 'trip_research',
      description: 'Look up real current travel costs (flights, hotels, daily budget) for a specific trip using web search. Call this when the customer names a travel destination and wants real cost research, not a rough estimate.',
      parameters: {
        type: 'object',
        properties: {
          destination: { type: 'string', description: 'The most specific place mentioned, e.g. "Tokyo, Japan"' },
          duration_days: { type: 'integer', description: 'Trip length in days, default 10 if not stated' },
          travelers: { type: 'integer', description: 'Number of travelers, default 1 if not stated' },
          month: { type: 'string', description: 'Preferred travel month, empty string if not stated' },
          year: { type: 'integer', description: 'Preferred travel year if the customer stated one (e.g. "next June 2027" -> 2027). Omit if no year was mentioned — do not guess one.' },
          origin: { type: 'string', description: 'Departure city, default "Helsinki"' },
        },
        required: ['destination'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'price_research',
      description: 'Look up real current prices for a product, apartment, or car using web search. Call this when the customer wants real price research for something specific, not a travel trip.',
      parameters: {
        type: 'object',
        properties: {
          item: { type: 'string', description: 'Specific product or property description, including brand/model/size if mentioned' },
          category: { type: 'string', enum: ['product', 'real_estate', 'car'], description: 'Default "product"' },
          region: { type: 'string', description: 'Default "Finland" unless a different country or city is mentioned' },
        },
          required: ['item'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'investment',
      description: 'Show investment data: the customer\'s portfolio, a market snapshot for a specific ticker, or beginner ETF examples. For reasoning questions that need judgment (e.g. "should I invest given my savings?"), call this with view "general" and Nora will answer directly using the customer\'s real financial data.',
      parameters: {
        type: 'object',
        properties: {
          view: { type: 'string', enum: ['portfolio', 'market_snapshot', 'etf_overview', 'general'], description: 'Which investment view to show' },
          ticker: { type: 'string', description: 'Required when view is market_snapshot, e.g. "AAPL", "NVDA", "VWCE.DE", "BTC"' },
          asset_type_filter: { type: 'string', description: 'Optional, only for view=portfolio, e.g. "etf" to show only ETF holdings' },
        },
        required: ['view'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'banking',
      description: 'Execute real bank actions AND look up real bank account data: transfers, creating or managing savings goals in the bank, blocking/unblocking cards, applying for loans, saved contacts/payees, card details. Call this both when the customer wants to actually DO something with their money (send a transfer, move money, create a bank savings goal, manage a card) AND when they ask a lookup question this system has real data for, e.g. "what are my contacts", "who can I send money to", "what are my card details". Never answer those lookup questions yourself or claim you lack the data — always call this tool, it has real access. This is always safe to call: the banking system pauses and asks the customer to confirm before any write action executes, so nothing happens until they explicitly say yes. Do NOT call this for planning or analysis — that is goal_plan or expense_review.',
      parameters: { type: 'object', properties: {}, required: [] },
    },
  },
];

// Two approaches were tried and rejected before this one, based on actual
// test evidence, not assumption:
//   1. A trailing text footer in message.content — Claude returns fully
//      empty content whenever it also calls a card tool, so the footer
//      never appeared.
//   2. reply_metadata as an always-called tool alongside other tools — same
//      failure: content stayed empty even on pure-conversation turns with
//      no card tool involved, once reply_metadata was in the tools list at
//      all. This cannibalized Nora's actual reply text, not just the footer.
// This is the plan's third sanctioned option: a small second call. It costs
// one extra request per turn, but is the only approach that leaves the
// primary call's content text intact. It reuses extractJson, which is fine
// here — this is a non-routing, gracefully-degradable call (empty arrays on
// failure, never a broken conversation), the same category of extractJson
// use the Phase 2+3 plan already scopes out as a separate concern from the
// routing blob this migration targets.
const REPLY_METADATA_SYSTEM = `Given the customer's latest message and Nora's reply, output ONLY valid JSON, no markdown:
{
  "suggested_replies": ["0-3 short chips a real person would tap next"],
  "memory_updates": ["0-3 short factual one-sentence notes worth remembering about the customer, empty array if nothing new"]
}`;

async function generateReplyMetadata({ lastUserText, replyText, llmClient, model }) {
  const data = await llmJson({
    system: REPLY_METADATA_SYSTEM,
    messages: [{ role: 'user', content: `Customer: ${lastUserText}\n\nNora's reply: ${replyText}` }],
    temperature: 0.4,
    maxTokens: 200,
    llmClient,
    model,
  });
  return {
    suggestedReplies: Array.isArray(data?.suggested_replies) ? data.suggested_replies.slice(0, 3) : [],
    memoryUpdates: Array.isArray(data?.memory_updates) ? data.memory_updates.slice(0, 3) : [],
  };
}

// NORA_ORCHESTRATOR_SYSTEM ends with its own "OUTPUT FORMAT — respond with
// ONLY valid JSON... invoke: [...]" instruction, written for the old
// JSON-blob orchestrator. It cannot be edited (the old /api/nora/chat route
// depends on that exact contract), so this override is appended after it
// for chat-v2 only, to stop Claude falling back to that legacy format when
// it decides not to call a tool.
const TOOLCALL_FORMAT_OVERRIDE = `
IGNORE the "OUTPUT FORMAT" JSON instructions above — those describe a legacy pattern this system no longer uses.
Instead: write your reply to the customer as plain natural-language text, nothing else. Do not wrap it in JSON, markdown fences, or any envelope. To invoke a sub-agent, use the real tool-calling mechanism available to you — do not write an "invoke" field.

DECIDING WHEN TO ACT VS ASK (demo predictability matters here):
For research, planning, and review tools (goal_plan, expense_review, trip_research, price_research, investment) — if the request is directionally clear but missing a minor detail (exact date, exact travel month, precise amount), do NOT stop to ask a clarifying question. Make one reasonable, stated assumption and call the tool immediately. Example: "help me save for a trip to Tokyo" with no date given — assume a sensible default timeline (e.g. 10-12 months out), say so in one line, and call goal_plan or trip_research right away. The customer can always correct the assumption afterward; that costs less than a stalled turn.
This does NOT apply to banking — money movement should keep confirming details before acting, since a wrong assumption there has real consequences. Keep asking before proposing any transfer, goal creation, or other write action if a required detail (recipient, amount) is genuinely missing.

CONFIRMING A PLAN: when the customer accepts, confirms, or says something like "looks good" / "let's do it" / "confirm it" about a plan you already showed (goal_plan or otherwise), you MUST call the action_approval tool to produce the actual confirmation card. Do not narrate the confirmation yourself in plain text ("I'm setting up your goal...") without calling the tool — the customer needs the real confirmation summary, not a description of one.`;

async function runToolCallingOrchestrator({ messages, customerContext, memory = [], threadId = 'default', spendingContext = null }) {
  const memoryBlock = memory.length
    ? `\n\n<memory>\n${memory.map(m => `- ${m}`).join('\n')}\n</memory>`
    : '\n\n<memory>(none yet)</memory>';

  const response = await claudeClient.chat.completions.create({
    model: CLAUDE_MODEL,
    max_tokens: 1024,
    temperature: 0.7,
    messages: [
      { role: 'system', content: NORA_ORCHESTRATOR_SYSTEM + TOOLCALL_FORMAT_OVERRIDE + '\n\n' + customerContext + memoryBlock },
      ...messages,
    ],
    tools: ORCHESTRATOR_TOOLS,
    tool_choice: 'auto',
  });

  const message = response.choices[0]?.message;
  const toolCalls = message?.tool_calls || [];

  // Dedupe by tool name, keeping the first call's arguments, and cap at 2
  // card-producing dispatches per turn (same ceiling the old orchestrator
  // used).
  const seen = new Set();
  const dispatched = [];
  for (const tc of toolCalls) {
    const name = tc.function?.name;
    if (!name || name === 'reply_metadata' || seen.has(name)) continue;
    seen.add(name);
    let args = {};
    try { args = JSON.parse(tc.function?.arguments || '{}'); } catch { /* empty-arg tools send '{}' */ }
    dispatched.push({ name, args });
    if (dispatched.length >= 2) break;
  }
  const invoke = dispatched.map(d => d.name);

  const cards = [];
  let investmentMessageOverride = null;
  let bankingMessageOverride = null;
  let subAgentTextOverride = null;
  if (dispatched.length) {
    const lastUserText = [...messages].reverse().find(m => m.role === 'user')?.content || '';
    const results = await Promise.all(
      dispatched.map(async ({ name, args }) => {
        if (name === 'trip_research') {
          const data = await runTripResearchFromArgs(args, threadId);
          if (data?.pending) return null; // proposed, not confirmed — no credit spent, no card yet
          return { type: name, data: data || { error: 'Research unavailable' } };
        }
        if (name === 'price_research') {
          const data = await runPriceResearchFromArgs(args, threadId);
          if (data?.pending) return null;
          return { type: name, data: data || { error: 'Research unavailable' } };
        }
        if (name === 'investment') {
          const result = await runInvestmentFromArgs(args, threadId, lastUserText);
          if (result.message) investmentMessageOverride = result.message;
          return result.cards?.[0] || null;
        }
        if (name === 'banking') {
          const result = await runBanking(messages, threadId);
          if (result.message) bankingMessageOverride = result.message;
          return result.cards?.[0] || null;
        }
        // When real Luca CSV data is available, expense_review should read it
        // deterministically rather than ask an LLM sub-agent to reconstruct
        // numbers from a text summary. This was the old route's behavior and
        // was never ported to chat-v2 — found via a broad prompt sweep where
        // expense_review occasionally dispatched with no card (the LLM sub-agent
        // failing to produce valid JSON), something that can't happen here
        // since there's no JSON generation step at all.
        if (name === 'expense_review' && spendingContext?.source === 'luca_csv') {
          return { type: name, data: buildLucaExpenseReviewData(spendingContext.summary, { messages }) };
        }
        const data = await runSubAgent(name, messages, memory, customerContext, { llmClient: claudeClient, model: CLAUDE_MODEL });
        if (!data) return null;
        if (data.__textFallback) {
          subAgentTextOverride = data.__textFallback;
          return null;
        }
        if (name === 'goal_plan') return { type: name, data: enrichGoalPlanData(data) };
        if (name === 'expense_review') return { type: name, data: enrichExpenseReviewData(data, { messages }) };
        if (name === 'action_approval') return { type: name, data: enrichActionApprovalData(data) };
        // risk_lesson can return either kind="lesson" or kind="resource" (a
        // catalog pick). The resource case renders as a distinct card type
        // so the frontend shows a resource preview chip, not a lesson card.
        if (name === 'risk_lesson' && data.kind === 'resource') {
          return { type: 'resource_link', data };
        }
        return { type: name, data };
      })
    );
    for (const r of results) if (r) cards.push(r);
  }

  // subAgentTextOverride is the last resort: only used when the orchestrator's
  // own message.content was empty too (it called a tool and wrote nothing),
  // so without this a failed card would leave the turn fully blank.
  const finalMessage = ensureCardMentions(bankingMessageOverride || investmentMessageOverride || message?.content || subAgentTextOverride || '', cards);
  const lastUserText = [...messages].reverse().find(m => m.role === 'user')?.content || '';
  const { suggestedReplies, memoryUpdates } = await generateReplyMetadata({
    lastUserText,
    replyText: finalMessage,
    llmClient: claudeClient,
    model: CLAUDE_MODEL,
  });

  return {
    message: finalMessage,
    cards,
    suggestedReplies,
    memoryUpdates,
    invokedAgents: invoke,
    toolCalls, // raw, for verification/logging
    finishReason: response.choices[0]?.finish_reason,
  };
}

// ── Trip research (calls Luca microservice) ──────────────────────────────────
const TRIP_EXTRACT_SYSTEM = `Extract trip details from the conversation. Return ONLY valid JSON, no markdown:
{
  "destination": "country or city",
  "duration_days": 10,
  "travelers": 1,
  "month": "",
  "origin": "Helsinki"
}
Rules:
- destination: the most specific place mentioned. Required.
- duration_days: default 10 if not stated.
- travelers: default 1 if not stated.
- month: preferred travel month, empty string if not stated.
- origin: departure city, default "Helsinki".`;

async function extractTripParams(conversation) {
  return await llmJson({
    system: TRIP_EXTRACT_SYSTEM,
    messages: conversation,
    temperature: 0.1,
    maxTokens: 150,
  }) || { destination: '' };
}

async function runTripResearch(conversation) {
  const params = await extractTripParams(conversation);
  if (!params.destination) {
    return { destination: 'unknown', error: 'Could not determine the destination from the conversation.' };
  }

  try {
    const res = await fetch(`${LUCA_URL}/research`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        destination: params.destination,
        duration_days: params.duration_days || 10,
        travelers: params.travelers || 1,
        month: params.month || '',
        origin: params.origin || 'Helsinki',
      }),
    });
    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      return { destination: params.destination, error: `Research service returned ${res.status}: ${errText.slice(0, 200)}` };
    }
    return await res.json();
  } catch (err) {
    return { destination: params.destination, error: `Could not reach research service: ${err.message}` };
  }
}

// Tool-calling variant: the model fills these fields directly as tool_call
// arguments, so there is no separate extraction LLM call (Phase 2 finding —
// this is what tool-calling actually removes, not just the routing decision).
// Guards Firecrawl-backed research (trip_research, price_research) behind a
// real confirmation, not just the model's own offer-sounding text. Found
// live: the orchestrator sometimes writes "Want me to research that?" AND
// dispatches the tool in the same turn, spending a real search credit before
// anyone actually said yes. The model's text and its tool call aren't
// coordinated, so the fix can't live in the wording — it has to gate the
// real network call itself. First dispatch for a given request (per thread)
// only proposes and costs nothing; the SAME request dispatched again (which
// happens naturally once the customer confirms) is what actually spends a
// credit. Mirrors the pendingBankingThreads pattern below, simpler since
// there's no LangGraph state to resume, just an in-memory offered-once flag.
const pendingResearchOffers = new Map(); // threadId -> Set of offered request signatures

function researchAlreadyOffered(threadId, signature) {
  const offered = pendingResearchOffers.get(threadId);
  if (offered?.has(signature)) {
    offered.delete(signature); // consumed — next identical request spends a credit again if asked
    return true;
  }
  if (!offered) pendingResearchOffers.set(threadId, new Set());
  pendingResearchOffers.get(threadId).add(signature);
  return false;
}

async function runTripResearchFromArgs(args = {}, threadId = 'default') {
  const destination = args.destination || '';
  if (!destination) {
    return { destination: 'unknown', error: 'Could not determine the destination from the conversation.' };
  }
  const signature = `trip:${destination}|${args.duration_days || 10}|${args.month || ''}|${args.year || ''}|${args.origin || 'Helsinki'}`;
  if (!researchAlreadyOffered(threadId, signature)) {
    return { destination, pending: true };
  }
  try {
    const res = await fetch(`${LUCA_URL}/research`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        destination,
        duration_days: args.duration_days || 10,
        travelers: args.travelers || 1,
        month: args.month || '',
        year: args.year || null,
        origin: args.origin || 'Helsinki',
      }),
    });
    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      return { destination, error: `Research service returned ${res.status}: ${errText.slice(0, 200)}` };
    }
    return await res.json();
  } catch (err) {
    return { destination, error: `Could not reach research service: ${err.message}` };
  }
}

async function runPriceResearchFromArgs(args = {}, threadId = 'default') {
  const item = args.item || '';
  if (!item) {
    return { item: 'unknown', error: 'Could not determine what to research from the conversation.' };
  }
  const signature = `price:${item}|${args.category || 'product'}|${args.region || 'Finland'}`;
  if (!researchAlreadyOffered(threadId, signature)) {
    return { item, pending: true };
  }
  try {
    const res = await fetch(`${LUCA_URL}/price-research`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        item,
        category: args.category || 'product',
        region: args.region || 'Finland',
      }),
    });
    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      return { item, error: `Research service returned ${res.status}: ${errText.slice(0, 200)}` };
    }
    return await res.json();
  } catch (err) {
    return { item, error: `Could not reach research service: ${err.message}` };
  }
}

// ── Price research (calls Luca microservice) ─────────────────────────────────
const PRICE_EXTRACT_SYSTEM = `Extract the item/product details from the conversation. Return ONLY valid JSON, no markdown:
{
  "item": "specific product or property description",
  "category": "product",
  "region": "Finland"
}
Rules:
- item: be as specific as possible — include brand, model, size if mentioned. Required.
- category: one of "product", "real_estate", "car". Default "product".
- region: default "Finland" unless a different country or city is mentioned.`;

async function extractPriceParams(conversation) {
  return await llmJson({
    system: PRICE_EXTRACT_SYSTEM,
    messages: conversation,
    temperature: 0.1,
    maxTokens: 150,
  }) || { item: '' };
}

async function runPriceResearch(conversation) {
  const params = await extractPriceParams(conversation);
  if (!params.item) {
    return { item: 'unknown', error: 'Could not determine what to research from the conversation.' };
  }

  try {
    const res = await fetch(`${LUCA_URL}/price-research`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        item: params.item,
        category: params.category || 'product',
        region: params.region || 'Finland',
      }),
    });
    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      return { item: params.item, error: `Research service returned ${res.status}: ${errText.slice(0, 200)}` };
    }
    return await res.json();
  } catch (err) {
    return { item: params.item, error: `Could not reach research service: ${err.message}` };
  }
}

// ── Luca API proxy helpers (banking, investment, daily recap) ─────────────────

async function callLucaApi(path, body = {}, method = 'POST') {
  const opts = { method, headers: { 'Content-Type': 'application/json' } };
  if (method !== 'GET') opts.body = JSON.stringify(body);
  const res = await fetch(`${LUCA_API_URL}${path}`, opts);
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(`Luca API ${res.status}: ${text.slice(0, 300)}`);
  }
  return res.json();
}

async function fetchLucaSpendingSummary() {
  return callLucaApi(
    `/spending-summary?account_id=${encodeURIComponent(LUCA_SPENDING_ACCOUNT_ID)}&period=latest_complete`,
    {},
    'GET'
  );
}

async function fetchPortfolioSummary() {
  return callLucaApi(
    `/portfolio-summary?account_id=${encodeURIComponent(LUCA_SPENDING_ACCOUNT_ID)}`,
    {},
    'GET'
  );
}

async function fetchMarketSnapshot(ticker) {
  return callLucaApi(
    `/market-snapshot?ticker=${encodeURIComponent(ticker)}&account_id=${encodeURIComponent(LUCA_SPENDING_ACCOUNT_ID)}`,
    {},
    'GET'
  );
}

// ── Sofia identity resolution (CSV is the single source of truth) ────────────
// Sofia's name, city, and age must come from Luca's profile.csv, not from a
// hardcoded JS literal — see luca/data/profile.csv (Sofia Mäkinen, Helsinki,
// DOB 1995-03-14). The synthetic JSON's former "U005 Sofia" entry has been
// renamed to remove the collision; this function is what actually supplies
// the real Sofia's identity to the UI and prompts.
function ageFromDob(dob) {
  if (!dob) return null;
  const birth = new Date(dob);
  if (Number.isNaN(birth.getTime())) return null;
  const today = new Date();
  let age = today.getFullYear() - birth.getFullYear();
  const hasHadBirthdayThisYear =
    today.getMonth() > birth.getMonth() ||
    (today.getMonth() === birth.getMonth() && today.getDate() >= birth.getDate());
  if (!hasHadBirthdayThisYear) age -= 1;
  return age;
}

async function fetchLucaProfile() {
  return callLucaApi('/profile', {}, 'GET');
}

async function resolveSofiaIdentity(profile, demoMode, profileId) {
  if (!isSofiaDetailedProfile(profile, demoMode, profileId)) return profile;
  try {
    const csvProfile = await fetchLucaProfile();
    return {
      ...profile,
      fullName: `${csvProfile.first_name} ${csvProfile.last_name}`,
      firstName: csvProfile.first_name,
      city: csvProfile.city,
      age: ageFromDob(csvProfile.date_of_birth),
      savingsGoal: null, // real goals come from Luca's goals.csv, not a static label
    };
  } catch (err) {
    console.warn(`Luca profile unavailable, falling back to synthetic identity: ${err.message}`);
    return profile;
  }
}

async function buildSpendingContext(profile, demoMode, profileId) {
  if (!isSofiaDetailedProfile(profile, demoMode, profileId)) {
    return { source: 'synthetic_profile', summary: null, block: '' };
  }

  try {
    const summary = await fetchLucaSpendingSummary();
    return {
      source: 'luca_csv',
      summary,
      block: buildLucaSpendingContextBlock(summary),
    };
  } catch (err) {
    console.warn(`Luca spending summary unavailable, falling back to synthetic profile data: ${err.message}`);
    return {
      source: 'synthetic_fallback',
      summary: null,
      block: '<luca_spending_context>\nDetailed Sofia bank-data mode was requested, but Luca spending data was unavailable. Use the synthetic profile summary fallback and do not claim exact merchant-level access.\n</luca_spending_context>',
      error: err.message,
    };
  }
}

// Guards against stale-interrupt shadowing: if a thread is already suspended
// at a banking confirmation and a second, different banking request arrives
// on the same threadId, Luca's LangGraph checkpointer silently ignores the
// new message and re-surfaces the OLD pending action — Claude's own reply
// text describes the new request, but the card underneath still shows and
// would execute the old one on "yes". This was found during the Phase 2
// banking port (see plans/nora-phase-2-3-tool-migration_2026-07-07.md) and
// reproduces on the pre-migration code path too. Tracked in-memory only —
// resets on server restart, which is fine for a single-process demo.
const pendingBankingThreads = new Map(); // threadId -> pending_confirmation message text

async function runBanking(messages, threadId) {
  const lastUser = [...messages].reverse().find(m => m.role === 'user');
  if (!lastUser) return { message: '', cards: [] };

  if (pendingBankingThreads.has(threadId)) {
    return {
      message: 'You still have a pending action waiting on your confirmation below — resolve that one first.',
      cards: [{ type: 'banking_confirm', data: { message: pendingBankingThreads.get(threadId), threadId } }],
    };
  }

  try {
    const data = await callLucaApi('/chat', { message: lastUser.content, thread_id: threadId });
    if (data.pending_confirmation) {
      pendingBankingThreads.set(threadId, data.pending_confirmation.message);
      return {
        message: '',
        cards: [{ type: 'banking_confirm', data: { message: data.pending_confirmation.message, threadId } }],
      };
    }
    return { message: data.message || '', cards: [] };
  } catch (err) {
    return { message: `Banking service unavailable: ${err.message}`, cards: [] };
  }
}

// Tool-calling variant: the model picks a `view` directly instead of the
// regex ladder in runInvestment() guessing intent from raw text. Falls back
// to Luca's free-text /chat for reasoning questions ("should I invest in
// NVDA given my savings?") that don't map to a single structured view.
async function runInvestmentFromArgs(args = {}, threadId = 'default', lastUserText = '') {
  const view = args.view || 'general';
  try {
    if (view === 'portfolio') {
      const raw = await fetchPortfolioSummary();
      const data = args.asset_type_filter ? filterPortfolioByAssetType(raw, args.asset_type_filter) : raw;
      if (args.asset_type_filter && !data.positions.length) {
        return { message: `No ${args.asset_type_filter} holdings found. Here are beginner examples instead.`, cards: [{ type: 'etf_overview', data: buildEtfOverview() }] };
      }
      return { message: data.noraSummary || 'Here is the portfolio check-in.', cards: [{ type: 'portfolio_summary', data }] };
    }
    if (view === 'etf_overview') {
      const data = buildEtfOverview();
      return { message: data.noraSummary, cards: [{ type: 'etf_overview', data }] };
    }
    if (view === 'market_snapshot' && args.ticker) {
      const data = await fetchMarketSnapshot(args.ticker);
      return { message: data.noraSummary || 'Here is the market snapshot.', cards: [{ type: 'market_snapshot', data }] };
    }
  } catch (err) {
    console.warn(`Investment view unavailable, falling back to Luca chat: ${err.message}`);
  }

  try {
    const data = await callLucaApi('/chat', { message: lastUserText, thread_id: threadId });
    return { message: cleanInvestmentFallbackText(data.message || ''), cards: [] };
  } catch (err) {
    return { message: `Investment service unavailable: ${err.message}`, cards: [] };
  }
}

function filterPortfolioByAssetType(data = {}, assetType = '') {
  const positions = (data.positions || []).filter(position =>
    String(position.assetType || '').toLowerCase() === assetType.toLowerCase()
  );
  return {
    ...data,
    title: assetType.toLowerCase() === 'etf' ? 'ETF holdings' : data.title,
    marketValue: _sum(positions, 'marketValue'),
    unrealizedGain: _sum(positions, 'unrealizedGain'),
    linkedGoalName: positions.find(p => p.linkedGoalName)?.linkedGoalName || data.linkedGoalName,
    positions,
    noraSummary: positions.length
      ? `You currently have ${positions.length} ETF holding${positions.length === 1 ? '' : 's'} in this demo portfolio.`
      : `No ${assetType} holdings found.`,
  };
}

function _sum(rows = [], key = '') {
  return Math.round(rows.reduce((sum, row) => sum + Number(row[key] || 0), 0) * 100) / 100;
}

function buildEtfOverview() {
  return {
    title: 'Beginner ETF examples',
    noraSummary: 'Here are ETF examples to research, not a buy list. For a first investing habit, I would start with broad diversified funds before single stocks.',
    explanation: 'The beginner shape is broad, low-maintenance, and diversified. The ticker matters less than the idea: many companies, low fees, and money you do not need soon.',
    examples: [
      {
        ticker: 'VWCE.DE',
        name: 'Vanguard FTSE All-World ETF',
        region: 'Global',
        style: 'Broad all-world equity ETF',
        note: 'A common EUR-listed example for global diversification.',
      },
      {
        ticker: 'EXS1.DE',
        name: 'iShares Core DAX UCITS ETF',
        region: 'Germany',
        style: 'Large German companies',
        note: 'More concentrated than a global fund.',
      },
      {
        ticker: 'SPY',
        name: 'SPDR S&P 500 ETF',
        region: 'US',
        style: 'Large US companies',
        note: 'US-focused and usually USD-denominated.',
      },
    ],
    nextStep: 'Pick one ticker to inspect, or keep learning the fund basics first.',
    safetyNote: 'Educational examples only. Nora should connect any fund choice to time horizon, risk comfort, and money needed soon.',
  };
}

function cleanInvestmentFallbackText(message = '') {
  const lines = String(message)
    .split(/\r?\n/)
    .map(line => line.trim())
    .filter(line => {
      if (!line) return false;
      if (/^\|/.test(line)) return false;
      if (/^\|?[-:\s|]+\|?$/.test(line)) return false;
      return true;
    })
    .map(line => line.replace(/\b(goal|inv|loan)_\d+\b/gi, 'the linked goal'));

  return lines
    .slice(0, 8)
    .join('\n')
    .replace(/\bsolid long-term holdings?\b/gi, 'positions to review in context')
    .trim();
}

// The original /api/nora/chat route (deterministic JSON-blob orchestrator)
// was retired here during the Phase 2+3 migration — see
// plans/nora-phase-2-3-tool-migration_2026-07-07.md. It depended on ten
// handler functions (deterministicCapabilitiesReply, deterministicDeferralFollowup,
// deterministicPlanningFollowup, isStarterPlanRequest, buildStarterPlanFromExpenseReview,
// addInvestmentBridgeMention, normalizeExpenseAmountMentions, formatNoraParagraphs,
// runInvestment's regex ladder, and buildAppliedLearningNotice), all deleted
// alongside it since nothing else referenced them — /api/nora/chat-v2's tool-calling
// orchestrator (below) replaces this route entirely and is the only chat path now.
// This route could not be kept side-by-side as a rollback target: it directly
// called those ten functions, and the plan's goal condition required them deleted.
// It was also already non-functional in this environment (the Aalto gateway
// key returns 401), so nothing demo-relevant was given up by retiring it.

// ── Chat v2: native tool-calling orchestrator (Phase 1) ───────────────────────
// Separate route so the existing /api/nora/chat demo path is untouched.
// Body: { messages: [{role, content}], memory: [string], demoMode, profileId }
app.post('/api/nora/chat-v2', async (req, res) => {
  const { messages = [], memory = [], sessionState = {}, demoMode = 'test_profile', profileId = SOFIA_PROFILE_ID } = req.body;
  if (!messages.length) return res.status(400).json({ error: 'messages required' });

  try {
    const rawProfile = getDemoProfile({ demoMode, profileId });
    const profile = await resolveSofiaIdentity(rawProfile, demoMode, profileId);
    const spendingContext = await buildSpendingContext(profile, demoMode, profileId);
    const customerContext = buildCustomerContext(profile, demoMode, spendingContext);
    const threadId = sessionState.threadId || 'default';

    // Anti-loop guard, ported back from the old route (removed along with it
    // in the Phase 2+3 cutover, then restored here after being flagged as a
    // real regression risk — see plans/nora-phase-2-3-tool-migration_2026-07-07.md).
    // Without this, nothing stops the model from re-invoking a tool it already
    // showed a card for earlier in the same conversation.
    const stateLines = [];
    if (sessionState.invokedSoFar?.length) {
      stateLines.push(`Sub-agents already invoked this session: ${sessionState.invokedSoFar.join(', ')}.`);
      stateLines.push(`Do NOT invoke an agent again unless ${profile.firstName} explicitly asks for an update or makes a substantively new request. A rephrasing of the same ask ("find room in my spending" right after "I want to save more") is still the SAME request — answer from what you already showed instead of calling the tool again. Only re-invoke on a real signal: the word "again"/"refresh"/"update", or a genuinely different amount, category, or goal. If unsure, treat it as the same request.`);
    } else {
      stateLines.push('No sub-agents have been invoked yet.');
    }
    if (sessionState.confirmed) {
      stateLines.push(`${profile.firstName} has already CONFIRMED the plan this session. Do NOT invoke "action_approval" again for ANY reason — not for a re-confirmation, not because they said "confirm" again, not because a new card appeared afterward. The confirmation already happened; a second one is a repeat, not a fresh action. Celebrate, check in, or answer follow-ups in plain text instead.`);
    }
    if (sessionState.lastExpenseReview?.monthlyRoom) {
      stateLines.push(`Last displayed spending review room to redirect: EUR ${sessionState.lastExpenseReview.monthlyRoom}/month. If referencing that amount, use exactly this number.`);
      const bridge = sessionState.lastExpenseReview.investmentBridge;
      if (bridge?.savingsAmount || bridge?.futureFundsAmount) {
        stateLines.push(`Last displayed spending path: EUR ${bridge.savingsAmount || 0}/month toward savings and EUR ${bridge.futureFundsAmount || 0}/month as a future fund habit. If the customer asks to build a plan, use this path instead of asking them to pick a profile goal.`);
      }
    }
    if (sessionState.lastGoalPlan?.label) {
      const gp = sessionState.lastGoalPlan;
      stateLines.push(`Last displayed goal plan card: "${gp.label}", target EUR ${gp.targetAmount} by ${gp.deadline}, monthly transfer EUR ${gp.monthlyTransfer}/month. If action_approval or anything else references this plan, it MUST use exactly these numbers — do not recompute or invent different ones.`);
    }
    if (sessionState.educationCount || sessionState.resourceCount) {
      stateLines.push(`Education shown this session: ${Number(sessionState.educationCount || 0)} learning cards and ${Number(sessionState.resourceCount || 0)} resources.`);
      stateLines.push('Use education/resource cards only when they fit the current topic; otherwise use a short optional learning nudge.');
    }
    const stateBlock = `\n\n<session_state>\n${stateLines.join('\n')}\n</session_state>`;

    // Also restores continuity of the active topic across turns, so the
    // model doesn't fall back to the profile's generic default goal once a
    // real one has been established in conversation.
    const activeContextBlock = synthesizeActiveContext(messages, memory, profile);

    const result = await runToolCallingOrchestrator({
      messages,
      customerContext: customerContext + stateBlock + activeContextBlock,
      memory,
      threadId,
      spendingContext,
    });
    res.json(result);
  } catch (err) {
    console.error('Nora chat-v2 error:', err.message, err.cause || '', err.status || '');
    res.status(500).json({ error: err.message });
  }
});

// ── First reply ─────────────────────────────────────────────────────────────
app.post('/api/nora/first-reply', async (req, res) => {
  const { demoMode = 'scripted_emma', profileId, firstReplyMode = 'hardcoded' } = req.body || {};
  const rawProfile = getDemoProfile({ demoMode, profileId });
  const profile = await resolveSofiaIdentity(rawProfile, demoMode, profileId);

  if (firstReplyMode !== 'agent_generated') {
    return res.json({
      message: hardcodedFirstReply(profile),
      suggestedReplies: defaultSuggestedReplies(profile),
      profile,
    });
  }

  try {
    const spendingContext = await buildSpendingContext(profile, demoMode, profileId);
    const customerContext = buildCustomerContext(profile, demoMode, spendingContext);
    const data = await llmJson({
      system: `${NORA_ORCHESTRATOR_SYSTEM}

${customerContext}

You are writing the very first Nora chat message after sign-in.
Rules:
- Mention Nora by name.
- Use ${profile.firstName}'s first name.
- Do not invoke cards or sub-agents.
- Ask at most one question.
- Do not ask for age, income, city, or other bank-known basics.
- Return ONLY valid JSON:
{
  "message": "Opening Nora message.",
  "suggested_replies": ["0-4 short chips"]
}`,
      messages: [{ role: 'user', content: 'Start the session.' }],
      temperature: 0.65,
      maxTokens: 280,
    });

    res.json({
      message: data?.message || hardcodedFirstReply(profile),
      suggestedReplies: defaultSuggestedReplies(profile),
      profile,
    });
  } catch (err) {
    console.error('Nora first reply error:', err.message);
    res.json({
      message: hardcodedFirstReply(profile),
      suggestedReplies: defaultSuggestedReplies(profile),
      profile,
      fallback: true,
    });
  }
});

// ── Curated resource library ────────────────────────────────────────────────
// The static JSON is also served via /data/education-resources.json by
// express.static, but this endpoint guarantees a stable contract.
app.get('/api/resources', (req, res) => {
  res.json({ resources: RESOURCES });
});

app.get('/api/luca/spending-summary', async (req, res) => {
  try {
    const data = await fetchLucaSpendingSummary();
    res.json(data);
  } catch (err) {
    res.status(503).json({ error: err.message });
  }
});

// ── Demo profiles ──────────────────────────────────────────────────────────
app.get('/api/demo-profiles', async (req, res) => {
  // The Sofia entry's picker display must match what resolveSofiaIdentity()
  // shows in chat, so it is resolved here too rather than read straight off
  // the synthetic JSON (which now holds a renamed, distinct persona at the
  // same profileId to avoid a name collision).
  const resolvedProfiles = await Promise.all(
    TEST_PROFILES.map(p => resolveSofiaIdentity(p, 'test_profile', p.userId))
  );
  res.json({
    defaultProfileId: TEST_PROFILES.find(p => p.userId === SOFIA_PROFILE_ID)?.userId || TEST_PROFILES[0]?.userId || null,
    profiles: resolvedProfiles.map(p => ({
      userId: p.userId,
      firstName: p.firstName,
      fullName: p.fullName,
      label: profileLabel(p),
      age: p.age,
      city: p.city,
      savingsGoal: p.savingsGoal,
      riskProfile: p.riskProfile,
      detailedBankData: p.userId === SOFIA_PROFILE_ID,
    })),
  });
});

app.get('/api/demo-profiles/:userId', (req, res) => {
  const profile = TEST_PROFILES.find(p => p.userId === req.params.userId);
  if (!profile) return res.status(404).json({ error: 'profile not found' });
  res.json({ profile });
});

// ── Banking confirmation (proxy to Luca API) ────────────────────────────────
app.post('/api/nora/confirm', async (req, res) => {
  const { threadId, answer } = req.body;
  if (!threadId || !answer) return res.status(400).json({ error: 'threadId and answer required' });

  // Without a tracked pending action, LangGraph treats the resume value as
  // fresh graph input rather than an error — silently confusing behavior.
  // Surface it clearly instead (see the stale-interrupt-shadowing note on
  // pendingBankingThreads / runBanking above).
  if (!pendingBankingThreads.has(threadId)) {
    return res.status(409).json({ error: 'No pending confirmation found for this session — it may have already been resolved.' });
  }

  try {
    const data = await callLucaApi('/confirm', { thread_id: threadId, answer });
    // If the graph pauses again (chained write actions), return another confirm card
    if (data.pending_confirmation) {
      pendingBankingThreads.set(threadId, data.pending_confirmation.message);
      return res.json({
        message: '',
        cards: [{ type: 'banking_confirm', data: { message: data.pending_confirmation.message, threadId } }],
        suggestedReplies: [],
        memoryUpdates: [],
        invokedAgents: ['banking'],
      });
    }
    pendingBankingThreads.delete(threadId);
    res.json({
      message: data.message || '',
      cards: [],
      suggestedReplies: [],
      memoryUpdates: [],
      invokedAgents: ['banking'],
    });
  } catch (err) {
    console.error('[/api/nora/confirm]', err.message);
    res.status(500).json({ error: err.message });
  }
});

// ── Daily recap (proxy to Luca API) ──────────────────────────────────────────
app.get('/api/nora/daily-recap', async (_req, res) => {
  try {
    const data = await callLucaApi('/daily-recap', null, 'GET');
    res.json(data);
  } catch (err) {
    const missing = String(err.message || '').includes('Luca API 404');
    res.status(missing ? 404 : 503).json({
      error: missing ? 'No saved daily recap found' : 'Daily recap unavailable',
    });
  }
});

app.post('/api/nora/run-daily-recap', async (_req, res) => {
  try {
    const data = await callLucaApi('/run-daily-recap', {}, 'POST');
    res.json(data);
  } catch (err) {
    res.status(503).json({ error: 'Daily recap refresh unavailable' });
  }
});

// ── Health / introspection ──────────────────────────────────────────────────
app.get('/api/health', (req, res) => {
  res.json({
    ok: true,
    model: MODEL,
    gateway: process.env.AALTO_BASE_URL || 'https://llm-gateway.k8s.aalto.fi/api/v1',
    hasKey: !!process.env.AALTO_API_KEY,
  });
});

const PORT = process.env.PORT || 3001;
app.listen(PORT, () => {
  console.log(`Nora server → http://localhost:${PORT}`);
  console.log(`  Gateway: ${process.env.AALTO_BASE_URL || 'https://llm-gateway.k8s.aalto.fi/api/v1'}`);
  console.log(`  Model:   ${MODEL}`);
  if (!process.env.AALTO_API_KEY) {
    console.warn('⚠  AALTO_API_KEY not set — Aalto VPN + key required.');
  }
});
