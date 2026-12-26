const { config, validateConfig } = require('./config');
const { getPool, closePool } = require('./config/database');
const { runMigrations } = require('./database/migrate');
const { createBot } = require('./bot');
const { createServer } = require('./api/server');
const { startKeepAlive } = require('./utils/keepAlive');

async function main() {
  console.log(`=======================================================`);
  console.log(`🇬🇭  GASSBot - ${config.brand.fullName}`);
  console.log(`📢  "${config.brand.slogan}"`);
  console.log(`🚀  Environment: ${config.env} | Mode: ${config.botMode}`);
  console.log(`=======================================================`);

  const validation = validateConfig();
  if (!validation.isValid) {
    console.warn('⚠️  Configuration warnings: Missing', validation.missing.join(', '));
  }

  // 1. Initialize Database
  if (config.databaseUrl) {
    try {
      console.log('Connecting to PostgreSQL database...');
      const pool = getPool();
      await pool.query('SELECT 1;');
      console.log('✅ PostgreSQL database connected successfully.');

      // Auto-run schema migrations if in development or explicitly requested
      if (process.env.AUTO_MIGRATE === 'true' || config.env === 'development') {
        await runMigrations();

        // A brand-new, empty database (for example after moving to a new
        // provider) gets the courses, settings and slides loaded automatically.
        const { rows } = await pool.query('SELECT COUNT(*)::int AS n FROM courses;');
        if (rows[0].n === 0 && process.env.AUTO_SEED !== 'false') {
          console.log('Database is empty: loading courses, settings and slides...');
          const { seed } = require('./database/seed');
          await seed();
        }
      }

      // Load brand settings once so /health can answer without the database.
      await require('./services/settingsService').refreshBrandCache();
    } catch (dbErr) {
      console.error('❌ Database connection error:', dbErr.message);
    }
  } else {
    console.warn('⚠️  DATABASE_URL is not set. Running in limited mode without persistent database.');
  }

  // 2. Initialize Telegram Bot
  let bot = null;
  if (config.botToken) {
    try {
      bot = createBot();
      console.log('✅ Telegram bot instance created.');
    } catch (botErr) {
      console.error('❌ Failed to create bot instance:', botErr.message);
    }
  } else {
    console.warn('⚠️  BOT_TOKEN is not set. Telegram bot will not be active.');
  }

  // 3. Initialize Express Web Server
  const app = createServer(bot);
  const server = app.listen(config.port, () => {
    console.log(`✅ Web & API server listening on port ${config.port}`);
  });

  // 4. Start Bot in Polling or Webhook Mode
  if (bot && config.botToken) {
    // Configure Telegram's bottom-left Menu Button to launch the Mini App
    const webAppUrl = config.miniAppUrl || 'https://gassbot.vercel.app';
    bot.api.setChatMenuButton({
      menu_button: {
        type: 'web_app',
        text: 'Open App',
        web_app: { url: webAppUrl }
      }
    }).catch((menuErr) => {
      console.warn('⚠️  Could not set chat menu button:', menuErr.message);
    });

    if (config.botMode === 'webhook') {
      const webhookUrl = `${config.webhookDomain}${config.webhookPath}`;
      console.log(`Setting Telegram webhook to: ${webhookUrl}`);
      try {
        await bot.api.setWebhook(webhookUrl);
        console.log(`✅ Webhook set successfully.`);
      } catch (whErr) {
        console.error('❌ Failed to set Telegram webhook:', whErr.message);
      }
    } else {
      console.log('Starting Telegram bot in Long Polling mode...');
      bot.start({
        onStart: (info) => {
          console.log(`✅ GASSBot polling started as @${info.username} (ID: ${info.id})`);
        }
      }).catch((pollErr) => {
        console.error('❌ Polling error:', pollErr.message);
      });
    }
  }

  // 5. Keep-Alive Service (Prevents Render Free-Tier from sleeping when inactive)
  let keepAliveService = null;
  if (config.env === 'production' || process.env.KEEP_ALIVE === 'true') {
    keepAliveService = startKeepAlive();
  }

  // Graceful Shutdown
  const shutdown = async () => {
    console.log('\nShutting down GASSBot gracefully...');
    if (keepAliveService) {
      keepAliveService.stop();
    }
    if (bot && config.botMode === 'polling') {
      try {
        await bot.stop();
      } catch (e) {}
    }
    server.close(async () => {
      console.log('HTTP server closed.');
      await closePool();
      console.log('Database pool closed.');
      process.exit(0);
    });
  };

  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

if (require.main === module) {
  main().catch((err) => {
    console.error('Fatal initialization error:', err);
    process.exit(1);
  });
}

module.exports = { main };
