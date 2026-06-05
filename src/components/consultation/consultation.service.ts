import { Injectable, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../database/prisma.service';
import {
  CreateConsultationInput,
  UpdateConsultationInput,
  GetConsultationsInput,
} from '../../libs/dto/consultation/consultation.input';
import { ConsultationDto } from '../../libs/dto/consultation/consultation';

@Injectable()
export class ConsultationService {
  constructor(private readonly prisma: PrismaService) {}

  // ════════════ PUBLIC — booking from the consultation form ════════════
  public async createConsultation(
    input: CreateConsultationInput,
  ): Promise<ConsultationDto> {
    const { scheduledAt, ...rest } = input;
    return this.prisma.consultation.create({
      data: {
        ...rest,
        scheduledAt: scheduledAt ? new Date(scheduledAt) : undefined,
      },
    });
  }

  // ════════════ ADMIN / STAFF ════════════
  public async getConsultations(
    input: GetConsultationsInput,
  ): Promise<ConsultationDto[]> {
    const { status, consultType } = input;

    const where: Prisma.ConsultationWhereInput = {};
    if (status) where.status = status;
    if (consultType) where.consultType = consultType;

    return this.prisma.consultation.findMany({
      where,
      orderBy: { createdAt: 'desc' },
    });
  }

  public async updateConsultation(
    id: string,
    input: UpdateConsultationInput,
  ): Promise<ConsultationDto> {
    const exists = await this.prisma.consultation.findUnique({ where: { id } });
    if (!exists) {
      throw new NotFoundException('상담 예약을 찾을 수 없습니다');
    }

    const { scheduledAt, meetingLink, ...rest } = input;
    return this.prisma.consultation.update({
      where: { id },
      data: {
        ...rest,
        scheduledAt: scheduledAt ? new Date(scheduledAt) : undefined,
        agoraRoomId: meetingLink, // store the Meet/Zoom link here for now
      },
    });
  }
}
