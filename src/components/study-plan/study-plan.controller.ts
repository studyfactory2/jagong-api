import {
  Body,
  Controller,
  Get,
  Param,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { Role } from '@prisma/client';
import { AuthUser } from '../auth/decorators/auth-user.decorator';
import { Roles } from '../auth/decorators/roles.decorator';
import { MembershipGuard } from '../auth/guards/membership.guard';
import { RolesGuard } from '../auth/guards/roles.guard';
import {
  AddTaskInput,
  MonthlyGoalInput,
  StudyPlanHistoryQuery,
  ToggleTaskInput,
  UpdateTaskInput,
  WeeklyPlanInput,
  WeeklyPlanQuery,
} from '../../libs/dto/study-plan/study-plan.input';
import { StudyPlanService } from './study-plan.service';

@Controller('study-plans')
export class StudyPlanController {
  constructor(private readonly studyPlanService: StudyPlanService) {}

  // ════════════ MEMBER ════════════

  @UseGuards(MembershipGuard)
  @Get('monthly')
  public async getMonthlyGoal(
    @AuthUser('userId') userId: string,
    @Query('month') month: string,
  ) {
    console.log('GET: getMonthlyGoal');
    return await this.studyPlanService.getMonthlyGoal(userId, month);
  }

  @UseGuards(MembershipGuard)
  @Post('monthly')
  public async upsertMonthlyGoal(
    @AuthUser('userId') userId: string,
    @Body() input: MonthlyGoalInput,
  ) {
    console.log('POST: upsertMonthlyGoal');
    return await this.studyPlanService.upsertMonthlyGoal(userId, input);
  }

  @UseGuards(MembershipGuard)
  @Get('weekly')
  public async getWeeklyPlan(
    @AuthUser('userId') userId: string,
    @Query() input: WeeklyPlanQuery,
  ) {
    console.log('GET: getWeeklyPlan');
    return await this.studyPlanService.getWeeklyPlan(userId, input.weekStart);
  }

  // 이번주계획저장: current grid tasks are replaced with the submitted list.
  @UseGuards(MembershipGuard)
  @Post('weekly')
  public async saveWeeklyPlan(
    @AuthUser('userId') userId: string,
    @Body() input: WeeklyPlanInput,
  ) {
    console.log('POST: saveWeeklyPlan');
    return await this.studyPlanService.saveWeeklyPlan(userId, input);
  }

  @UseGuards(MembershipGuard)
  @Post('tasks')
  public async addTask(
    @AuthUser('userId') userId: string,
    @Body() input: AddTaskInput,
  ) {
    console.log('POST: addTask');
    return await this.studyPlanService.addTask(userId, input);
  }

  @UseGuards(MembershipGuard)
  @Post('tasks/:id')
  public async updateTask(
    @AuthUser('userId') userId: string,
    @Param('id') taskId: string,
    @Body() input: UpdateTaskInput,
  ) {
    console.log('POST: updateTask');
    return await this.studyPlanService.updateTask(userId, taskId, input);
  }

  @UseGuards(MembershipGuard)
  @Post('tasks/:id/toggle')
  public async toggleTask(
    @AuthUser('userId') userId: string,
    @Param('id') taskId: string,
    @Body() input: ToggleTaskInput,
  ) {
    console.log('POST: toggleTask');
    return await this.studyPlanService.toggleTask(userId, taskId, input);
  }

  @UseGuards(MembershipGuard)
  @Post('tasks/:id/delete')
  public async deleteTask(
    @AuthUser('userId') userId: string,
    @Param('id') taskId: string,
  ) {
    console.log('POST: deleteTask');
    return await this.studyPlanService.deleteTask(userId, taskId);
  }

  @UseGuards(MembershipGuard)
  @Get('history')
  public async getMyHistory(
    @AuthUser('userId') userId: string,
    @Query() input: StudyPlanHistoryQuery,
  ) {
    console.log('GET: getMyHistory');
    return await this.studyPlanService.getHistory(userId, input.take);
  }

  // ════════════ ADMIN / STAFF ════════════

  @Roles(Role.ADMIN, Role.STAFF)
  @UseGuards(RolesGuard)
  @Get('users/:userId/weekly')
  public async getUserWeeklyPlan(
    @Param('userId') userId: string,
    @Query() input: WeeklyPlanQuery,
  ) {
    console.log('GET: getUserWeeklyPlan');
    return await this.studyPlanService.getWeeklyPlan(userId, input.weekStart);
  }

  @Roles(Role.ADMIN, Role.STAFF)
  @UseGuards(RolesGuard)
  @Get('users/:userId/history')
  public async getUserHistory(
    @Param('userId') userId: string,
    @Query() input: StudyPlanHistoryQuery,
  ) {
    console.log('GET: getUserHistory');
    return await this.studyPlanService.getHistory(userId, input.take);
  }
}
