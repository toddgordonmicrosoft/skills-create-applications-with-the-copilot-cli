'use strict';

/**
 * report-generator.js
 * Renders the daily-recap data into an HTML file using Handlebars templates.
 *
 * Required env vars: (none beyond what callers provide)
 */

const fs = require('fs');
const path = require('path');
const Handlebars = require('handlebars');

const TEMPLATE_PATH = path.join(__dirname, '..', 'public', 'report-template.html');
const OUTPUT_PATH = path.join(__dirname, '..', 'public', 'report.html');

// ── Handlebars helpers ───────────────────────────────────────────────────────

/** Joins an array of attendee strings into a comma-separated string. */
Handlebars.registerHelper('attendeeList', (attendees) =>
  Array.isArray(attendees) ? attendees.join(', ') : ''
);

/** Adds 1 to a zero-based index (for display). */
Handlebars.registerHelper('add', (a, b) => a + b);

/** Greater-than-or-equal comparison. */
Handlebars.registerHelper('gte', (a, b) => a >= b);

/** Equality comparison. */
Handlebars.registerHelper('eq', (a, b) => a === b);

// ── Main export ──────────────────────────────────────────────────────────────

/**
 * Renders the daily recap data into report.html and returns the output file path.
 *
 * @param {{
 *   meetings: object[],
 *   unrepliedEmails: object[],
 *   dynamics: object,
 *   azure: object
 * }} data
 * @returns {string} Absolute path to the generated report.html
 */
function generateReport(data) {
  const templateSource = fs.readFileSync(TEMPLATE_PATH, 'utf8');
  const template = Handlebars.compile(templateSource);

  const now = new Date();
  const html = template({
    ...data,
    userEmail: process.env.USER_EMAIL || 'unknown@microsoft.com',
    reportDate: now.toLocaleDateString(undefined, {
      weekday: 'long',
      year: 'numeric',
      month: 'long',
      day: 'numeric',
    }),
    reportTime: now.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
  });

  fs.writeFileSync(OUTPUT_PATH, html, 'utf8');
  return OUTPUT_PATH;
}

/**
 * Returns the HTML string of the generated report (reads from disk after render).
 * Call generateReport() first.
 * @returns {string}
 */
function getReportHtml() {
  return fs.readFileSync(OUTPUT_PATH, 'utf8');
}

module.exports = { generateReport, getReportHtml, OUTPUT_PATH };
