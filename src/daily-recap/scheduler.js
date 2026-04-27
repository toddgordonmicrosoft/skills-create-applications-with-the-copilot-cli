'use strict';

/**
 * scheduler.js
 * Runs the daily recap generation and email dispatch on a cron schedule.
 * Defaults to 06:30 on weekdays (Mon–Fri), configurable via SCHEDULE_CRON env var.
 *
 * Usage:
 *   node src/daily-recap/scheduler.js
 *
 * Keep this process running (e.g. via systemd, pm2, or a container).
 */

require('dotenv').config();

const cron = require('node-cron');
const { getYesterdayMeetings } = require('./modules/meetings');
const { getUnrepliedCustomerEmails } = require('./modules/emails');
const { getDynamicsOpportunities } = require('./modules/dynamics');
const { getAzureSpend } = require('./modules/azure-spend');
const { generateReport } = require('./modules/report-generator');
const { sendDailyRecapEmail } = require('./modules/email-sender');

// Default: 06:30 every weekday (Mon–Fri)
const schedule = process.env.SCHEDULE_CRON || '30 6 * * 1-5';

/**
 * Runs a data-fetching step and returns its result, printing status to console.
 *
 * @template T
 * @param {string} label
 * @param {() => Promise<T>} fn
 * @param {T} fallback
 * @returns {Promise<T>}
 */
async function safeRun(label, fn, fallback) {
  try {
    console.log(`  ⏳  ${label}…`);
    const result = await fn();
    console.log(`  ✅  ${label} — done`);
    return result;
  } catch (err) {
    console.error(`  ⚠️   ${label} — failed: ${err.message}`);
    return fallback;
  }
}

/**
 * Orchestrates the full daily recap: gather data → render HTML → send email.
 */
async function runDailyRecap() {
  console.log(`\n🌅  [${new Date().toISOString()}]  Daily Recap scheduler triggered\n`);

  const [meetings, unrepliedEmails, dynamics, azure] = await Promise.all([
    safeRun('Fetching yesterday\'s meetings', getYesterdayMeetings, []),
    safeRun('Checking unreplied customer emails', getUnrepliedCustomerEmails, []),
    safeRun('Loading Dynamics 365 opportunities', getDynamicsOpportunities, {
      stale: [],
      newest: [],
      all: [],
      salesReport: {
        pipelineHealth: {
          totalOpen: 0,
          totalEstimatedRevenue: '$0',
          weightedPipelineValue: '$0',
        },
        top5: [],
        risks: [],
        winsThisWeek: [],
        recommendedActions: ['Unable to retrieve Dynamics data — check credentials.'],
      },
    }),
    safeRun('Fetching Azure spend data', getAzureSpend, {
      dailySpend: [],
      predictions: [],
      growing: [],
      shrinking: [],
    }),
  ]);

  console.log('\n📝  Generating HTML report…');
  generateReport({ meetings, unrepliedEmails, dynamics, azure });

  const dateStr = new Date().toLocaleDateString(undefined, {
    weekday: 'long',
    year: 'numeric',
    month: 'long',
    day: 'numeric',
  });

  await safeRun('Sending daily recap email', () => sendDailyRecapEmail(dateStr), null);

  console.log(`\n🎉  [${new Date().toISOString()}]  Daily Recap complete!\n`);
}

// Validate the cron expression before scheduling
if (!cron.validate(schedule)) {
  console.error(`❌  Invalid cron expression: "${schedule}"`);
  console.error('   Check SCHEDULE_CRON in your .env file.');
  process.exit(1);
}

console.log(`📅  Daily Recap scheduler started.`);
console.log(`   Schedule: "${schedule}" (${getScheduleDescription(schedule)})`);
console.log('   Press Ctrl+C to stop.\n');

cron.schedule(schedule, runDailyRecap, {
  scheduled: true,
  timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
});

/**
 * Returns a human-readable description of a cron expression.
 * @param {string} expr
 * @returns {string}
 */
function getScheduleDescription(expr) {
  const parts = expr.split(' ');
  if (parts.length >= 5) {
    const [minute, hour, , , dow] = parts;
    const days =
      dow === '1-5'
        ? 'weekdays'
        : dow === '*'
        ? 'every day'
        : `day(s) ${dow}`;
    return `${hour}:${minute.padStart(2, '0')} ${days}`;
  }
  return expr;
}
