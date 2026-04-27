'use strict';

/**
 * dynamics-mcp-server.js
 * Model Context Protocol (MCP) server that exposes Dynamics 365 Web API
 * operations as tools consumable by GitHub Copilot CLI and other MCP clients.
 *
 * The server runs over stdio (JSON-RPC 2.0) — Copilot CLI starts it as a
 * child process via the configuration in .copilot/mcp.json.
 *
 * Exposed tools:
 *   - dynamics_list_opportunities   List open opportunities with optional filters
 *   - dynamics_get_opportunity      Get full details for a specific opportunity
 *   - dynamics_update_opportunity   Update fields on an existing opportunity
 *   - dynamics_list_accounts        List CRM accounts
 *   - dynamics_list_contacts        List contacts, optionally filtered by account
 *   - dynamics_get_activity_history Get activity history for an opportunity
 *   - dynamics_create_note          Add a note (annotation) to an opportunity
 *
 * Required env vars (inherited from Copilot CLI via .copilot/mcp.json):
 *   TENANT_ID, CLIENT_ID, CLIENT_SECRET, DYNAMICS_ENV_URL
 *
 * Usage (direct):
 *   node src/daily-recap/mcp-server/dynamics-mcp-server.js
 *
 * Usage (via Copilot CLI):
 *   copilot --allow-all
 *   /mcp show          # verify the server appears
 *   Ask: "List my stale Dynamics opportunities"
 */

require('dotenv').config();

const { McpServer } = require('@modelcontextprotocol/sdk/server/mcp.js');
const { StdioServerTransport } = require('@modelcontextprotocol/sdk/server/stdio.js');
const { z } = require('zod');
const axios = require('axios');
const { ClientSecretCredential } = require('@azure/identity');

// ── Auth helper ───────────────────────────────────────────────────────────────

/**
 * Returns a valid bearer token for the Dynamics 365 environment.
 * @returns {Promise<string>}
 */
async function getDynamicsToken() {
  const credential = new ClientSecretCredential(
    process.env.TENANT_ID,
    process.env.CLIENT_ID,
    process.env.CLIENT_SECRET
  );
  const scope = `${process.env.DYNAMICS_ENV_URL}/.default`;
  const { token } = await credential.getToken([scope]);
  return token;
}

/**
 * Creates a pre-authenticated Axios instance for the Dynamics 365 Web API.
 * @returns {Promise<import('axios').AxiosInstance>}
 */
async function buildClient() {
  const token = await getDynamicsToken();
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

// ── Stage mapper ──────────────────────────────────────────────────────────────

/**
 * Sanitizes a user-supplied search string for safe use in an OData `contains()` filter.
 * Allows only letters, digits, spaces, hyphens, underscores, and dots.
 * Single quotes are escaped. Any other characters are removed.
 *
 * @param {string} input
 * @returns {string} Safe string ready for embedding in OData filter
 */
function sanitizeODataString(input) {
  // Escape OData single-quote delimiter first, then strip all
  // characters outside the safe allowlist to prevent filter injection.
  return input
    .replace(/'/g, "''")                         // escape existing single quotes
    .replace(/[^\w\s.@-]/g, '');                 // strip everything else
}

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

// ── MCP server setup ──────────────────────────────────────────────────────────

const server = new McpServer({
  name: 'dynamics365',
  version: '1.0.0',
});

// ─────────────────────────────────────────────────────────────────────────────
// Tool: dynamics_list_opportunities
// ─────────────────────────────────────────────────────────────────────────────
server.tool(
  'dynamics_list_opportunities',
  'List Dynamics 365 open opportunities. Filter by stale (90+ days), newest (30 days), or fetch all. Returns name, account, stage, estimated value, close date, and last modified.',
  {
    filter: z
      .enum(['all', 'stale', 'newest'])
      .optional()
      .default('all')
      .describe("'all' returns every open opportunity; 'stale' returns those not updated in 90+ days; 'newest' returns those created in the last 30 days."),
    top: z
      .number()
      .int()
      .min(1)
      .max(200)
      .optional()
      .default(50)
      .describe('Maximum number of records to return (1–200, default 50).'),
  },
  async ({ filter, top }) => {
    const client = await buildClient();
    const now = new Date();

    const response = await client.get('opportunities', {
      params: {
        $filter: 'statecode eq 0',
        $select:
          'name,estimatedvalue,estimatedclosedate,createdon,modifiedon,statecode,statuscode',
        $expand: 'customerid_account($select=name)',
        $orderby: 'modifiedon asc',
        $top: 200,
      },
    });

    let opportunities = (response.data.value || []).map((opp) => {
      const created = new Date(opp.createdon);
      const modified = new Date(opp.modifiedon);
      const daysSinceUpdate = Math.floor((now - modified) / 86400000);
      const daysOld = Math.floor((now - created) / 86400000);
      return {
        id: opp.opportunityid,
        name: opp.name || '(Unnamed)',
        account: opp.customerid_account?.name || '(No Account)',
        stage: mapStage(opp.statecode, opp.statuscode),
        estimatedRevenue:
          opp.estimatedvalue != null
            ? `$${Number(opp.estimatedvalue).toLocaleString()}`
            : 'N/A',
        estimatedCloseDate: opp.estimatedclosedate
          ? new Date(opp.estimatedclosedate).toLocaleDateString()
          : 'N/A',
        lastModified: modified.toLocaleDateString(),
        createdDate: created.toLocaleDateString(),
        daysSinceUpdate,
        daysOld,
      };
    });

    if (filter === 'stale') {
      opportunities = opportunities
        .filter((o) => o.daysSinceUpdate >= 90)
        .sort((a, b) => b.daysSinceUpdate - a.daysSinceUpdate);
    } else if (filter === 'newest') {
      opportunities = opportunities
        .filter((o) => o.daysOld <= 30)
        .sort((a, b) => a.daysOld - b.daysOld);
    }

    opportunities = opportunities.slice(0, top);

    const summary =
      filter === 'stale'
        ? `Found ${opportunities.length} stale opportunit${opportunities.length === 1 ? 'y' : 'ies'} (not updated in 90+ days).`
        : filter === 'newest'
        ? `Found ${opportunities.length} new opportunit${opportunities.length === 1 ? 'y' : 'ies'} (created in the last 30 days).`
        : `Found ${opportunities.length} open opportunit${opportunities.length === 1 ? 'y' : 'ies'}.`;

    return {
      content: [
        {
          type: 'text',
          text: JSON.stringify({ summary, opportunities }, null, 2),
        },
      ],
    };
  }
);

// ─────────────────────────────────────────────────────────────────────────────
// Tool: dynamics_get_opportunity
// ─────────────────────────────────────────────────────────────────────────────
server.tool(
  'dynamics_get_opportunity',
  'Get full details for a specific Dynamics 365 opportunity by its ID, including description, contact, estimated revenue, and stage.',
  {
    opportunityId: z
      .string()
      .uuid()
      .describe('The GUID of the opportunity record (opportunityid field).'),
  },
  async ({ opportunityId }) => {
    const client = await buildClient();
    const response = await client.get(`opportunities(${opportunityId})`, {
      params: {
        $select:
          'name,description,estimatedvalue,estimatedclosedate,createdon,modifiedon,statecode,statuscode,totallineitemamount',
        $expand:
          'customerid_account($select=name,telephone1,websiteurl),parentcontactid($select=fullname,emailaddress1)',
      },
    });
    const opp = response.data;
    const details = {
      id: opp.opportunityid,
      name: opp.name,
      description: opp.description || 'No description',
      stage: mapStage(opp.statecode, opp.statuscode),
      estimatedRevenue:
        opp.estimatedvalue != null
          ? `$${Number(opp.estimatedvalue).toLocaleString()}`
          : 'N/A',
      estimatedCloseDate: opp.estimatedclosedate
        ? new Date(opp.estimatedclosedate).toLocaleDateString()
        : 'N/A',
      account: opp.customerid_account
        ? {
            name: opp.customerid_account.name,
            phone: opp.customerid_account.telephone1 || 'N/A',
            website: opp.customerid_account.websiteurl || 'N/A',
          }
        : null,
      primaryContact: opp.parentcontactid
        ? {
            name: opp.parentcontactid.fullname,
            email: opp.parentcontactid.emailaddress1 || 'N/A',
          }
        : null,
      created: new Date(opp.createdon).toLocaleDateString(),
      lastModified: new Date(opp.modifiedon).toLocaleDateString(),
    };
    return {
      content: [{ type: 'text', text: JSON.stringify(details, null, 2) }],
    };
  }
);

// ─────────────────────────────────────────────────────────────────────────────
// Tool: dynamics_update_opportunity
// ─────────────────────────────────────────────────────────────────────────────
server.tool(
  'dynamics_update_opportunity',
  'Update fields on a Dynamics 365 opportunity record. Supported fields: name, description, estimatedvalue, estimatedclosedate (YYYY-MM-DD), statuscode.',
  {
    opportunityId: z
      .string()
      .uuid()
      .describe('The GUID of the opportunity to update.'),
    fields: z
      .object({
        name: z.string().optional().describe('New opportunity name.'),
        description: z.string().optional().describe('Updated description or notes.'),
        estimatedvalue: z
          .number()
          .nonnegative()
          .optional()
          .describe('Estimated revenue value (number, no currency symbol).'),
        estimatedclosedate: z
          .string()
          .regex(/^\d{4}-\d{2}-\d{2}$/)
          .optional()
          .describe('New estimated close date in YYYY-MM-DD format.'),
        statuscode: z
          .number()
          .int()
          .optional()
          .describe('Status code (e.g. 200006 = Proposal/Price Quote).'),
      })
      .describe('Object containing only the fields to update.'),
  },
  async ({ opportunityId, fields }) => {
    const client = await buildClient();
    await client.patch(`opportunities(${opportunityId})`, fields);
    return {
      content: [
        {
          type: 'text',
          text: JSON.stringify(
            { success: true, opportunityId, updatedFields: Object.keys(fields) },
            null,
            2
          ),
        },
      ],
    };
  }
);

// ─────────────────────────────────────────────────────────────────────────────
// Tool: dynamics_list_accounts
// ─────────────────────────────────────────────────────────────────────────────
server.tool(
  'dynamics_list_accounts',
  'List Dynamics 365 accounts. Optionally search by name.',
  {
    search: z
      .string()
      .optional()
      .describe('Partial account name to filter by (case-insensitive contains match).'),
    top: z
      .number()
      .int()
      .min(1)
      .max(100)
      .optional()
      .default(25)
      .describe('Maximum number of accounts to return (default 25).'),
  },
  async ({ search, top }) => {
    const client = await buildClient();
    const filter = search
      ? `contains(name,'${sanitizeODataString(search)}')`
      : undefined;
    const response = await client.get('accounts', {
      params: {
        ...(filter && { $filter: filter }),
        $select: 'name,telephone1,websiteurl,address1_city,address1_country',
        $orderby: 'name asc',
        $top: top,
      },
    });
    const accounts = (response.data.value || []).map((a) => ({
      id: a.accountid,
      name: a.name,
      phone: a.telephone1 || 'N/A',
      website: a.websiteurl || 'N/A',
      city: a.address1_city || 'N/A',
      country: a.address1_country || 'N/A',
    }));
    return {
      content: [
        {
          type: 'text',
          text: JSON.stringify(
            { count: accounts.length, accounts },
            null,
            2
          ),
        },
      ],
    };
  }
);

// ─────────────────────────────────────────────────────────────────────────────
// Tool: dynamics_list_contacts
// ─────────────────────────────────────────────────────────────────────────────
server.tool(
  'dynamics_list_contacts',
  'List Dynamics 365 contacts. Optionally filter by account ID or search by name.',
  {
    accountId: z
      .string()
      .uuid()
      .optional()
      .describe('Filter contacts belonging to this account GUID.'),
    search: z
      .string()
      .optional()
      .describe('Partial contact full name to search for.'),
    top: z
      .number()
      .int()
      .min(1)
      .max(100)
      .optional()
      .default(25)
      .describe('Maximum contacts to return (default 25).'),
  },
  async ({ accountId, search, top }) => {
    const client = await buildClient();
    const filters = [];
    if (accountId)
      filters.push(`_parentcustomerid_value eq ${accountId}`);
    if (search)
      filters.push(`contains(fullname,'${sanitizeODataString(search)}')`);
    const response = await client.get('contacts', {
      params: {
        ...(filters.length && { $filter: filters.join(' and ') }),
        $select: 'fullname,emailaddress1,telephone1,jobtitle',
        $orderby: 'fullname asc',
        $top: top,
      },
    });
    const contacts = (response.data.value || []).map((c) => ({
      id: c.contactid,
      name: c.fullname,
      email: c.emailaddress1 || 'N/A',
      phone: c.telephone1 || 'N/A',
      title: c.jobtitle || 'N/A',
    }));
    return {
      content: [
        {
          type: 'text',
          text: JSON.stringify({ count: contacts.length, contacts }, null, 2),
        },
      ],
    };
  }
);

// ─────────────────────────────────────────────────────────────────────────────
// Tool: dynamics_get_activity_history
// ─────────────────────────────────────────────────────────────────────────────
server.tool(
  'dynamics_get_activity_history',
  'Get the activity history (emails, calls, tasks, appointments) for a Dynamics 365 opportunity.',
  {
    opportunityId: z
      .string()
      .uuid()
      .describe('The GUID of the opportunity whose activity history to retrieve.'),
    top: z
      .number()
      .int()
      .min(1)
      .max(50)
      .optional()
      .default(20)
      .describe('Maximum number of activity records to return (default 20).'),
  },
  async ({ opportunityId, top }) => {
    const client = await buildClient();
    const response = await client.get('activitypointers', {
      params: {
        $filter: `_regardingobjectid_value eq ${opportunityId}`,
        $select:
          'subject,activitytypecode,createdon,actualend,statecode,description',
        $orderby: 'createdon desc',
        $top: top,
      },
    });
    const activityTypeMap = {
      email: 'Email',
      phonecall: 'Phone Call',
      task: 'Task',
      appointment: 'Appointment',
      letter: 'Letter',
      fax: 'Fax',
    };
    const activities = (response.data.value || []).map((a) => ({
      type: activityTypeMap[a.activitytypecode] || a.activitytypecode,
      subject: a.subject || '(No Subject)',
      created: new Date(a.createdon).toLocaleDateString(),
      completed: a.actualend
        ? new Date(a.actualend).toLocaleDateString()
        : 'In Progress',
      description: a.description
        ? a.description.slice(0, 200)
        : '',
    }));
    return {
      content: [
        {
          type: 'text',
          text: JSON.stringify(
            { opportunityId, activityCount: activities.length, activities },
            null,
            2
          ),
        },
      ],
    };
  }
);

// ─────────────────────────────────────────────────────────────────────────────
// Tool: dynamics_create_note
// ─────────────────────────────────────────────────────────────────────────────
server.tool(
  'dynamics_create_note',
  'Add a note (annotation) to a Dynamics 365 opportunity record. Useful for logging meeting summaries, action items, or follow-up reminders directly in CRM.',
  {
    opportunityId: z
      .string()
      .uuid()
      .describe('The GUID of the opportunity to attach the note to.'),
    subject: z
      .string()
      .max(500)
      .describe('Note subject / title.'),
    body: z
      .string()
      .max(10000)
      .describe('Note body text (plain text or simple Markdown).'),
  },
  async ({ opportunityId, subject, body }) => {
    const client = await buildClient();
    const payload = {
      subject,
      notetext: body,
      'objectid_opportunity@odata.bind': `/opportunities(${opportunityId})`,
    };
    const response = await client.post('annotations', payload);
    const noteId = response.headers['odata-entityid']?.match(/\(([^)]+)\)/)?.[1] || 'unknown';
    return {
      content: [
        {
          type: 'text',
          text: JSON.stringify(
            { success: true, noteId, opportunityId, subject },
            null,
            2
          ),
        },
      ],
    };
  }
);

// ── Start the server ──────────────────────────────────────────────────────────

async function main() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
  // MCP servers must not write to stdout (reserved for JSON-RPC).
  // Use stderr for any diagnostic output.
  process.stderr.write('Dynamics 365 MCP server started (stdio transport)\n');
}

main().catch((err) => {
  process.stderr.write(`Fatal error: ${err.message}\n`);
  process.exit(1);
});
