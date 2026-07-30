import { PrismaClient, Role } from '@prisma/client';
import * as bcrypt from 'bcrypt';

const prisma = new PrismaClient();

const DEFAULT_BRANCH_NAME = '망미점';
const DEFAULT_BRANCH_LOCATION = '부산 수영구';

function envValue(name: string): string | null {
  const value = process.env[name]?.trim();
  return value ? value : null;
}

function adminSeedPassword(): string | null {
  const password = envValue('SEED_ADMIN_PASSWORD');

  if (!password) {
    if (process.env.NODE_ENV === 'production') {
      throw new Error('SEED_ADMIN_PASSWORD is required in production.');
    }

    return null;
  }

  if (!/^\d{4}$/.test(password)) {
    throw new Error('SEED_ADMIN_PASSWORD must be exactly 4 digits.');
  }

  return password;
}

async function main() {
  console.log('Seeding database...');

  /** BRANCH **/
  const branchName = envValue('SEED_BRANCH_NAME') ?? DEFAULT_BRANCH_NAME;
  const branchLocation =
    envValue('SEED_BRANCH_LOCATION') ?? DEFAULT_BRANCH_LOCATION;

  const branch = await prisma.branch.upsert({
    where: { name: branchName },
    update: {},
    create: {
      name: branchName,
      location: branchLocation,
    },
  });
  console.log('Branch ready:', branch.name);

  /** ADMIN **/
  const adminName = envValue('SEED_ADMIN_NAME') ?? 'Admin';
  const password = adminSeedPassword();

  if (password) {
    const salt = await bcrypt.genSalt();
    const hashedPassword = await bcrypt.hash(password, salt);
    const resetPassword = process.env.SEED_ADMIN_RESET_PASSWORD === 'true';

    await prisma.user.upsert({
      where: { name_branchId: { name: adminName, branchId: branch.id } },
      update: {
        role: Role.ADMIN,
        isActive: true,
        ...(resetPassword ? { password: hashedPassword } : {}),
      },
      create: {
        name: adminName,
        password: hashedPassword,
        role: Role.ADMIN,
        branchId: branch.id,
        isActive: true,
      },
    });
    console.log('Admin ready:', adminName);
  } else {
    console.log('Admin seed skipped. Set SEED_ADMIN_PASSWORD to create admin.');
  }

  /** TIMETABLE **/
  const timetable = [
    {
      slot: 0,
      label: '출근',
      startTime: '08:00',
      endTime: '09:00',
      duration: 60,
      isBreak: false,
    },
    {
      slot: 1,
      label: '1교시',
      startTime: '09:00',
      endTime: '10:30',
      duration: 90,
      isBreak: false,
    },
    {
      slot: 2,
      label: '쉬는시간',
      startTime: '10:30',
      endTime: '10:45',
      duration: 15,
      isBreak: true,
    },
    {
      slot: 3,
      label: '2교시',
      startTime: '10:45',
      endTime: '12:05',
      duration: 80,
      isBreak: false,
    },
    {
      slot: 4,
      label: '점심',
      startTime: '12:05',
      endTime: '13:20',
      duration: 75,
      isBreak: true,
    },
    {
      slot: 5,
      label: '3교시',
      startTime: '13:20',
      endTime: '14:30',
      duration: 70,
      isBreak: false,
    },
    {
      slot: 6,
      label: '쉬는시간',
      startTime: '14:30',
      endTime: '14:45',
      duration: 15,
      isBreak: true,
    },
    {
      slot: 7,
      label: '4교시',
      startTime: '14:45',
      endTime: '16:15',
      duration: 90,
      isBreak: false,
    },
    {
      slot: 8,
      label: '쉬는시간',
      startTime: '16:15',
      endTime: '16:30',
      duration: 15,
      isBreak: true,
    },
    {
      slot: 9,
      label: '5교시',
      startTime: '16:30',
      endTime: '17:50',
      duration: 80,
      isBreak: false,
    },
    {
      slot: 10,
      label: '저녁',
      startTime: '17:50',
      endTime: '19:05',
      duration: 75,
      isBreak: true,
    },
    {
      slot: 11,
      label: '6교시',
      startTime: '19:05',
      endTime: '20:25',
      duration: 80,
      isBreak: false,
    },
    {
      slot: 12,
      label: '쉬는시간',
      startTime: '20:25',
      endTime: '20:40',
      duration: 15,
      isBreak: true,
    },
    {
      slot: 13,
      label: '7교시',
      startTime: '20:40',
      endTime: '22:00',
      duration: 80,
      isBreak: false,
    },
  ];

  for (const slot of timetable) {
    await prisma.timetable.upsert({
      where: { slot: slot.slot },
      update: {},
      create: slot,
    });
  }
  console.log('Timetable ready: 14 slots');

  console.log('');
  console.log('Seed complete.');
  console.log('Branch:');
  console.log('name:', branch.name);
  console.log('branchId:', branch.id);
}

main()
  .catch((error: unknown) => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
