'use strict';

/**
 * meetings.js
 * Fetches yesterday's calendar events from Microsoft Graph and extracts
 * meeting summaries, insights, and follow-up to-dos.
 *
 * Required env vars: USER_EMAIL
 * Requires the Graph client to have Calendars.Read permission.
 */

const { buildGraphClient } = require('../graph-client');

/**
 * Returns ISO 8601 date-time strings for the start and end of yesterday.
 * @returns {{ start: string, end: string }}
 */
function getYesterdayRange() {
  const now = new Date();
  const start = new Date(now);
  start.setDate(start.getDate() - 1);
  start.setHours(0, 0, 0, 0);
  const end = new Date(start);
  end.setHours(23, 59, 59, 999);
  return { start: start.toISOString(), end: end.toISOString() };
}

/**
 * Formats a duration in minutes as a human-readable string (e.g. "1h 30m").
 * @param {number} minutes
 * @returns {string}
 */
function formatDuration(minutes) {
  if (minutes < 60) return `${minutes}m`;
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  return m ? `${h}h ${m}m` : `${h}h`;
}

/**
 * Extracts a plain-text body from an event body object (HTML or text).
 * @param {{ contentType: string, content: string }} body
 * @returns {string}
 */
function extractBody(body) {
  if (!body || !body.content) return '';
  if (body.contentType === 'html') {
    // Strip HTML tags for a rough plain-text version
    return body.content.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
  }
  return body.content.trim();
}

/**
 * Derives a short list of inferred to-dos from the meeting body text.
 * Looks for common action-item markers such as "action:", "follow up", "TODO", etc.
 * @param {string} bodyText
 * @returns {string[]}
 */
function inferTodos(bodyText) {
  const todos = [];
  const lines = bodyText.split(/[\n.]+/);
  const actionPattern = /\b(action|follow.?up|todo|next step|follow through|will|assign|send|schedule|confirm|review|update|check)\b/i;
  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed.length > 10 && actionPattern.test(trimmed)) {
      todos.push(trimmed.length > 120 ? trimmed.slice(0, 117) + '...' : trimmed);
    }
  }
  return todos.slice(0, 5); // cap at 5 items per meeting
}

/**
 * Fetches and formats all meetings that occurred yesterday for the configured user.
 *
 * @returns {Promise<Array<{
 *   title: string,
 *   start: string,
 *   end: string,
 *   duration: string,
 *   attendees: string[],
 *   summary: string,
 *   insights: string,
 *   todos: string[]
 * }>>}
 */
async function getYesterdayMeetings() {
  const client = buildGraphClient();
  const { start, end } = getYesterdayRange();
  const userEmail = process.env.USER_EMAIL;

  const response = await client
    .api(`/users/${userEmail}/calendarView`)
    .query({
      startDateTime: start,
      endDateTime: end,
      $select: 'subject,start,end,attendees,body,organizer',
      $orderby: 'start/dateTime asc',
      $top: 50,
    })
    .get();

  const events = (response.value || []).filter(
    (e) => !e.isCancelled
  );

  return events.map((event) => {
    const startDate = new Date(event.start.dateTime + 'Z');
    const endDate = new Date(event.end.dateTime + 'Z');
    const durationMinutes = Math.round((endDate - startDate) / 60000);
    const bodyText = extractBody(event.body);

    const attendees = (event.attendees || [])
      .map((a) => a.emailAddress?.name || a.emailAddress?.address || '')
      .filter(Boolean);

    return {
      title: event.subject || '(No Title)',
      start: startDate.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
      end: endDate.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
      duration: formatDuration(durationMinutes),
      attendees,
      summary: bodyText ? bodyText.slice(0, 300) : 'No description available.',
      insights: bodyText ? bodyText.slice(0, 500) : 'No additional notes.',
      todos: inferTodos(bodyText),
    };
  });
}

module.exports = { getYesterdayMeetings };
