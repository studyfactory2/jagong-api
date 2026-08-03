import { StudyDurationTotalDto } from '../study-statistics/study-statistics';

export class CamSessionDto {
  id: string;
  userId: string;
  date: Date;
  slot: number;
  joinedAt: Date;
  leftAt?: Date | null;
  attendanceStatus?: string | null;
  alertCount: number;
  createdAt: Date;
  updatedAt: Date;
}

export class CamAlertDto {
  id: string;
  camSessionId: string;
  alertType: string;
  status: string;
  slot?: number | null;
  detectedAt: Date;
  duration: number;
  returnedAt?: Date | null;
  acknowledgedAt?: Date | null;
  acknowledgedById?: string | null;
  createdAt: Date;
}

export class ActiveCamAlertDto extends CamAlertDto {
  camSession?: CamSessionDto & {
    user?: {
      id: string;
      name: string;
      branchId?: string | null;
    };
  };
}

export class CamWarningDto {
  id: string;
  userId: string;
  adminId: string;
  type?: string | null;
  message: string;
  createdAt: Date;
}

export class CamTokenDto {
  token: string;
  url: string;
  room: string;
  identity: string;
  canPublish: boolean;
}

export class CamRoomMemberDto {
  id: string;
  name: string;
  isWorking: boolean;
  joinedAt?: Date | null;
  todayStudy: StudyDurationTotalDto;
}
