import { Role } from '@prisma/client';

export class JwtPayload {
  userId: string;
  name: string;
  role: Role;
  branchId?: string;
}

export class UserDto {
  id: string;
  name: string;
  role: Role;
  branchId?: string;
  examType?: string;
  phone?: string;
  notes?: string;
  isActive: boolean;
  startDate?: Date;
  createdAt: Date;
  updatedAt: Date;
}

export class UsersDto {
  list: UserDto[];
  total: number;
}
