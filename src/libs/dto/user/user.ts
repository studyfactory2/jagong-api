import { MemberStatus, Role } from '@prisma/client';

export class JwtPayload {
  userId: string;
  name: string;
  role: Role;
  branchId?: string | null;
}

export class UserDto {
  id: string;
  name: string;
  role: Role;
  branchId?: string | null;
  age?: number | null;
  examType?: string | null;
  prepDuration?: string | null;
  displayOrder?: number | null;
  phone?: string | null;
  residenceArea?: string | null;
  email?: string | null;
  notes?: string | null;
  isActive: boolean;
  memberStatus: MemberStatus;
  startDate?: Date | null;
  membershipEnd?: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

export class UsersDto {
  list: UserDto[];
  total: number;
}
