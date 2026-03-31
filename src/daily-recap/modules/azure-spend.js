'use strict';

/**
 * azure-spend.js
 * Fetches Azure cost data from the Azure Cost Management REST API for each
 * configured subscription, then computes:
 *   - Yesterday's daily spend per customer
 *   - Month-to-date, quarter-to-date, and year-to-date spend
 *   - Predicted month-end, quarter-end, and year-end spend (linear regression)
 *   - Significant week-over-week spend changes (>20% growth or decline)
 *
 * Required env vars: AZURE_SUBSCRIPTION_IDS, TENANT_ID, CLIENT_ID, CLIENT_SECRET
 */

const axios = require('axios');
const { getAccessToken } = require('../graph-client');

const COST_MGMT_SCOPE = 'https://management.azure.com/.default';
const COST_MGMT_BASE = 'https://management.azure.com';
const API_VERSION = '2023-11-01';

/**
 * Builds an Axios instance with an Azure Resource Manager bearer token.
 * @returns {Promise<import('axios').AxiosInstance>}
 */
async function buildAzureClient() {
  const token = await getAccessToken([COST_MGMT_SCOPE]);
  return axios.create({
    baseURL: COST_MGMT_BASE,
    headers: { Authorization: `Bearer ${token}` },
  });
}

/**
 * Formats a Date object as YYYY-MM-DD.
 * @param {Date} date
 * @returns {string}
 */
function toDateString(date) {
  return date.toISOString().slice(0, 10);
}

/**
 * Queries the Azure Cost Management API for daily granularity costs over a date range.
 *
 * @param {import('axios').AxiosInstance} client
 * @param {string} subscriptionId
 * @param {string} from - YYYY-MM-DD
 * @param {string} to   - YYYY-MM-DD
 * @returns {Promise<Array<{ date: string, cost: number, currency: string }>>}
 */
async function queryDailyCosts(client, subscriptionId, from, to) {
  const url = `/subscriptions/${subscriptionId}/providers/Microsoft.CostManagement/query?api-version=${API_VERSION}`;
  const body = {
    type: 'ActualCost',
    timeframe: 'Custom',
    timePeriod: { from, to },
    dataset: {
      granularity: 'Daily',
      aggregation: {
        totalCost: { name: 'Cost', function: 'Sum' },
      },
    },
  };

  const response = await client.post(url, body);
  const columns = (response.data.properties?.columns || []).map((c) =>
    c.name.toLowerCase()
  );
  const rows = response.data.properties?.rows || [];

  return rows.map((row) => {
    const dateIdx = columns.indexOf('usagedate');
    const costIdx = columns.indexOf('cost');
    const currencyIdx = columns.indexOf('currency');
    const dateRaw = String(row[dateIdx] || '');
    // UsageDate is returned as YYYYMMDD integer
    const date =
      dateRaw.length === 8
        ? `${dateRaw.slice(0, 4)}-${dateRaw.slice(4, 6)}-${dateRaw.slice(6, 8)}`
        : dateRaw;
    return {
      date,
      cost: Number(row[costIdx] || 0),
      currency: row[currencyIdx] || 'USD',
    };
  });
}

/**
 * Performs simple linear regression on an array of (x, y) pairs.
 * Returns a function f(x) = slope * x + intercept.
 *
 * @param {Array<[number, number]>} points
 * @returns {(x: number) => number}
 */
function linearRegression(points) {
  const n = points.length;
  if (n === 0) return () => 0;
  const sumX = points.reduce((s, [x]) => s + x, 0);
  const sumY = points.reduce((s, [, y]) => s + y, 0);
  const sumXY = points.reduce((s, [x, y]) => s + x * y, 0);
  const sumX2 = points.reduce((s, [x]) => s + x * x, 0);
  const denom = n * sumX2 - sumX * sumX;
  if (denom === 0) {
    const avg = sumY / n;
    return () => avg;
  }
  const slope = (n * sumXY - sumX * sumY) / denom;
  const intercept = (sumY - slope * sumX) / n;
  return (x) => slope * x + intercept;
}

/**
 * Predicts total spend for the remainder of a period using linear regression
 * on historical daily costs.
 *
 * @param {Array<{ date: string, cost: number }>} history - Sorted ascending by date
 * @param {Date} periodEnd - End date of the period to predict
 * @returns {number} Predicted total spend for the full period (history + forecast)
 */
function predictTotalSpend(history, periodEnd) {
  if (history.length === 0) return 0;
  const points = history.map((d, i) => [i, d.cost]);
  const predict = linearRegression(points);
  const today = new Date();
  const remainingDays = Math.max(
    0,
    Math.ceil((periodEnd - today) / (1000 * 60 * 60 * 24))
  );
  const historicalTotal = history.reduce((s, d) => s + d.cost, 0);
  let forecastTotal = 0;
  for (let i = 0; i < remainingDays; i++) {
    forecastTotal += Math.max(0, predict(history.length + i));
  }
  return historicalTotal + forecastTotal;
}

/**
 * Retrieves a subscription's display name from the Azure management API.
 * Falls back to the subscription ID if the call fails.
 *
 * @param {import('axios').AxiosInstance} client
 * @param {string} subscriptionId
 * @returns {Promise<string>}
 */
async function getSubscriptionName(client, subscriptionId) {
  try {
    const r = await client.get(
      `/subscriptions/${subscriptionId}?api-version=2022-12-01`
    );
    return r.data.displayName || subscriptionId;
  } catch {
    return subscriptionId;
  }
}

/**
 * Computes the average daily cost for an array of cost records.
 * @param {Array<{ cost: number }>} records
 * @returns {number}
 */
function avgDailyCost(records) {
  if (!records.length) return 0;
  return records.reduce((s, r) => s + r.cost, 0) / records.length;
}

/**
 * Main function — fetches Azure spend data for all configured subscriptions.
 *
 * @returns {Promise<{
 *   dailySpend: object[],
 *   predictions: object[],
 *   growing: object[],
 *   shrinking: object[]
 * }>}
 */
async function getAzureSpend() {
  const client = await buildAzureClient();
  const subscriptionIds = (process.env.AZURE_SUBSCRIPTION_IDS || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);

  const now = new Date();
  const yesterday = new Date(now);
  yesterday.setDate(yesterday.getDate() - 1);

  // Date range helpers
  const startOfMonth = new Date(now.getFullYear(), now.getMonth(), 1);
  const startOfQuarter = new Date(
    now.getFullYear(),
    Math.floor(now.getMonth() / 3) * 3,
    1
  );
  const startOfYear = new Date(now.getFullYear(), 0, 1);
  const endOfMonth = new Date(now.getFullYear(), now.getMonth() + 1, 0);
  const endOfQuarter = new Date(
    now.getFullYear(),
    Math.floor(now.getMonth() / 3) * 3 + 3,
    0
  );
  const endOfYear = new Date(now.getFullYear(), 11, 31);
  const ninetyDaysAgo = new Date(now);
  ninetyDaysAgo.setDate(ninetyDaysAgo.getDate() - 90);
  const sevenDaysAgo = new Date(now);
  sevenDaysAgo.setDate(sevenDaysAgo.getDate() - 7);

  const dailySpend = [];
  const predictions = [];
  const growing = [];
  const shrinking = [];

  for (const subId of subscriptionIds) {
    const customerName = await getSubscriptionName(client, subId);

    // Fetch 90-day history for regression and WoW analysis
    const history = await queryDailyCosts(
      client,
      subId,
      toDateString(ninetyDaysAgo),
      toDateString(yesterday)
    );

    // Yesterday's spend
    const yesterdayStr = toDateString(yesterday);
    const yesterdayRecord = history.find((d) => d.date === yesterdayStr);
    const yesterdayCost = yesterdayRecord ? yesterdayRecord.cost : 0;

    // MTD spend
    const mtdRecords = history.filter((d) => d.date >= toDateString(startOfMonth));
    const mtdCost = mtdRecords.reduce((s, d) => s + d.cost, 0);

    // Predicted spends
    const predictedMonthEnd = predictTotalSpend(mtdRecords, endOfMonth);
    const qtdRecords = history.filter((d) => d.date >= toDateString(startOfQuarter));
    const predictedQuarterEnd = predictTotalSpend(qtdRecords, endOfQuarter);
    const ytdRecords = history.filter((d) => d.date >= toDateString(startOfYear));
    const predictedYearEnd = predictTotalSpend(ytdRecords, endOfYear);

    // Trend: slope of last 30 days
    const last30 = history.slice(-30);
    const trendFn = linearRegression(last30.map((d, i) => [i, d.cost]));
    const trendDelta = trendFn(last30.length) - trendFn(0);
    const trendLabel =
      trendDelta > 0.5
        ? '📈 Growing'
        : trendDelta < -0.5
        ? '📉 Declining'
        : '➡️ Stable';

    dailySpend.push({
      customer: customerName,
      subscriptionId: subId,
      yesterdaySpend: `$${yesterdayCost.toFixed(2)}`,
      mtdSpend: `$${mtdCost.toFixed(2)}`,
    });

    predictions.push({
      customer: customerName,
      subscriptionId: subId,
      predictedMonthEnd: `$${predictedMonthEnd.toFixed(0)}`,
      predictedQuarterEnd: `$${predictedQuarterEnd.toFixed(0)}`,
      predictedYearEnd: `$${predictedYearEnd.toFixed(0)}`,
      trend: trendLabel,
      confidence: last30.length >= 14 ? 'High' : 'Low (insufficient data)',
    });

    // Week-over-week change analysis
    const lastWeekRecords = history.filter(
      (d) => d.date >= toDateString(sevenDaysAgo) && d.date < toDateString(yesterday)
    );
    const priorWeekStart = new Date(sevenDaysAgo);
    priorWeekStart.setDate(priorWeekStart.getDate() - 7);
    const priorWeekRecords = history.filter(
      (d) =>
        d.date >= toDateString(priorWeekStart) &&
        d.date < toDateString(sevenDaysAgo)
    );

    const thisWeekAvg = avgDailyCost(lastWeekRecords);
    const lastWeekAvg = avgDailyCost(priorWeekRecords);

    if (lastWeekAvg > 0) {
      const pctChange = ((thisWeekAvg - lastWeekAvg) / lastWeekAvg) * 100;
      if (pctChange > 20) {
        growing.push({
          customer: customerName,
          service: 'All Services',
          lastWeekAvg: `$${lastWeekAvg.toFixed(2)}`,
          thisWeekAvg: `$${thisWeekAvg.toFixed(2)}`,
          pctChange: `+${pctChange.toFixed(1)}%`,
          likelyCause: 'Increased resource usage or new deployments — review Azure Advisor.',
        });
      } else if (pctChange < -20) {
        shrinking.push({
          customer: customerName,
          service: 'All Services',
          lastWeekAvg: `$${lastWeekAvg.toFixed(2)}`,
          thisWeekAvg: `$${thisWeekAvg.toFixed(2)}`,
          pctChange: `${pctChange.toFixed(1)}%`,
          possibleReason: 'Resource scale-down, deletion, or reduced workload.',
        });
      }
    }
  }

  // Sort daily spend by yesterday's cost descending
  dailySpend.sort(
    (a, b) =>
      parseFloat(b.yesterdaySpend.replace(/[$,]/g, '')) -
      parseFloat(a.yesterdaySpend.replace(/[$,]/g, ''))
  );

  return { dailySpend, predictions, growing, shrinking };
}

module.exports = { getAzureSpend };
