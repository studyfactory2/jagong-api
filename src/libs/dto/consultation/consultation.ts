import { ConsultationType, ConsultationStatus } from '@prisma/client';

export class ConsultationDto {
  id: string;
  userId?: string | null;
  name: string;
  phone: string;
  examType?: string | null;
  prepDuration?: string | null;
  studyPlace?: string | null;
  isFullTime?: boolean | null;
  knowsService?: boolean | null;
  scheduledAt?: Date | null;
  consultType: ConsultationType;
  status: ConsultationStatus;
  adminNotes?: string | null;
  agoraRoomId?: string | null; // reused as the meeting link
  createdAt: Date;
  updatedAt: Date;
}
