import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { Prisma, Role } from '@prisma/client';
import { PrismaService } from '../../database/prisma.service';
import { AlimtalkService } from '../notify/alimtalk.service';
import { PolicyService } from '../policy/policy.service';
import { ConsentContext } from '../../libs/dto/policy/policy';
import {
  CreateConsultationFeedbackInput,
  CreateConsultationInput,
  GetConsultationsInput,
  UpdateConsultationInput,
} from '../../libs/dto/consultation/consultation.input';
import { paginated, pagination } from '../../libs/dto/common/pagination';
import { EventsGateway } from '../realtime/events.gateway';
import type { JwtPayload } from '../../libs/dto/user/user';
import { ConsultationReadResultDto } from '../../libs/dto/consultation/consultation';

@Injectable()
export class ConsultationService {
  private readonly logger = new Logger(ConsultationService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly alimtalk: AlimtalkService,
    private readonly policyService: PolicyService,
    private readonly events: EventsGateway,
  ) {}

  // ════════════ PUBLIC ════════════

  // 입사상담예약 폼 제출 (전화/화상/질문/바로시작)
  public async createConsultation(
    input: CreateConsultationInput,
    consentContext?: ConsentContext,
  ) {
    console.log('create consultation');
    this.policyService.assertConsultationConsent(input);

    const phone = input.phone.trim();
    const name = input.name.trim();

    const activeDuplicate = await this.prisma.consultation.findFirst({
      where: {
        phone,
        status: { in: ['PENDING', 'CONFIRMED'] },
      },
      select: {
        id: true,
        status: true,
        desiredDate: true,
        timeSlot: true,
      },
    });

    if (activeDuplicate) {
      throw new BadRequestException(
        '이미 신청된 상담이 있습니다. 예약 변경은 관리자에게 문의해주세요.',
      );
    }

    const consultType = input.type ?? 'PHONE';
    if (
      input.date &&
      input.timeSlot &&
      (consultType === 'PHONE' || consultType === 'VIDEO')
    ) {
      const takenSlot = await this.prisma.consultation.findFirst({
        where: {
          desiredDate: input.date,
          timeSlot: input.timeSlot,
          consultType: { in: ['PHONE', 'VIDEO'] },
          status: { in: ['PENDING', 'CONFIRMED'] },
        },
        select: { id: true },
      });

      if (takenSlot) {
        throw new BadRequestException(
          '이미 예약된 상담 시간입니다. 다른 시간을 선택해주세요.',
        );
      }
    }

    const data: Prisma.ConsultationCreateInput = {
      name,
      phone,
      residenceArea: input.residenceArea ?? null,
      age: input.age ?? null,
      examType: input.examType ?? null,
      prepDuration: input.studyPeriod ?? null, // 공부한 기간
      studyPlace: input.studyPlace ?? null,
      isFullTime: input.fullTime ?? null,
      studyChallengeInterested: input.studyChallengeInterested ?? null,
      reason: input.reason ?? null,
      desiredDate: input.date ?? null,
      timeSlot: input.timeSlot ?? null,
      consultType,
      needsReview: true,
    };

    const consultation = await this.prisma.$transaction(async (tx) => {
      const consultation = await tx.consultation.create({ data });
      await this.policyService.recordConsultationConsent(
        tx,
        consultation.id,
        input,
        consentContext,
      );
      return consultation;
    });

    this.emitReviewEvent('consultation:created', consultation.id);
    // Keep the existing public response free of internal review metadata.
    const {
      needsReview: _needsReview,
      reviewedAt: _reviewedAt,
      reviewedById: _reviewedById,
      ...publicConsultation
    } = consultation;
    return publicConsultation;
  }

  // 예약가능/예약완료 표시용: 해당 날짜에 이미 잡힌 시간대 목록
  public async getAvailability(date: string) {
    console.log('get consultation availability');
    if (!date) throw new BadRequestException('날짜를 선택해 주세요.');

    const booked = await this.prisma.consultation.findMany({
      where: {
        desiredDate: date,
        status: { in: ['PENDING', 'CONFIRMED'] },
        consultType: { in: ['PHONE', 'VIDEO'] },
      },
      select: { timeSlot: true },
    });

    const takenSlots = [
      ...new Set(booked.map((b) => b.timeSlot).filter((s): s is string => !!s)),
    ];
    return { date, takenSlots };
  }

  public async createFeedback(
    consultationId: string,
    input: CreateConsultationFeedbackInput,
  ) {
    console.log('create consultation feedback');
    const consultation = await this.prisma.consultation.findUnique({
      where: { id: consultationId },
      include: { feedback: true },
    });

    if (!consultation) {
      throw new NotFoundException('상담 예약을 찾을 수 없습니다.');
    }

    if (consultation.status !== 'COMPLETED') {
      throw new BadRequestException(
        '완료된 상담에만 한줄평을 남길 수 있습니다.',
      );
    }

    if (consultation.feedback) {
      throw new BadRequestException('이미 한줄평이 등록된 상담입니다.');
    }

    return await this.prisma.consultationFeedback.create({
      data: {
        consultationId,
        rating: input.rating ?? null,
        comment: input.comment,
        consentAd: input.consentAd ?? false,
      },
    });
  }

  // ════════════ ADMIN / STAFF ════════════

  public async markConsultationRead(
    id: string,
    authUser: JwtPayload,
  ): Promise<ConsultationReadResultDto> {
    if (authUser?.role !== Role.ADMIN || !authUser.userId) {
      throw new ForbiddenException('관리자만 상담 확인을 처리할 수 있습니다.');
    }

    const result = await this.prisma.$transaction(async (tx) => {
      // Only the first reader changes the row; legacy and repeated reads are no-ops.
      const updated = await tx.consultation.updateMany({
        where: { id, needsReview: true },
        data: {
          needsReview: false,
          reviewedAt: new Date(),
          reviewedById: authUser.userId,
        },
      });
      const consultation = await tx.consultation.findUnique({
        where: { id },
        select: {
          id: true,
          needsReview: true,
          reviewedAt: true,
          reviewedById: true,
        },
      });
      if (!consultation) {
        throw new NotFoundException('상담 예약을 찾을 수 없습니다.');
      }
      return {
        ok: true as const,
        ...consultation,
        updatedCount: updated.count,
      };
    });

    if (result.updatedCount > 0) this.emitReviewEvent('consultation:read', id);
    return result;
  }

  public async getConsultations(input: GetConsultationsInput) {
    console.log('get consultations');
    const { page, limit, skip } = pagination(input);
    const where: Prisma.ConsultationWhereInput = {};
    if (input.status) where.status = input.status;
    if (input.consultType) where.consultType = input.consultType;
    if (input.text) {
      where.OR = [
        { name: { contains: input.text, mode: 'insensitive' } },
        { phone: { contains: input.text, mode: 'insensitive' } },
        { examType: { contains: input.text, mode: 'insensitive' } },
        { residenceArea: { contains: input.text, mode: 'insensitive' } },
      ];
    }

    const [list, total] = await this.prisma.$transaction([
      this.prisma.consultation.findMany({
        where,
        include: {
          feedback: true,
          payments: {
            orderBy: { createdAt: 'desc' },
            take: 10,
          },
        },
        orderBy: { createdAt: 'desc' },
        skip,
        take: limit,
      }),
      this.prisma.consultation.count({ where }),
    ]);

    return paginated(list, total, page, limit);
  }

  public async getFeedbacks() {
    console.log('get consultation feedbacks');
    return await this.prisma.consultationFeedback.findMany({
      include: {
        consultation: {
          select: {
            id: true,
            name: true,
            phone: true,
            consultType: true,
            desiredDate: true,
            timeSlot: true,
          },
        },
      },
      orderBy: { createdAt: 'desc' },
    });
  }

  // 상담 확정/완료/취소 처리 (+ 미팅 링크는 agoraRoomId에 저장)
  public async updateConsultation(id: string, input: UpdateConsultationInput) {
    console.log('update consultation');
    const found = await this.prisma.consultation.findUnique({ where: { id } });
    if (!found) throw new NotFoundException('상담 예약을 찾을 수 없습니다.');

    if (
      found.status === 'COMPLETED' &&
      input.status !== undefined &&
      input.status !== 'COMPLETED'
    ) {
      throw new BadRequestException(
        '이미 완료된 상담은 다시 확정 상태로 변경할 수 없습니다.',
      );
    }

    const isNewConfirmation =
      input.status === 'CONFIRMED' && found.status !== 'CONFIRMED';
    const finalConsultType = input.consultType ?? found.consultType;

    const data: Prisma.ConsultationUpdateInput = {};
    if (input.status !== undefined) data.status = input.status;
    if (input.consultType !== undefined) data.consultType = input.consultType;
    if (input.adminNotes !== undefined) data.adminNotes = input.adminNotes;
    if (input.scheduledAt !== undefined) {
      data.scheduledAt = input.scheduledAt ? new Date(input.scheduledAt) : null;
    }
    const meetingLink =
      input.meetingLink !== undefined ? input.meetingLink.trim() : undefined;
    if (meetingLink !== undefined) data.agoraRoomId = meetingLink || null;

    if (isNewConfirmation && finalConsultType === 'VIDEO') {
      const finalMeetingLink = meetingLink ?? found.agoraRoomId ?? '';
      if (!finalMeetingLink.trim()) {
        throw new BadRequestException(
          '화상상담 확정에는 상담 링크가 필요합니다.',
        );
      }
    }

    if (
      isNewConfirmation &&
      (finalConsultType === 'PHONE' || finalConsultType === 'VIDEO')
    ) {
      const method = finalConsultType === 'VIDEO' ? '화상상담' : '전화상담';
      this.alimtalk.assertConsultationConfirmReady({
        phone: found.phone,
        name: found.name,
        date: this.consultationDateText(input.scheduledAt, found.desiredDate),
        time: this.consultationTimeText(input.scheduledAt, found.timeSlot),
        method,
        link:
          finalConsultType === 'VIDEO'
            ? (meetingLink ?? found.agoraRoomId ?? '')
            : '',
      });
    }

    const updated = await this.prisma.consultation.update({
      where: { id },
      data,
    });

    // 예약 확정 시 알림톡 발송 (전화/화상만)
    if (
      isNewConfirmation &&
      (updated.consultType === 'PHONE' || updated.consultType === 'VIDEO')
    ) {
      const method = updated.consultType === 'VIDEO' ? '화상상담' : '전화상담';
      await this.alimtalk.sendConsultationConfirm({
        phone: updated.phone,
        name: updated.name,
        date: this.consultationDateText(
          updated.scheduledAt?.toISOString(),
          updated.desiredDate,
        ),
        time: this.consultationTimeText(
          updated.scheduledAt?.toISOString(),
          updated.timeSlot,
        ),
        method,
        link:
          updated.consultType === 'VIDEO' ? (updated.agoraRoomId ?? '') : '',
      });
    }

    return updated;
  }

  private emitReviewEvent(
    event: 'consultation:created' | 'consultation:read',
    id: string,
  ): void {
    try {
      this.events.emitToAdmins(event, { id });
    } catch {
      // A socket failure must not turn an already-committed submission into a retry.
      this.logger.warn(
        `Failed to emit ${event}; clients must refetch review counts.`,
      );
    }
  }

  private consultationDateText(
    scheduledAt?: string | null,
    desiredDate?: string | null,
  ): string {
    if (!scheduledAt) return desiredDate ?? '';
    const date = new Date(scheduledAt);
    if (Number.isNaN(date.getTime())) return desiredDate ?? '';
    return new Intl.DateTimeFormat('ko-KR', {
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      weekday: 'short',
    }).format(date);
  }

  private consultationTimeText(
    scheduledAt?: string | null,
    timeSlot?: string | null,
  ): string {
    if (!scheduledAt) return timeSlot ?? '';
    const date = new Date(scheduledAt);
    if (Number.isNaN(date.getTime())) return timeSlot ?? '';
    return new Intl.DateTimeFormat('ko-KR', {
      hour: '2-digit',
      minute: '2-digit',
    }).format(date);
  }
}
