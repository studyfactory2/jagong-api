import { Controller, Post, Get, Body, Param, UseGuards } from '@nestjs/common';
import { BranchService } from './branch.service';
import { RolesGuard } from '../auth/guards/roles.guard';
import { Roles } from '../auth/decorators/roles.decorator';
import { Role } from '@prisma/client';
import {
  CreateBranchInput,
  UpdateBranchInput,
} from '../../libs/dto/branch/branch.input';

@Controller('branches')
export class BranchController {
  constructor(private readonly branchService: BranchService) {}

  @Get()
  public async getBranches() {
    console.log('GET: getBranches');
    return await this.branchService.getBranches();
  }

  /** ADMIN **/
  @Roles(Role.ADMIN)
  @UseGuards(RolesGuard)
  @Post()
  public async createBranch(@Body() input: CreateBranchInput) {
    console.log('POST: createBranch');
    return await this.branchService.createBranch(input);
  }

  @Roles(Role.ADMIN)
  @UseGuards(RolesGuard)
  @Post('update/:id')
  public async updateBranch(
    @Param('id') branchId: string,
    @Body() input: UpdateBranchInput,
  ) {
    console.log('POST: updateBranch');
    return await this.branchService.updateBranch(branchId, input);
  }

  @Roles(Role.ADMIN)
  @UseGuards(RolesGuard)
  @Post('delete/:id')
  public async deleteBranch(@Param('id') branchId: string) {
    console.log('POST: deleteBranch');
    return await this.branchService.deleteBranch(branchId);
  }
}
