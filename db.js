import fs from 'fs';
import { Sequelize } from 'sequelize';
import dotenv from 'dotenv';

dotenv.config();

const FALSE_FLAGS = new Set(['false', '0', 'no', 'off', 'disable']);
const TRUE_FLAGS = new Set(['true', '1', 'yes', 'on', 'require', 'no-verify']);

const isLocalHost = (host) => {
  if (!host) return false;
  const normalized = host.toLowerCase();
  return (
    normalized === 'localhost' ||
    normalized === '127.0.0.1' ||
    normalized === '::1' ||
    normalized.startsWith('/')
  );
};

const readOptionalFile = (filePath) => {
  if (!filePath) return undefined;
  return fs.readFileSync(filePath, 'utf8');
};

export const parseDatabaseConfig = (env) => {
  const rawUrl = env.DATABASE_URL?.trim();

  if (rawUrl) {
    // Support Unix domain socket syntax like "/var/run/postgresql dbname"
    if (rawUrl.startsWith('/')) {
      const [host, database] = rawUrl.split(/\s+/);
      return {
        isConfigured: true,
        host,
        port: 5432,
        database: database || env.DB_NAME || env.PGDATABASE || 'postgres',
        username: env.DB_USER || env.PGUSER || 'postgres',
        password: env.DB_PASSWORD || env.PGPASSWORD || '',
        params: {},
      };
    }

    try {
      const parsed = new URL(rawUrl);
      const params = Object.fromEntries(parsed.searchParams.entries());
      const host =
        params.host ||
        decodeURIComponent(parsed.hostname.replace(/^\[|\]$/g, '')) ||
        'localhost';
      const port = Number(params.port || parsed.port) || 5432;
      const database =
        params.dbname ||
        params.db ||
        decodeURIComponent(parsed.pathname.replace(/^\//, '')) ||
        env.DB_NAME ||
        env.PGDATABASE ||
        'postgres';
      const username =
        params.user ||
        (parsed.username ? decodeURIComponent(parsed.username) : '') ||
        env.DB_USER ||
        env.PGUSER ||
        'postgres';
      const password =
        params.password ||
        (parsed.password ? decodeURIComponent(parsed.password) : '') ||
        env.DB_PASSWORD ||
        env.PGPASSWORD ||
        '';

      return {
        isConfigured: true,
        host,
        port,
        database,
        username,
        password,
        params,
      };
    } catch (err) {
      console.warn('⚠️ Could not parse DATABASE_URL cleanly, using raw connection string:', err.message);
      return {
        isConfigured: true,
        rawUrl,
        host: '',
        params: {},
      };
    }
  }

  const hasDiscreteEnv = Boolean(
    env.DB_HOST || env.PGHOST || env.DB_NAME || env.PGDATABASE
  );

  if (!hasDiscreteEnv) {
    console.error(
      '❌ Database configuration is missing. Set DATABASE_URL (or DB_HOST, DB_PORT, DB_NAME, DB_USER, DB_PASSWORD) in environment variables.'
    );
  }

  return {
    isConfigured: hasDiscreteEnv,
    host: env.DB_HOST || env.PGHOST || 'localhost',
    port: Number(env.DB_PORT || env.PGPORT) || 5432,
    database: env.DB_NAME || env.PGDATABASE || 'postgres',
    username: env.DB_USER || env.PGUSER || 'postgres',
    password: env.DB_PASSWORD || env.PGPASSWORD || '',
    params: {},
  };
};

export const resolveSslSetting = (params, env, host) => {
  const certOptions = {};
  const caPath = params.sslrootcert || env.DB_SSL_CA || env.PGSSLROOTCERT;
  const certPath = params.sslcert || env.DB_SSL_CERT || env.PGSSLCERT;
  const keyPath = params.sslkey || env.DB_SSL_KEY || env.PGSSLKEY;

  if (caPath) certOptions.ca = readOptionalFile(caPath);
  if (certPath) certOptions.cert = readOptionalFile(certPath);
  if (keyPath) certOptions.key = readOptionalFile(keyPath);

  const dbSslEnv = env.DB_SSL?.trim().toLowerCase();
  if (dbSslEnv) {
    if (FALSE_FLAGS.has(dbSslEnv)) {
      return { mode: 'disable', ssl: false };
    }
    if (TRUE_FLAGS.has(dbSslEnv)) {
      return {
        mode: 'require',
        ssl: { require: true, rejectUnauthorized: false, ...certOptions },
      };
    }
  }

  const sslParam = params.ssl?.trim().toLowerCase();
  const sslModeParam = (params.sslmode || env.PGSSLMODE)?.trim().toLowerCase();

  if (FALSE_FLAGS.has(sslParam) || sslModeParam === 'disable') {
    return { mode: 'disable', ssl: false };
  }

  if (sslModeParam === 'verify-full') {
    return {
      mode: 'strict',
      ssl: { require: true, ...certOptions },
    };
  }

  if (sslModeParam === 'verify-ca') {
    return {
      mode: 'strict',
      ssl: {
        require: true,
        ...certOptions,
        checkServerIdentity: () => undefined,
      },
    };
  }

  if (
    sslModeParam === 'require' ||
    sslModeParam === 'no-verify' ||
    TRUE_FLAGS.has(sslParam)
  ) {
    const ssl = certOptions.ca && sslModeParam === 'require'
      ? { require: true, ...certOptions, checkServerIdentity: () => undefined }
      : { require: true, rejectUnauthorized: false, ...certOptions };
    return { mode: 'require', ssl };
  }

  // Unspecified or sslmode=prefer: auto-negotiate SSL when connecting to self-hosted or remote Postgres
  const fallbackSsl = { require: true, rejectUnauthorized: false, ...certOptions };
  return {
    mode: 'prefer',
    ssl: isLocalHost(host) ? false : fallbackSsl,
    fallbackSsl,
  };
};

const isSslUnsupportedError = (error) => {
  const msg = (error?.original?.message || error?.message || '').toLowerCase();
  const code = String(error?.original?.code || error?.code || '');
  return (
    msg.includes('does not support ssl') ||
    msg.includes('error establishing an ssl connection') ||
    msg.includes('ssl encryption') ||
    code === 'ECONNRESET' ||
    code === 'EPROTO' ||
    code.startsWith('ERR_SSL_')
  );
};

const isSslRequiredError = (error) => {
  const msg = (error?.original?.message || error?.message || '').toLowerCase();
  return (
    msg.includes('no encryption') ||
    msg.includes('connection is insecure') ||
    (msg.includes('ssl') && msg.includes('required'))
  );
};

const dbConfig = parseDatabaseConfig(process.env);
const sslResolution = resolveSslSetting(dbConfig.params, process.env, dbConfig.host);

const sequelizeOptions = {
  dialect: 'postgres',
  protocol: 'postgres',
  logging: false, // disable console SQL logs
  pool: {
    max: Number(process.env.DB_POOL_MAX) || 10,
    min: 0,
    acquire: 30000,
    idle: 10000,
    evict: 1000,
  },
  dialectOptions: {
    keepAlive: true,
    connectionTimeoutMillis: Number(process.env.DB_CONNECT_TIMEOUT_MS) || 10000,
    ssl: sslResolution.ssl,
  },
};

if (dbConfig.params.application_name) {
  sequelizeOptions.dialectOptions.application_name = dbConfig.params.application_name;
}
if (dbConfig.params.options) {
  sequelizeOptions.dialectOptions.options = dbConfig.params.options;
}

export const sequelize = dbConfig.rawUrl
  ? new Sequelize(dbConfig.rawUrl, sequelizeOptions)
  : new Sequelize(
      dbConfig.database,
      dbConfig.username,
      dbConfig.password,
      {
        ...sequelizeOptions,
        host: dbConfig.host,
        port: dbConfig.port,
      }
    );

// Wrap connect when SSL mode is "prefer" so self-hosted Postgres works seamlessly with or without SSL
if (sslResolution.mode === 'prefer') {
  let resolvedPreferSsl = sslResolution.ssl;
  const cm = sequelize.dialect.connectionManager;
  const originalConnect = cm.connect.bind(cm);

  cm.connect = async (config) => {
    const attemptSsl = resolvedPreferSsl;
    try {
      return await originalConnect({
        ...config,
        dialectOptions: {
          ...config.dialectOptions,
          ssl: attemptSsl,
        },
      });
    } catch (error) {
      if (attemptSsl && isSslUnsupportedError(error)) {
        resolvedPreferSsl = false;
        return await originalConnect({
          ...config,
          dialectOptions: {
            ...config.dialectOptions,
            ssl: false,
          },
        });
      }

      if (!attemptSsl && isSslRequiredError(error)) {
        resolvedPreferSsl = sslResolution.fallbackSsl;
        return await originalConnect({
          ...config,
          dialectOptions: {
            ...config.dialectOptions,
            ssl: resolvedPreferSsl,
          },
        });
      }

      throw error;
    }
  };
}

// Test the connection once at startup
export const dbReady = (async () => {
  if (!dbConfig.isConfigured) {
    return false;
  }

  try {
    await sequelize.authenticate();
    console.log('✅ Connected to PostgreSQL via Sequelize');
    return true;
  } catch (error) {
    console.error('❌ Unable to connect to the database:', error.message);
    if (error.message?.toLowerCase().includes('does not support ssl')) {
      console.error(
        '💡 Hint: Your PostgreSQL server does not support SSL. Remove "?sslmode=require" from DATABASE_URL, use "?sslmode=disable", or set DB_SSL=false.'
      );
    }
    return false;
  }
})();
