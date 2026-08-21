import { StudyDurationTotalDto } from '../study-statistics/study-statistics';
import { WorkroomMode } from '../../enums/workroom-mode.enum';

export class CamSessionDto {
  id: string;
  userId: string;
  date: Date;
  slot: number;
  joinedAt: Date;
  leftAt?: Date | null;
  attendanceStatus?: string | null;
  createdAt: Date;
  updatedAt: Date;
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

export class WorkroomModeDto {
  workroomMode: WorkroomMode;
}

export class CamRoomMemberDto {
  id: string;
  name: string;
  examType?: string | null;
  isWorking: boolean;
  joinedAt?: Date | null;
  todayStudy: StudyDurationTotalDto;
}
