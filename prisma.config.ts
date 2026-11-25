import { defineConfig, env } from 'prisma/config';

// Prisma 7 reads the connection string here, not in schema.prisma.
export default defineConfig({
  schema: 'prisma/schema.prisma',
  migrations: { path: 'prisma/migrations' },
  datasource: { url: env('DATABASE_URL') },
  // radacct is partitioned by month (blueprint 2.4), which Prisma cannot
  // declare. Its DDL is hand-written in the first migration; Prisma only
  // mirrors it for queries and never diffs it.
  experimental: { externalTables: true },
  tables: { external: ['public.radacct'] },
});
