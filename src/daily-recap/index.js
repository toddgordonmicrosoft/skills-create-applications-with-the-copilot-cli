'use strict';

/**
 * index.js
 * Main entry point for the Daily Recap Agent.
 *
 * Orchestrates data gathering from:
 *  - Microsoft Graph (calendar, email, Teams)
 *  - Dynamics 365 CRM
 *  - Azure Cost Management
 *
 * Then renders the HTML report, optionally opens it in the browser,
 * and optionally sends it via email.
 *
 * Usage:
 *   node src/daily-recap/index.js              # generate & open report
 *   node src/daily-recap/index.js --email      # generate, open, and send email
 *   node src/daily-recap/index.js --no-open    # generate only (no browser)
 */

require('dotenv').config();

const { getYesterdayMeetings } = require('./modules/meetings');
const { getUnrepliedCustomerEmails } = require('./modules/emails');
const { getDynamicsOpportunities } = require('./modules/dynamics');
const { getAzureSpend } = require('./modules/azure-spend');
const { generateReport, OUTPUT_PATH } = require('./modules/report-generator');
const { sendDailyRecapEmail } = require('./modules/email-sender');

const args = process.argv.slice(2);
const shouldEmail = args.includes('--email');
const shouldOpen = !args.includes('--no-open');

/**
 * Runs a data-fetching step and returns its result, printing status to console.
 * Falls back to a default value on error so other sections still render.
 *
 * @template T
 * @param {string} label - Human-readable step name
 * @param {() => Promise<T>} fn - Async data-fetching function
 * @param {T} fallback - Value to use if fn throws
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

async function main() {
  console.log('\n🌅  Daily Recap Agent starting…\n');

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
  const reportPath = generateReport({ meetings, unrepliedEmails, dynamics, azure });
  console.log(`✅  Report written to: ${reportPath}`);

  if (shouldOpen) {
    try {
      const { default: open } = await import('open');
      await open(reportPath);
      console.log('🌐  Report opened in default browser.');
    } catch {
      console.log(`🌐  Open report manually: file://${reportPath}`);
    }
  }

  if (shouldEmail) {
    console.log('\n✉️   Sending daily recap email…');
    const dateStr = new Date().toLocaleDateString(undefined, {
      weekday: 'long',
      year: 'numeric',
      month: 'long',
      day: 'numeric',
    });
    await safeRun('Sending email', () => sendDailyRecapEmail(dateStr), null);
  }

  console.log('\n🎉  Daily Recap complete!\n');
}

main().catch((err) => {
  console.error('\n❌  Fatal error:', err);
  process.exit(1);
});
