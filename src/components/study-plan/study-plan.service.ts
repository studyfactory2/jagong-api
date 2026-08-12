import { BadRequestException, Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../database/prisma.service';
import { runSerializableTransaction } from '../../database/serializable-transaction';
import { seoulDateOnly, startOfSeoulWeek } from '../../libs/seoul-time';
import {
  AddTaskInput,
  MonthlyGoalInput,
  ToggleTaskInput,
  UpdateTaskInput,
  WeeklyPlanInput,
} from '../../libs/dto/study-plan/study-plan.input';

@Injectable()
export class StudyPlanService {
  constructor(private readonly prisma: PrismaService) {}

  public async getMonthlyGoal(userId: string, month: string) {
    console.log('get monthly goal');
    this.assertMonth(month);
    return await this.prisma.monthlyGoal.findUnique({
      where: { userId_month: { userId, month } },
    });
  }

  public async upsertMonthlyGoal(userId: string, input: MonthlyGoalInput) {
    console.log('upsert monthly goal');
    this.assertMonth(input.month);
    return await this.prisma.monthlyGoal.upsert({
      where: { userId_month: { userId, month: input.month } },
      update: { goal: input.goal },
      create: { userId, month: input.month, goal: input.goal },
    });
  }

  public async getWeeklyPlan(userId: string, weekStartInput: string) {
    console.log('get weekly plan');
    const { weekStart, weekEnd } = this.getWeekRange(weekStartInput);
    const plan = await this.prisma.weeklyPlan.findUnique({
      where: { userId_weekStart: { userId, weekStart } },
      include: {
        monthlyGoal: true,
        tasks: {
          orderBy: [
            { dayOfWeek: 'asc' },
            { slot: 'asc' },
            { order: 'asc' },
            { createdAt: 'asc' },
          ],
        },
      },
    });

    if (!plan) {
      return this.withProgress({
        userId,
        weekStart,
        weekEnd,
        memo: null,
        monthlyGoal: null,
        tasks: [],
      });
    }

    return this.withProgress(plan);
  }

  public async saveWeeklyPlan(userId: string, input: WeeklyPlanInput) {
    console.log('save weekly plan');
    this.assertWeekEditable(input.weekStart);
    await runSerializableTransaction(
      this.prisma,
      async (tx) => {
        const plan = await this.ensureWeeklyPlan(
          tx,
          userId,
          input.weekStart,
          input.memo,
        );

        await tx.weeklyPlanTask.deleteMany({
          where: { weeklyPlanId: plan.id },
        });

        if (input.tasks?.length) {
          await tx.weeklyPlanTask.createMany({
            data: input.tasks.map((task) => ({
              weeklyPlanId: plan.id,
              dayOfWeek: task.dayOfWeek,
              slot: task.slot,
              title: task.title,
              isDone: task.isDone ?? false,
              order: task.order ?? 0,
            })),
          });
        }
      },
      '주간계획이 동시에 수정되었습니다. 다시 시도해 주세요.',
      ['P2002', 'P2034'],
    );

    return await this.getWeeklyPlan(userId, input.weekStart);
  }

  public async addTask(userId: string, input: AddTaskInput) {
    console.log('add task');
    this.assertWeekEditable(input.weekStart);
    const plan = await this.ensureWeeklyPlan(
      this.prisma,
      userId,
      input.weekStart,
    );

    await this.prisma.weeklyPlanTask.create({
      data: {
        weeklyPlanId: plan.id,
        dayOfWeek: input.dayOfWeek,
        slot: input.slot,
        title: input.title,
        order: input.order ?? 0,
      },
    });

    return await this.getWeeklyPlan(userId, input.weekStart);
  }

  public async updateTask(
    userId: string,
    taskId: string,
    input: UpdateTaskInput,
  ) {
    console.log('update task');
    const task = await this.findOwnedTask(userId, taskId);
    this.assertWeekEditable(task.weeklyPlan.weekStart);
    const data: { title?: string; order?: number } = {};

    if (input.title !== undefined) data.title = input.title;
    if (input.order !== undefined) data.order = input.order;

    await this.prisma.weeklyPlanTask.update({
      where: { id: taskId },
      data,
    });

    return await this.getWeeklyPlan(userId, task.weeklyPlan.weekStart);
  }

  public async toggleTask(
    userId: string,
    taskId: string,
    input: ToggleTaskInput,
  ) {
    console.log('toggle task');
    const task = await this.findOwnedTask(userId, taskId);
    this.assertWeekEditable(task.weeklyPlan.weekStart);

    await this.prisma.weeklyPlanTask.update({
      where: { id: taskId },
      data: { isDone: input.isDone },
    });

    return await this.getWeeklyPlan(userId, task.weeklyPlan.weekStart);
  }

  public async deleteTask(userId: string, taskId: string) {
    console.log('delete task');
    const task = await this.findOwnedTask(userId, taskId);
    this.assertWeekEditable(task.weeklyPlan.weekStart);

    await this.prisma.weeklyPlanTask.delete({
      where: { id: taskId },
    });

    return await this.getWeeklyPlan(userId, task.weeklyPlan.weekStart);
  }

  public async getHistory(userId: string, take = 12) {
    console.log('get study plan history');
    const plans = await this.prisma.weeklyPlan.findMany({
      where: {
        userId,
        weekStart: { lt: this.currentWeekStartKey() },
      },
      include: {
        monthlyGoal: true,
        tasks: {
          orderBy: [
            { dayOfWeek: 'asc' },
            { slot: 'asc' },
            { order: 'asc' },
            { createdAt: 'asc' },
          ],
        },
      },
      orderBy: { weekStart: 'desc' },
      take,
    });

    return plans.map((plan) => this.withProgress(plan));
  }

  private async ensureWeeklyPlan(
    client: Pick<Prisma.TransactionClient, 'monthlyGoal' | 'weeklyPlan'>,
    userId: string,
    weekStartInput: string,
    memo?: string,
  ) {
    const { weekStart, weekEnd } = this.getWeekRange(weekStartInput);
    const month = weekStart.slice(0, 7);
    const monthlyGoal = await client.monthlyGoal.findUnique({
      where: { userId_month: { userId, month } },
    });

    return await client.weeklyPlan.upsert({
      where: { userId_weekStart: { userId, weekStart } },
      update: {
        weekEnd,
        memo,
        monthlyGoalId: monthlyGoal?.id ?? null,
      },
      create: {
        userId,
        weekStart,
        weekEnd,
        memo,
        monthlyGoalId: monthlyGoal?.id ?? null,
      },
    });
  }

  private async findOwnedTask(userId: string, taskId: string) {
    const task = await this.prisma.weeklyPlanTask.findFirst({
      where: { id: taskId, weeklyPlan: { userId } },
      include: { weeklyPlan: true },
    });

    if (!task) {
      throw new BadRequestException('계획 항목을 찾을 수 없습니다.');
    }

    return task;
  }

  private withProgress<T extends { tasks: { isDone: boolean }[] }>(plan: T) {
    const total = plan.tasks.length;
    const done = plan.tasks.filter((task) => task.isDone).length;
    const percent = total > 0 ? Math.round((done / total) * 100) : 0;
    return { ...plan, progress: { total, done, percent } };
  }

  private assertMonth(month: string): void {
    if (!/^\d{4}-\d{2}$/.test(month)) {
      throw new BadRequestException('월은 YYYY-MM 형식이어야 합니다.');
    }
  }

  private assertWeekEditable(
    weekStartInput: string,
    referenceAt: Date = new Date(),
  ): void {
    const { weekStart } = this.getWeekRange(weekStartInput);
    const currentWeekStart = this.currentWeekStartKey(referenceAt);

    if (weekStart < currentWeekStart) {
      throw new BadRequestException('지난 주 계획은 수정할 수 없습니다.');
    }
  }

  private currentWeekStartKey(referenceAt: Date = new Date()): string {
    return seoulDateOnly(startOfSeoulWeek(referenceAt))
      .toISOString()
      .slice(0, 10);
  }

  private getWeekRange(dateInput: string): {
    weekStart: string;
    weekEnd: string;
  } {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(dateInput)) {
      throw new BadRequestException(
        '주 시작일은 YYYY-MM-DD 형식이어야 합니다.',
      );
    }

    const date = this.parseDateKey(dateInput);
    const day = date.getUTCDay();
    const diffToMonday = (day + 6) % 7;
    const weekStartDate = new Date(date);
    weekStartDate.setUTCDate(date.getUTCDate() - diffToMonday);
    const weekEndDate = new Date(weekStartDate);
    weekEndDate.setUTCDate(weekStartDate.getUTCDate() + 6);

    return {
      weekStart: this.toDateKey(weekStartDate),
      weekEnd: this.toDateKey(weekEndDate),
    };
  }

  private parseDateKey(dateKey: string): Date {
    const [year, month, day] = dateKey.split('-').map(Number);
    return new Date(Date.UTC(year, month - 1, day));
  }

  private toDateKey(date: Date): string {
    return date.toISOString().slice(0, 10);
  }
}
