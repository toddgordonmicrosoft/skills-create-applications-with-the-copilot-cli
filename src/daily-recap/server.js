'use strict';

/**
 * server.js
 * Lightweight Express server that serves the latest generated report.html
 * and auto-refreshes when the file changes.
 *
 * Usage:
 *   node src/daily-recap/server.js
 *
 * Then open http://localhost:3000 (or the configured PORT) in your browser.
 */

require('dotenv').config();

const express = require('express');
const rateLimit = require('express-rate-limit');
const path = require('path');
const fs = require('fs');

const { OUTPUT_PATH } = require('./modules/report-generator');
const PORT = parseInt(process.env.PORT || '3000', 10);
const PUBLIC_DIR = path.join(__dirname, 'public');

const app = express();

// Apply rate limiting to all routes: max 60 requests per minute per IP
const limiter = rateLimit({
  windowMs: 60 * 1000, // 1 minute
  max: 60,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many requests — please try again in a minute.' },
});
app.use(limiter);

// Serve static assets (CSS, images, etc.) from the public directory
app.use(express.static(PUBLIC_DIR));

// Main route — serves the current report or a "not generated yet" page
app.get('/', (req, res) => {
  if (fs.existsSync(OUTPUT_PATH)) {
    res.sendFile(OUTPUT_PATH);
  } else {
    res.status(200).send(`
      <!DOCTYPE html>
      <html lang="en">
      <head>
        <meta charset="UTF-8" />
        <title>Daily Recap — Not Yet Generated</title>
        <meta http-equiv="refresh" content="15" />
        <style>
          body { font-family: 'Segoe UI', sans-serif; display: flex; align-items: center;
                 justify-content: center; height: 100vh; margin: 0; background: #f0f2f5; }
          .box { text-align: center; padding: 40px; background: #fff; border-radius: 8px;
                 box-shadow: 0 2px 8px rgba(0,0,0,.1); max-width: 420px; }
          h1 { color: #0078d4; font-size: 20px; }
          p  { color: #605e5c; }
        </style>
      </head>
      <body>
        <div class="box">
          <h1>🌅 Daily Recap</h1>
          <p>The report hasn't been generated yet.</p>
          <p>Run <code>npm run daily-recap</code> to generate it, then refresh this page.</p>
          <p><small>This page auto-refreshes every 15 seconds.</small></p>
        </div>
      </body>
      </html>
    `);
  }
});

// Health-check endpoint
app.get('/health', (req, res) => {
  res.json({
    status: 'ok',
    reportExists: fs.existsSync(OUTPUT_PATH),
    timestamp: new Date().toISOString(),
  });
});

app.listen(PORT, () => {
  console.log(`\n🌐  Daily Recap server running at http://localhost:${PORT}`);
  if (fs.existsSync(OUTPUT_PATH)) {
    console.log('   Latest report is available. Open the URL above to view it.');
  } else {
    console.log('   No report found yet. Run `npm run daily-recap` to generate one.');
  }
});
