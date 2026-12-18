require('dotenv').config();
const express = require('express');
const cors = require('cors');
const path = require('path');
const fs = require('fs');
const { setupShopify } = require('./shopify');
const { initDatabase } = require('./database/init');
// Online › Birthday Reward removed 2026-11-26 (Hera): its webhook (/api/birthday),
// config API (/api/birthday-config) and daily Remove Tag job are gone. The
// birthday_* tables are left in the database, unused.
const { startSyncScheduler } = require('./jobs/syncVariantIndex');
const { startNewArrivalScheduler } = require('./jobs/newArrivalScheduler');
const { startOnlineTaskHistoryScheduler } = require('./jobs/onlineTaskHistory'); // Online Dashboard, 2026-10-01
const { startPriceChangeScheduler } = require('./jobs/priceChangeScheduler'); // Price Change schedule / reverse, 2026-10-08
const { startCashPaymentsScheduler } = require('./jobs/cashPaymentsScheduler'); // Operation › Cash Payments, 2026-11-19
const { startWigTryonSalesScheduler } = require('./jobs/wigTryonSalesScheduler'); // Online › Wig Try-on › Sale report, 2026-11-23
const { startGmroiScheduler } = require('./jobs/gmroiScheduler'); // Purchasing › GMROI, 2026-12-07
const { startLaborScheduler } = require('./jobs/laborScheduler'); // Operation › Labor Efficiency, 2026-12-18

const app = express();
const PORT = process.env.PORT || 3001;

// Middleware
app.use(cors());

// Connecteam webhook — registered before express.json() so raw body is available if needed
// (currently uses JSON body, but keeping it early in case HMAC verification is added later)
app.use('/api/employees/webhook/connecteam', require('./routes/employees'));

// Shopify app webhooks (orders/paid, orders/cancelled, refunds/create) for the
// Employee Discount, 2026-11-12 — raw body for the HMAC check, so before express.json().
app.use('/webhooks/shopify', require('./routes/shopifyWebhooks'));

app.use(express.json({ limit: '50mb' }));
app.use(express.urlencoded({ extended: true, limit: '50mb' }));

// Setup Shopify auth routes
setupShopify(app);

app.use('/api/reports', require('./routes/reports'));

// Health check
app.get('/api/health', (req, res) => {
  res.json({ status: 'ok', timestamp: new Date().toISOString() });
});

app.use('/api/stock-losses', require('./routes/stockLosses'));
app.use('/api/stock-losses-settings', require('./routes/stockLossesSettings'));
app.use('/api/badges', require('./routes/badges'));
app.use('/api/tasks', require('./routes/tasks'));
app.use('/api/shopify', require('./routes/shopify').router);
app.use('/api/label-templates', require('./routes/labelTemplates'));
app.use('/api/label-print-tasks', require('./routes/labelPrintTasks'));
app.use('/api/price-change-tasks', require('./routes/priceChangeTasks'));
app.use('/api/hairdressers', require('./routes/hairdressers'));
app.use('/api/influencers', require('./routes/influencers'));
app.use('/api/settings', require('./routes/settings'));
// Per-account PIN + Store location memory (2026-09-29) — see routes/accountMemory.js
app.use('/api/account-memory', require('./routes/accountMemory').router);
// Purchasing user groups (2026-10-09) — see routes/userGroups.js
app.use('/api/user-groups', require('./routes/userGroups'));
app.use('/api/employees', require('./routes/employees'));
app.use('/api/cash-payments', require('./routes/cashPayments')); // Operation › Cash Payments, 2026-11-19
app.use('/api/labor', require('./routes/labor')); // Operation › Labor Efficiency, 2026-12-18 — claude/LABOR_EFFICIENCY_SPEC.md
app.use('/api/po-suppliers', require('./routes/poSuppliers'));
app.use('/api/po-invoices', require('./routes/poInvoices'));
app.use('/api/po-settings', require('./routes/poSettings'));
app.use('/api/gmroi', require('./routes/gmroi')); // Purchasing › GMROI, 2026-12-07 — claude/GMROI_SPEC.md
app.use('/api/transfers', require('./routes/transfers'));
app.use('/api/warehouse', require('./routes/warehouse')); // Warehouse Scheduler + Receive Shipments, 2026-10-21
app.use('/api/store-supply', require('./routes/storeSupply')); // Warehouse › Store Supply + Store request page, 2026-11-09
// Online (Fulfiller) transfers, 2026-10-23 — claude/FULFILLER_ONLINE_TRANSFER_SPEC.md.
// /api/integration = server-to-server for Fulfiller (own key check); /api/online-transfers = Hub pages.
// Online Boxes (2026-11-10, claude/FULFILLER_ONLINE_BOXES.md) — before the
// general /api/integration router; same key check.
app.use('/api/integration/online-boxes', require('./routes/onlineBoxes').router);
// Online Supply (2026-11-26, claude/FULFILLER_ONLINE_SUPPLY.md) — same flow as Online Boxes.
app.use('/api/integration/online-supplies', require('./routes/onlineBoxes').supplyRouter);
// Online › Dashboard task from Fulfiller (2026-12-08, claude/FULFILLER_ONLINE_TASK.md) — Temp, Urgent; same key check.
app.use('/api/integration/online-tasks', require('./routes/onlineTasks').integrationRouter);
app.use('/api/integration', require('./routes/onlineTransfers').integrationRouter);
app.use('/api/online-transfers', require('./routes/onlineTransfers').adminRouter);
app.use('/api/manager-history', require('./routes/managerHistory').router);
app.use('/api/wig-demo', require('./routes/wigDemo'));
app.use('/api/import-products', require('./routes/importProducts'));
app.use('/api/new-products', require('./routes/newProducts'));
app.use('/api/store-new-arrivals', require('./routes/storeNewArrivals').router); // Store → New Arrival, 2026-09-29
app.use('/api/online-tasks', require('./routes/onlineTasks')); // Online › Dashboard, 2026-10-01
app.use('/api/swatch', require('./routes/swatch')); // Online › Swatch, 2026-10-01 (Phase 0: debug metafield only)
app.use('/api/publication', require('./routes/publication')); // Online › Publication, 2026-10-15
// Online › Wig Try-on, 2026-11-04 — claude/WIG_TRYON_FEATURE_SPEC.md.
// /api/wig-tryon = Hub pages; /proxy/wig-tryon = storefront via the Shopify App Proxy
// (herabeauty.ca/apps/hera-tryon/*), outside /api so it skips the admin session
// middleware — every request is checked against Shopify's proxy signature instead.
app.use('/api/wig-tryon', require('./routes/wigTryon').adminRouter);
app.use('/proxy/wig-tryon', require('./routes/wigTryon').proxyRouter);

// Serve static files in production
if (process.env.NODE_ENV === 'production') {
  // index.html is NOT served by express.static any more (index: false) but by
  // the '*' handler below, so the Shopify API key can be filled into its
  // <meta name="shopify-api-key"> tag (2026-09-29). App Bridge needs that tag
  // to hand out session tokens (see server/accountAuth.js). The key is the
  // app's public client ID, same value as SHOPIFY_API_KEY. All other build
  // files (JS/CSS/fonts) are still served by express.static exactly as before.
  app.use(express.static(path.join(__dirname, '../client/build'), { index: false }));
  const indexPath = path.join(__dirname, '../client/build', 'index.html');
  let indexHtml = null;
  app.get('*', (req, res) => {
    try {
      if (indexHtml === null) {
        indexHtml = fs.readFileSync(indexPath, 'utf8')
          .split('__SHOPIFY_API_KEY__').join(process.env.SHOPIFY_API_KEY || '');
      }
      res.set('Cache-Control', 'no-cache');
      res.type('html').send(indexHtml);
    } catch (e) {
      // Same outcome as before this change if anything goes wrong reading it.
      console.error('[index.html] inject failed, serving file as-is:', e.message);
      res.sendFile(indexPath);
    }
  });
}

// Error handling
app.use((err, req, res, next) => {
  console.error(err.stack);
  res.status(500).json({ error: 'Something went wrong!', message: err.message });
});

// Start server
const startServer = async () => {
  try {
    await initDatabase();
    await startSyncScheduler();
    startNewArrivalScheduler();
    startOnlineTaskHistoryScheduler();
    startPriceChangeScheduler();
    startCashPaymentsScheduler();
    startWigTryonSalesScheduler();
    startGmroiScheduler();
    startLaborScheduler();
    app.listen(PORT, () => {
      console.log(`Server running on port ${PORT}`);
      console.log(`Environment: ${process.env.NODE_ENV || 'development'}`);
    });
    // Shared location map (2026-09-24): refresh location_map from Shopify once
    // per boot so a deploy never serves a stale list. Fire-and-forget — a
    // failure here only logs; the existing rows stay as they were and the
    // Buyer Settings "Sync Locations" button can retry.
    require('./routes/shopify').syncLocationMap()
      .then(r => console.log(`[location-map] synced at startup: ${r.active.length} active`))
      .catch(e => console.error('[location-map] startup sync failed:', e.message));
  } catch (e) {
    console.error('Failed to start server:', e);
    process.exit(1);
  }
};

startServer();