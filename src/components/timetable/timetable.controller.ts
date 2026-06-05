import { Controller, Post, Get, Body, Param, UseGuards } from '@nestjs/common';
import { TimetableService } from './timetable.service';
import { RolesGuard } from '../auth/guards/roles.guard';
import { Roles } from '../auth/decorators/roles.decorator';
import { Role } from '@prisma/client';
import {
  CreateTimetableInput,
  UpdateTimetableInput,
} from '../../libs/dto/timetable/timetable.input';

@Controller('timetable')
export class TimetableController {
  constructor(private readonly timetableService: TimetableService) {}

  // ════════════ PUBLIC ════════════
  @Get()
  public async getTimetable() {
    console.log('GET: getTimetable');
    return await this.timetableService.getTimetable();
  }

  // ════════════ ADMIN ════════════
  @Roles(Role.ADMIN)
  @UseGuards(RolesGuard)
  @Post()
  public async createSlot(@Body() input: CreateTimetableInput) {
    console.log('POST: createSlot');
    return await this.timetableService.createSlot(input);
  }

  @Roles(Role.ADMIN)
  @UseGuards(RolesGuard)
  @Post('update/:id')
  public async updateSlot(
    @Param('id') id: string,
    @Body() input: UpdateTimetableInput,
  ) {
    console.log('POST: updateSlot');
    return await this.timetableService.updateSlot(id, input);
  }

  @Roles(Role.ADMIN)
  @UseGuards(RolesGuard)
  @Post('delete/:id')
  public async deleteSlot(@Param('id') id: string) {
    console.log('POST: deleteSlot');
    return await this.timetableService.deleteSlot(id);
  }
}
