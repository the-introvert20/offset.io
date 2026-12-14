import { execSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const ROOT_DIR = process.cwd();
const SCHEMA_PATH = path.join(ROOT_DIR, 'prisma', 'schema.prisma');
const FACTORS_PATH = path.join(ROOT_DIR, 'prisma', 'emission-factors.json');

function resolveDatabaseUrl() {
  const candidates = [
    process.env.DATABASE_URL,
    process.env.POSTGRES_PRISMA_URL,
    process.env.POSTGRES_URL,
  ]
    .map((v) => v?.trim())
    .filter(Boolean);

  // Prefer a direct postgres:// / postgresql:// URL over prisma+postgres:// for Prisma 5.x
  const postgresDirect = candidates.find(
    (u) => u.startsWith('postgres://') || u.startsWith('postgresql://')
  );
  if (postgresDirect) return postgresDirect;

  return candidates[0] || '';
}

function isPostgresUrl(url) {
  return url.startsWith('postgres://') || url.startsWith('postgresql://');
}

function updatePrismaProvider(provider) {
  const current = fs.readFileSync(SCHEMA_PATH, 'utf8');
  const updated = current.replace(
    /datasource\s+db\s*\{[\s\S]*?provider\s*=\s*"(sqlite|postgresql)"/,
    (match) => match.replace(/provider\s*=\s*"(sqlite|postgresql)"/, `provider = "${provider}"`)
  );
  if (updated !== current) {
    fs.writeFileSync(SCHEMA_PATH, updated, 'utf8');
    console.log(`[db-setup] Configured Prisma datasource provider: ${provider}`);
    return true;
  }
  return false;
}

async function seedEmissionFactorsIfEmpty(databaseUrl) {
  const { PrismaClient } = await import('@prisma/client');
  const prisma = new PrismaClient({
    datasources: { db: { url: databaseUrl } },
  });

  try {
    const existingCount = await prisma.emissionFactor.count();
    if (existingCount > 0) {
      console.log(`[db-setup] EmissionFactor table already has ${existingCount} rows; skipping seed.`);
      return;
    }

    const factors = JSON.parse(fs.readFileSync(FACTORS_PATH, 'utf8'));
    await prisma.emissionFactor.createMany({
      data: factors,
      skipDuplicates: true,
    });
    console.log(`[db-setup] Seeded ${factors.length} default emission factors.`);
  } finally {
    await prisma.$disconnect();
  }
}

async function main() {
  const isVercel = process.env.VERCEL === '1';
  const dbUrl = resolveDatabaseUrl();
  const childEnv = { ...process.env };
  if (dbUrl) {
    childEnv.DATABASE_URL = dbUrl;
  }

  if (isVercel) {
    if (!dbUrl || dbUrl.startsWith('file:')) {
      console.error(
        '\n[db-setup] ERROR: Vercel deployment requires a hosted database (e.g. PostgreSQL).\n' +
          'Current DATABASE_URL is missing or points to a local SQLite file ("file:..."), which cannot persist in Vercel serverless functions.\n' +
          'Set DATABASE_URL (or connect Vercel Postgres / Neon) to a postgresql:// connection string in Vercel Project Settings -> Environment Variables.\n'
      );
      process.exit(1);
    }

    if (dbUrl.startsWith('prisma+postgres://')) {
      console.error(
        '\n[db-setup] ERROR: DATABASE_URL uses "prisma+postgres://", which requires Prisma Accelerate.\n' +
          'Please set DATABASE_URL (or POSTGRES_URL) to the direct "postgresql://" connection string for your database.\n'
      );
      process.exit(1);
    }
  }

  const switchedToPostgres = isPostgresUrl(dbUrl) ? updatePrismaProvider('postgresql') : false;

  console.log('[db-setup] Running prisma generate...');
  try {
    execSync('npx prisma generate', { stdio: 'inherit', env: childEnv });
  } catch (err) {
    const clientIndexPath = path.join(ROOT_DIR, 'node_modules', '.prisma', 'client', 'index.js');
    if (!isVercel && !switchedToPostgres && fs.existsSync(clientIndexPath)) {
      console.warn(
        '[db-setup] Warning: prisma generate could not overwrite the local query engine (likely locked by a running dev server). Using existing generated client.'
      );
    } else {
      throw err;
    }
  }

  if (isVercel && isPostgresUrl(dbUrl)) {
    console.log('[db-setup] Syncing database schema with prisma db push...');
    execSync('npx prisma db push --skip-generate', { stdio: 'inherit', env: childEnv });

    await seedEmissionFactorsIfEmpty(dbUrl);
  }
}

main().catch((err) => {
  console.error('[db-setup] Failed:', err);
  process.exit(1);
});
