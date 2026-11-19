import { LeaveType, LeaveStatus } from '@prisma/client';

export class LeaveDto {
  id: string;
  userId: string;
  date: Date;
  leaveType: LeaveType;
  reason?: string | null;
  status: LeaveStatus;
  createdAt: Date;
  updatedAt: Date;
  originalSlots?: number[];
  effectiveSlots?: number[];
  cancelledSlots?: number[];
}
