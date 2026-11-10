import { ConsultationType, ConsultationStatus } from '@prisma/client';

export class ConsultationDto {
  id: string;
  userId?: string | null;
  name: string;
  phone: string;
  residenceArea?: string | null;
  examType?: string | null;
  prepDuration?: string | null;
  studyPlace?: string | null;
  isFullTime?: boolean | null;
  studyChallengeInterested?: boolean | null;
  knowsService?: boolean | null;
  scheduledAt?: Date | null;
  consultType: ConsultationType;
  status: ConsultationStatus;
  needsReview: boolean;
  reviewedAt?: Date | null;
  reviewedById?: string | null;
  adminNotes?: string | null;
  agoraRoomId?: string | null; // reused as the meeting link
  createdAt: Date;
  updatedAt: Date;
}

export class ConsultationReadResultDto {
  ok: true;
  id: string;
  needsReview: boolean;
  reviewedAt?: Date | null;
  reviewedById?: string | null;
  updatedCount: number;
}
