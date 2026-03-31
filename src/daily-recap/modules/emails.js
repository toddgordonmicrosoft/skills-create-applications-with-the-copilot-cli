'use strict';

/**
 * emails.js
 * Identifies customer emails (non-@microsoft.com senders) received in the last
 * 48 hours that have not yet been replied to by any Microsoft employee.
 *
 * Required env vars: USER_EMAIL
 * Requires the Graph client to have Mail.Read permission.
 */

const { buildGraphClient } = require('../graph-client');

const MICROSOFT_DOMAIN = 'microsoft.com';

/**
 * Returns ISO 8601 string for the date/time 48 hours ago.
 * @returns {string}
 */
function get48HoursAgo() {
  const d = new Date();
  d.setHours(d.getHours() - 48);
  return d.toISOString();
}

/**
 * Extracts the domain part from an email address string.
 * @param {string} address
 * @returns {string}
 */
function getDomain(address = '') {
  const parts = address.split('@');
  return parts.length === 2 ? parts[1].toLowerCase() : '';
}

/**
 * Checks whether the given conversation has at least one outbound reply
 * from a Microsoft employee (i.e. sender domain is microsoft.com).
 *
 * @param {object} client - Authenticated Graph client
 * @param {string} userEmail - UPN of the account executive
 * @param {string} conversationId - Graph conversation ID
 * @returns {Promise<boolean>} true if a Microsoft reply exists
 */
async function hasMicrosoftReply(client, userEmail, conversationId) {
  try {
    const response = await client
      .api(`/users/${userEmail}/messages`)
      .query({
        $filter: `conversationId eq '${conversationId}'`,
        $select: 'from,isDraft',
        $top: 25,
      })
      .get();

    return (response.value || []).some((msg) => {
      const senderAddress = msg.from?.emailAddress?.address || '';
      return (
        !msg.isDraft &&
        getDomain(senderAddress) === MICROSOFT_DOMAIN
      );
    });
  } catch {
    // If we cannot fetch the thread, treat it as unanswered to be safe
    return false;
  }
}

/**
 * Returns the number of calendar days between two Date objects.
 * @param {Date} from
 * @param {Date} to
 * @returns {number}
 */
function daysDiff(from, to) {
  return Math.floor((to - from) / (1000 * 60 * 60 * 24));
}

/**
 * Fetches customer emails received in the last 48 hours that have not been
 * replied to by any Microsoft employee.
 *
 * @returns {Promise<Array<{
 *   subject: string,
 *   from: string,
 *   fromAddress: string,
 *   received: string,
 *   receivedDate: Date,
 *   daysWithoutReply: number,
 *   urgent: boolean,
 *   conversationId: string
 * }>>}
 */
async function getUnrepliedCustomerEmails() {
  const client = buildGraphClient();
  const userEmail = process.env.USER_EMAIL;
  const since = get48HoursAgo();

  const response = await client
    .api(`/users/${userEmail}/mailFolders/inbox/messages`)
    .query({
      $filter: `receivedDateTime ge ${since}`,
      $select: 'subject,from,receivedDateTime,conversationId,isRead',
      $orderby: 'receivedDateTime asc',
      $top: 100,
    })
    .get();

  const messages = (response.value || []).filter((msg) => {
    const senderDomain = getDomain(msg.from?.emailAddress?.address || '');
    // Only include messages from external (non-Microsoft) senders
    return senderDomain !== MICROSOFT_DOMAIN && senderDomain !== '';
  });

  const now = new Date();
  const unreplied = [];

  for (const msg of messages) {
    const replied = await hasMicrosoftReply(client, userEmail, msg.conversationId);
    if (!replied) {
      const receivedDate = new Date(msg.receivedDateTime);
      const days = daysDiff(receivedDate, now);
      unreplied.push({
        subject: msg.subject || '(No Subject)',
        from: msg.from?.emailAddress?.name || msg.from?.emailAddress?.address || '',
        fromAddress: msg.from?.emailAddress?.address || '',
        received: receivedDate.toLocaleString(),
        receivedDate,
        daysWithoutReply: days,
        urgent: days >= 1, // flag emails older than 24 hours
        conversationId: msg.conversationId,
      });
    }
  }

  // Sort oldest first
  unreplied.sort((a, b) => a.receivedDate - b.receivedDate);

  return unreplied;
}

module.exports = { getUnrepliedCustomerEmails };
