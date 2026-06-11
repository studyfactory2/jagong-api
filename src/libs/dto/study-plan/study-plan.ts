import { DayOfWeek } from '@prisma/client';

export class MonthlyGoalDto {
  id: string;
  userId: string;
  month: string;
  goal: string;
  createdAt: Date;
  updatedAt: Date;
}

export class WeeklyPlanTaskDto {
  id: string;
  weeklyPlanId: string;
  dayOfWeek: DayOfWeek;
  slot: number;
  title: string;
  isDone: boolean;
  order: number;
  createdAt: Date;
  updatedAt: Date;
}

export class WeeklyPlanProgressDto {
  total: number;
  done: number;
  percent: number;
}

export class WeeklyPlanDto {
  id?: string;
  userId: string;
  weekStart: string;
  weekEnd: string;
  memo?: string | null;
  monthlyGoal?: MonthlyGoalDto | null;
  tasks: WeeklyPlanTaskDto[];
  progress: WeeklyPlanProgressDto;
  createdAt?: Date;
  updatedAt?: Date;
}
