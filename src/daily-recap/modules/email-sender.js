'use strict';

/**
 * email-sender.js
 * Sends the generated HTML report via Microsoft Graph API (sendMail endpoint).
 *
 * Required env vars: USER_EMAIL, REPORT_RECIPIENT_EMAIL
 * Requires the Graph client to have Mail.Send permission.
 */

const { buildGraphClient } = require('../graph-client');
const { getReportHtml } = require('./report-generator');

/**
 * Parses the REPORT_RECIPIENT_EMAIL env var into an array of Graph email objects.
 * @returns {Array<{ emailAddress: { address: string } }>}
 */
function getRecipients() {
  const raw = process.env.REPORT_RECIPIENT_EMAIL || process.env.USER_EMAIL || '';
  return raw
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
    .map((address) => ({ emailAddress: { address } }));
}

/**
 * Sends the daily recap email to all configured recipients.
 *
 * @param {string} [reportDate] - Human-readable date string for the subject line
 * @returns {Promise<void>}
 */
async function sendDailyRecapEmail(reportDate) {
  const client = buildGraphClient();
  const htmlBody = getReportHtml();
  const subject = `Daily Recap — ${reportDate || new Date().toLocaleDateString()}`;
  const recipients = getRecipients();

  if (recipients.length === 0) {
    throw new Error(
      'No recipients configured. Set REPORT_RECIPIENT_EMAIL in your .env file.'
    );
  }

  const message = {
    subject,
    body: {
      contentType: 'HTML',
      content: htmlBody,
    },
    toRecipients: recipients,
  };

  await client
    .api(`/users/${process.env.USER_EMAIL}/sendMail`)
    .post({ message, saveToSentItems: true });

  console.log(`✉️  Daily recap email sent to: ${recipients.map((r) => r.emailAddress.address).join(', ')}`);
}

module.exports = { sendDailyRecapEmail };
