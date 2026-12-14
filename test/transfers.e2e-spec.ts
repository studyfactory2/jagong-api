import { INestApplication, ValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import type { App } from 'supertest/types';
import request from 'supertest';
import { AppModule } from '../src/app.module';
import { PrismaService } from '../src/database/prisma.service';
import { AuthService } from '../src/components/auth/auth.service';
import { PLANS } from '../src/libs/dto/membership/plans';

// Opt in only on a disposable, loopback database. Discard it after the run.
const local =
  process.env.TRANSFER_E2E === '1' &&
  process.env.NODE_ENV === 'test' &&
  new URL(process.env.DATABASE_URL ?? 'file:///').hostname === '127.0.0.1';

(local ? describe : describe.skip)('Bank transfer lifecycle', () => {
  let app: INestApplication<App>;
  let db: PrismaService;
  let member: string, admin: string, userId: string;
  const today = new Date().toLocaleDateString('sv-SE', {
    timeZone: 'Asia/Seoul',
  });
  const terms = { planMonths: 1, expectedAmount: PLANS[1].total };
  const details = {
    depositorName: '입금 테스트',
    expectedAmount: terms.expectedAmount,
  };
  const post = (path: string, token = '') =>
    request(app.getHttpServer())
      .post('/memberships/' + path)
      .set('Authorization', 'Bearer ' + token);
  beforeAll(async () => {
    const module = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();
    app = module.createNestApplication();
    app.useGlobalPipes(
      new ValidationPipe({
        whitelist: true,
        forbidNonWhitelisted: true,
        transform: true,
        transformOptions: { enableImplicitConversion: true },
      }),
    );
    await app.init();
    db = app.get(PrismaService);
    const auth = app.get(AuthService);
    const user = await db.user.create({
      data: { name: 'local-member', password: '' },
    });
    userId = user.id;
    member = await auth.createToken(user);
    admin = await auth.createToken(
      await db.user.create({
        data: { name: 'local-admin', role: 'ADMIN', password: '' },
      }),
    );
  });
  afterAll(async () => {
    await app.close();
  });
  it.each(['checkout', 'confirm', 'public/confirm', 'webhooks/portone'])(
    'rejects legacy %s',
    async (path) => {
      await post(path, member).send({ channelType: 'TEST' }).expect(410);
    },
  );
  it('deduplicates concurrent reports and requires admin approval', async () => {
    await post('transfers', member)
      .send({ ...terms, depositorName: '   ' })
      .expect(400);
    await post('transfers', member)
      .send({ ...terms, ...details, expectedAmount: 1 })
      .expect(409);
    const submit = () =>
      post('transfers', member)
        .send({ ...terms, ...details })
        .expect(201);
    const [a, b] = await Promise.all([submit(), submit()]);
    expect(a.body).toEqual(b.body);
    const rows = await db.payment.findMany({ where: { userId } });
    expect(rows).toHaveLength(1);
    const row = rows[0];
    expect(row).toMatchObject({
      method: 'TRANSFER',
      status: 'PENDING',
      periodEnd: null,
      paidAt: null,
      depositorName: details.depositorName,
    });
    expect(
      (await db.user.findUniqueOrThrow({ where: { id: userId } }))
        .membershipEnd,
    ).toBeNull();
    const queue = await request(app.getHttpServer())
      .get('/memberships')
      .query({ text: '결제대기' })
      .set('Authorization', 'Bearer ' + admin)
      .expect(200);
    expect(
      (queue.body as { list: { id: string }[] }).list.some(
        (item) => item.id === row.id,
      ),
    ).toBe(true);
    const approve = (token: string) =>
      post('transfers/' + row.id + '/approve', token).send({
        paidAt: today,
        startDate: today,
      });
    await approve(member).expect(403);
    await approve(admin).expect(201);
    await approve(admin).expect(409);
    expect(await db.payment.count({ where: { userId, status: 'PAID' } })).toBe(
      1,
    );
    expect(
      (await db.user.findUniqueOrThrow({ where: { id: userId } }))
        .membershipEnd,
    ).not.toBeNull();
  });
  it('cancels once without granting access and accepts a corrected transfer', async () => {
    const user = await db.user.create({
      data: { name: 'local-cancel', password: '' },
    });
    const token = await app.get(AuthService).createToken(user);
    const submit = async (depositorName: string) => {
      const result = await post('transfers', token)
        .send({ ...terms, depositorName })
        .expect(201);
      return (result.body as { paymentId: string }).paymentId;
    };
    const id = await submit('오입력');
    const cancel = 'transfers/' + id + '/cancel';
    await post(cancel, token).expect(403);
    await post(cancel, admin).expect(201);
    await post(cancel, admin).expect(409);
    await post('transfers/' + id + '/approve', admin)
      .send({ paidAt: today, startDate: today })
      .expect(409);
    expect(await db.user.findUnique({ where: { id: user.id } })).toMatchObject({
      membershipEnd: null,
    });
    const history = await request(app.getHttpServer())
      .get('/memberships/me/payments')
      .set('Authorization', 'Bearer ' + token)
      .expect(200);
    expect(history.body).toMatchObject([
      {
        id,
        status: 'CANCELLED',
        transferRequested: false,
        transferCancelled: true,
      },
    ]);
    const next = await submit('정정');
    expect(next).not.toBe(id);
    expect(await db.payment.findUnique({ where: { id: next } })).toMatchObject({
      status: 'PENDING',
      depositorName: '정정',
    });
    await post('transfers/' + next + '/approve', admin)
      .send({ paidAt: today, startDate: today })
      .expect(201);
    await post('transfers/' + next + '/cancel', admin).expect(409);
  });
  it('rejects non-transfer payments', async () => {
    const row = await db.payment.create({
      data: { method: 'CARD', depositorName: '테스트', amount: 1 },
    });
    await post('transfers/' + row.id + '/cancel', admin).expect(409);
  });
  it('extends an existing period once after admin approval', async () => {
    const user = await db.user.create({
      data: { name: 'local-renewal', password: '' },
    });
    const token = await app.get(AuthService).createToken(user);
    let end: Date | null = null;
    for (let i = 0; i < 2; i++) {
      const result = await post('transfers', token)
        .send({ ...terms, ...details })
        .expect(201);
      const id = (result.body as { paymentId: string }).paymentId;
      expect(
        (await db.user.findUniqueOrThrow({ where: { id: user.id } }))
          .membershipEnd,
      ).toEqual(end);
      await post('transfers/' + id + '/approve', admin)
        .send({ paidAt: today, startDate: today })
        .expect(201);
      const payment = await db.payment.findUniqueOrThrow({ where: { id } });
      if (end) expect(payment.periodStart).toEqual(end);
      end = payment.periodEnd;
      expect(end).not.toBeNull();
    }
  });
  it('links a quote to a member preregistered before approval', async () => {
    const user = await db.user.create({
      data: { name: 'local-linked', password: '' },
    });
    const guest = await db.consultation.create({
      data: { name: 'linked', phone: '0000', userId: user.id },
    });
    const result = await post('consultations/' + guest.id + '/checkout', admin)
      .send({ ...terms, startDate: today })
      .expect(201);
    const id = (result.body as { paymentId: string }).paymentId;
    await post('public/' + id + '/transfer')
      .send(details)
      .expect(201);
    await post('transfers/' + id + '/approve', admin)
      .send({ paidAt: today, startDate: today })
      .expect(201);
    expect(
      (await db.user.findUniqueOrThrow({ where: { id: user.id } }))
        .membershipEnd,
    ).not.toBeNull();
  });
  it('keeps the consultation quote pending until approval', async () => {
    const guest = await db.consultation.create({
      data: { name: 'guest', phone: '0000' },
    });
    const quote = await post('consultations/' + guest.id + '/checkout', admin)
      .send({ ...terms, startDate: today })
      .expect(201);
    const id = (quote.body as { paymentId: string }).paymentId;
    const path = 'public/' + id + '/transfer';
    const approve = () =>
      post('transfers/' + id + '/approve', admin).send({ paidAt: today });
    await post('transfers/' + id + '/cancel', admin).expect(409);
    await approve().expect(409);
    await post(path).send(details).expect(201);
    await post(path).send(details).expect(201);
    expect(await db.payment.findUnique({ where: { id } })).toMatchObject({
      method: 'TRANSFER',
      status: 'PENDING',
      paidAt: null,
      depositorName: details.depositorName,
    });
    await approve().expect(201);
    expect(await db.payment.findUnique({ where: { id } })).toMatchObject({
      status: 'PAID',
      userId: null,
    });
  });

  it('accepts an immediate application without allocating dates before approval', async () => {
    const guest = await db.consultation.create({
      data: { name: 'instant', phone: '0000', consultType: 'IMMEDIATE' },
    });
    const submit = () =>
      post('public/consultations/' + guest.id + '/transfer')
        .send({ ...terms, ...details })
        .expect(201);
    const [first, second] = await Promise.all([submit(), submit()]);
    expect(first.body).toEqual(second.body);
    const id = (first.body as { paymentId: string }).paymentId;
    expect(await db.payment.findUnique({ where: { id } })).toMatchObject({
      status: 'PENDING',
      periodStart: null,
      periodEnd: null,
    });
    await post('transfers/' + id + '/approve', admin)
      .send({ paidAt: today, startDate: today })
      .expect(201);
    expect(
      (await db.payment.findUniqueOrThrow({ where: { id } })).periodEnd,
    ).not.toBeNull();
  });
});
