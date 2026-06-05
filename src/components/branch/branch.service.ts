import {
  Injectable,
  BadRequestException,
  NotFoundException,
} from '@nestjs/common';
import { PrismaService } from '../../database/prisma.service';
import {
  CreateBranchInput,
  UpdateBranchInput,
} from '../../libs/dto/branch/branch.input';
import { BranchDto } from '../../libs/dto/branch/branch';

@Injectable()
export class BranchService {
  constructor(private readonly prisma: PrismaService) {}

  public async getBranches(): Promise<BranchDto[]> {
    return this.prisma.branch.findMany({
      where: { isActive: true },
      orderBy: { name: 'asc' },
    });
  }

  /** ADMIN **/
  public async createBranch(input: CreateBranchInput): Promise<BranchDto> {
    const { name, location } = input;

    const exists = await this.prisma.branch.findUnique({ where: { name } });
    if (exists) {
      throw new BadRequestException('이미 존재하는 지점입니다');
    }

    return this.prisma.branch.create({ data: { name, location } });
  }

  public async updateBranch(
    branchId: string,
    input: UpdateBranchInput,
  ): Promise<BranchDto> {
    const branch = await this.prisma.branch.findUnique({
      where: { id: branchId },
    });
    if (!branch) {
      throw new NotFoundException('지점을 찾을 수 없습니다');
    }

    return this.prisma.branch.update({
      where: { id: branchId },
      data: { ...input },
    });
  }

  public async deleteBranch(branchId: string): Promise<BranchDto> {
    const branch = await this.prisma.branch.findUnique({
      where: { id: branchId },
    });
    if (!branch) {
      throw new NotFoundException('지점을 찾을 수 없습니다');
    }

    return this.prisma.branch.update({
      where: { id: branchId },
      data: { isActive: false },
    });
  }
}
