const { PrismaClient } = require('@prisma/client');

const prisma = new PrismaClient();

async function main() {
  const [counts] = await prisma.$queryRaw`
    SELECT
      (
        SELECT COUNT(*)::int
        FROM "StudySession"
        WHERE "endedAt" IS NULL OR "openUserKey" IS NOT NULL
      ) AS "openSessionCount",
      (
        SELECT COUNT(*)::int
        FROM "StudyInterval"
        WHERE "endedAt" IS NULL OR "openSessionKey" IS NOT NULL
      ) AS "openIntervalCount"
  `;
  const { openSessionCount, openIntervalCount } = counts;

  if (openSessionCount !== 0 || openIntervalCount !== 0) {
    console.error(
      `Deployment refused: the study ledger is not closed ` +
        `(sessions=${openSessionCount}, intervals=${openIntervalCount}).`,
    );
    process.exitCode = 1;
    return;
  }

  console.log('Study ledger preflight passed: no open rows.');
}

main()
  .catch((error) => {
    console.error('Study ledger preflight failed.', error);
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
