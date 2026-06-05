import {
  Injectable,
  BadRequestException,
  NotFoundException,
} from '@nestjs/common';
import { PrismaService } from '../../database/prisma.service';
import {
  CreateTimetableInput,
  UpdateTimetableInput,
} from '../../libs/dto/timetable/timetable.input';
import { TimetableDto } from '../../libs/dto/timetable/timetable';

@Injectable()
export class TimetableService {
  constructor(private readonly prisma: PrismaService) {}

  // ════════════ PUBLIC ════════════
  // One global timetable shared by every branch.
  public async getTimetable(): Promise<TimetableDto[]> {
    return this.prisma.timetable.findMany({ orderBy: { slot: 'asc' } });
  }

  // ════════════ ADMIN ════════════
  public async createSlot(input: CreateTimetableInput): Promise<TimetableDto> {
    const exists = await this.prisma.timetable.findUnique({
      where: { slot: input.slot },
    });
    if (exists) {
      throw new BadRequestException('이미 존재하는 교시입니다');
    }
    return this.prisma.timetable.create({ data: { ...input } });
  }

  public async updateSlot(
    id: string,
    input: UpdateTimetableInput,
  ): Promise<TimetableDto> {
    await this.ensureExists(id);
    return this.prisma.timetable.update({ where: { id }, data: { ...input } });
  }

  // Timetable is config data, so a real delete is fine here.
  public async deleteSlot(id: string): Promise<TimetableDto> {
    await this.ensureExists(id);
    return this.prisma.timetable.delete({ where: { id } });
  }

  private async ensureExists(id: string): Promise<void> {
    const t = await this.prisma.timetable.findUnique({ where: { id } });
    if (!t) {
      throw new NotFoundException('시간표를 찾을 수 없습니다');
    }
  }
}
