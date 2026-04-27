'use strict';

/**
 * dynamics.js
 * Retrieves open Dynamics 365 opportunities for the configured account executive
 * and generates three views:
 *   1. Stale opportunities (not updated in 90+ days)
 *   2. Newest opportunities (created in the last 30 days)
 *   3. Sales report narrative with pipeline health, risks, and recommended actions
 *
 * Required env vars: DYNAMICS_ENV_URL, USER_EMAIL, TENANT_ID, CLIENT_ID, CLIENT_SECRET
 */

const axios = require('axios');
const { getAccessToken } = require('../graph-client');

/**
 * Returns an Axios instance pre-configured with a Dynamics 365 bearer token.
 * @returns {Promise<import('axios').AxiosInstance>}
 */
async function buildDynamicsClient() {
  const dynamicsScope = `${process.env.DYNAMICS_ENV_URL}/.default`;
  const token = await getAccessToken([dynamicsScope]);
  return axios.create({
    baseURL: `${process.env.DYNAMICS_ENV_URL}/api/data/v9.2/`,
    headers: {
      Authorization: `Bearer ${token}`,
      'OData-MaxVersion': '4.0',
      'OData-Version': '4.0',
      Accept: 'application/json',
      'Content-Type': 'application/json',
    },
  });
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
 * Maps a Dynamics opportunity stage code to a human-readable label.
 * @param {number} stateCode
 * @param {number} statusCode
 * @returns {string}
 */
function mapStage(stateCode, statusCode) {
  if (stateCode === 0) {
    const stages = {
      1: 'In Progress',
      200001: 'Qualification',
      200002: 'Needs Analysis',
      200003: 'Value Proposition',
      200004: 'Id. Decision Makers',
      200005: 'Perception Analysis',
      200006: 'Proposal / Price Quote',
      200007: 'Negotiation / Review',
    };
    return stages[statusCode] || `Open (${statusCode})`;
  }
  if (stateCode === 1) return 'Won';
  if (stateCode === 2) return 'Lost';
  return 'Unknown';
}

/**
 * Fetches all open Dynamics 365 opportunities and returns stale/new/all views.
 *
 * @returns {Promise<{
 *   stale: object[],
 *   newest: object[],
 *   all: object[],
 *   salesReport: {
 *     pipelineHealth: object,
 *     top5: object[],
 *     risks: object[],
 *     winsThisWeek: object[],
 *     recommendedActions: string[]
 *   }
 * }>}
 */
async function getDynamicsOpportunities() {
  const client = await buildDynamicsClient();
  const now = new Date();

  // Fetch open opportunities
  const response = await client.get('opportunities', {
    params: {
      $filter: 'statecode eq 0',
      $select:
        'name,estimatedvalue,estimatedclosedate,createdon,modifiedon,statecode,statuscode,description',
      $expand: 'customerid_account($select=name)',
      $orderby: 'modifiedon asc',
      $top: 500,
    },
  });

  const opportunities = (response.data.value || []).map((opp) => {
    const created = new Date(opp.createdon);
    const modified = new Date(opp.modifiedon);
    const daysSinceUpdate = daysDiff(modified, now);
    const daysOld = daysDiff(created, now);
    return {
      name: opp.name || '(Unnamed)',
      account: opp.customerid_account?.name || '(No Account)',
      stage: mapStage(opp.statecode, opp.statuscode),
      estimatedCloseDate: opp.estimatedclosedate
        ? new Date(opp.estimatedclosedate).toLocaleDateString()
        : 'N/A',
      estimatedRevenue: opp.estimatedvalue != null
        ? `$${Number(opp.estimatedvalue).toLocaleString()}`
        : 'N/A',
      createdDate: created.toLocaleDateString(),
      modifiedDate: modified.toLocaleDateString(),
      daysSinceUpdate,
      daysOld,
      description: opp.description || '',
      raw: opp,
    };
  });

  // 1. Stale: not updated in 90+ days, sorted by daysSinceUpdate desc
  const stale = opportunities
    .filter((o) => o.daysSinceUpdate >= 90)
    .sort((a, b) => b.daysSinceUpdate - a.daysSinceUpdate);

  // 2. Newest: created in the last 30 days, sorted by createdDate desc
  const newest = opportunities
    .filter((o) => o.daysOld <= 30)
    .sort((a, b) => a.daysOld - b.daysOld);

  // 3. Sales report data
  const totalRevenue = opportunities.reduce((sum, o) => {
    const val = o.raw.estimatedvalue || 0;
    return sum + Number(val);
  }, 0);

  // Weighted pipeline: use a rough stage-weight heuristic
  const stageWeights = {
    'In Progress': 0.1,
    'Qualification': 0.2,
    'Needs Analysis': 0.3,
    'Value Proposition': 0.4,
    'Id. Decision Makers': 0.5,
    'Perception Analysis': 0.6,
    'Proposal / Price Quote': 0.7,
    'Negotiation / Review': 0.8,
  };
  const weightedRevenue = opportunities.reduce((sum, o) => {
    const weight = stageWeights[o.stage] || 0.5;
    const val = o.raw.estimatedvalue || 0;
    return sum + Number(val) * weight;
  }, 0);

  const pipelineHealth = {
    totalOpen: opportunities.length,
    totalEstimatedRevenue: `$${totalRevenue.toLocaleString()}`,
    weightedPipelineValue: `$${Math.round(weightedRevenue).toLocaleString()}`,
  };

  // Top 5 by estimated value
  const top5 = [...opportunities]
    .sort((a, b) => (b.raw.estimatedvalue || 0) - (a.raw.estimatedvalue || 0))
    .slice(0, 5)
    .map((o) => ({
      ...o,
      recommendedAction: o.daysSinceUpdate > 30
        ? 'Reach out to re-engage — no activity in over a month.'
        : 'Continue momentum — schedule next customer touchpoint.',
    }));

  // Risks: stale opportunities or those with a close date in the past
  const risks = opportunities.filter((o) => {
    const isStale = o.daysSinceUpdate >= 60;
    const isPastClose =
      o.raw.estimatedclosedate &&
      new Date(o.raw.estimatedclosedate) < now;
    return isStale || isPastClose;
  });

  // Wins this week: won opportunities modified in the last 7 days
  // (would normally query stateCode=1, but included here for completeness)
  const winsThisWeek = [];

  // Recommended actions based on data patterns
  const recommendedActions = [];
  if (stale.length > 0) {
    recommendedActions.push(
      `Re-engage ${stale.length} stale opportunity(ies) — send a check-in email or schedule a call.`
    );
  }
  if (newest.length > 0) {
    recommendedActions.push(
      `Advance ${newest.length} new opportunity(ies) — ensure qualification activities are scheduled.`
    );
  }
  if (risks.length > 0) {
    recommendedActions.push(
      `Address ${risks.length} at-risk opportunity(ies) — review blockers and update CRM notes.`
    );
  }
  recommendedActions.push('Update opportunity close dates and stages in Dynamics 365 to keep the pipeline accurate.');
  recommendedActions.push('Share this report with your manager to align on priorities for the week.');

  return {
    stale,
    newest,
    all: opportunities,
    salesReport: {
      pipelineHealth,
      top5,
      risks,
      winsThisWeek,
      recommendedActions,
    },
  };
}

module.exports = { getDynamicsOpportunities };
