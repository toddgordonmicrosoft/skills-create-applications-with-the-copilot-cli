'use strict';

/**
 * graph-client.js
 * Builds an authenticated Microsoft Graph client using app-only (client credentials) flow.
 * Required env vars: TENANT_ID, CLIENT_ID, CLIENT_SECRET
 */

const { Client } = require('@microsoft/microsoft-graph-client');
const { ClientSecretCredential } = require('@azure/identity');

/**
 * Returns an access token for the given scopes using the app registration
 * credentials defined in the environment.
 *
 * @param {string[]} scopes - OAuth scopes to request (e.g. ['https://graph.microsoft.com/.default'])
 * @returns {Promise<string>} Access token string
 */
async function getAccessToken(scopes = ['https://graph.microsoft.com/.default']) {
  const credential = new ClientSecretCredential(
    process.env.TENANT_ID,
    process.env.CLIENT_ID,
    process.env.CLIENT_SECRET
  );
  const tokenResponse = await credential.getToken(scopes);
  return tokenResponse.token;
}

/**
 * Builds and returns a pre-authenticated Microsoft Graph client.
 *
 * @returns {Client} Authenticated Graph client instance
 */
function buildGraphClient() {
  return Client.initWithMiddleware({
    authProvider: {
      getAccessToken: () => getAccessToken(),
    },
  });
}

module.exports = { buildGraphClient, getAccessToken };
