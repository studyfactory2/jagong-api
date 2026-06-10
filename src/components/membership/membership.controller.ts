import {
  Body,
  BadRequestException,
  Controller,
  Get,
  Param,
  Post,
  Query,
  UploadedFile,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { MembershipService } from './membership.service';
import { AuthGuard } from '../auth/guards/auth.guard';
import { RolesGuard } from '../auth/guards/roles.guard';
import { AuthUser } from '../auth/decorators/auth-user.decorator';
import { Roles } from '../auth/decorators/roles.decorator';
import { Role } from '@prisma/client';
import {
  CheckoutInput,
  ConfirmPaymentInput,
  ManualPaymentInput,
  GetPaymentsInput,
} from '../../libs/dto/membership/membership.input';

@Controller('memberships')
export class MembershipController {
  constructor(private readonly membershipService: MembershipService) {}

  // ════════════ MEMBER ════════════

  @UseGuards(AuthGuard)
  @Get('plans')
  public async getPlans() {
    console.log('GET: getPlans');
    return await this.membershipService.getPlans();
  }

  @UseGuards(AuthGuard)
  @Get('me')
  public async getMyMembership(@AuthUser('userId') userId: string) {
    console.log('GET: getMyMembership');
    return await this.membershipService.getMyMembership(userId);
  }

  @UseGuards(AuthGuard)
  @Get('me/payments')
  public async getMyPayments(@AuthUser('userId') userId: string) {
    console.log('GET: getMyPayments');
    return await this.membershipService.getMyPayments(userId);
  }

  @UseGuards(AuthGuard)
  @Post('checkout')
  public async checkout(
    @AuthUser('userId') userId: string,
    @Body() input: CheckoutInput,
  ) {
    console.log('POST: checkout');
    return await this.membershipService.checkout(userId, input);
  }

  @UseGuards(AuthGuard)
  @Post('confirm')
  public async confirmPayment(
    @AuthUser('userId') userId: string,
    @Body() input: ConfirmPaymentInput,
  ) {
    console.log('POST: confirmPayment');
    return await this.membershipService.confirmPayment(userId, input);
  }

  // ════════════ ADMIN / STAFF ════════════

  @Roles(Role.ADMIN, Role.STAFF)
  @UseGuards(RolesGuard)
  @Get()
  public async getPayments(@Query() input: GetPaymentsInput) {
    console.log('GET: getPayments');
    return await this.membershipService.getPayments(input);
  }

  @Roles(Role.ADMIN, Role.STAFF)
  @UseGuards(RolesGuard)
  @Post('manual')
  public async recordManualPayment(
    @AuthUser('userId') confirmedById: string,
    @Body() input: ManualPaymentInput,
  ) {
    console.log('POST: recordManualPayment');
    return await this.membershipService.recordManualPayment(
      confirmedById,
      input,
    );
  }

  // 영수증 사진 업로드 (multipart, field name: file)
  @Roles(Role.ADMIN, Role.STAFF)
  @UseGuards(RolesGuard)
  @Post(':id/receipt')
  @UseInterceptors(
    FileInterceptor('file', {
      limits: { fileSize: 5 * 1024 * 1024 },
      fileFilter: (_req, file, callback) => {
        if (
          !['image/jpeg', 'image/png', 'image/webp'].includes(file.mimetype)
        ) {
          callback(
            new BadRequestException('이미지 파일만 업로드할 수 있습니다.'),
            false,
          );
          return;
        }
        callback(null, true);
      },
    }),
  )
  public async attachReceipt(
    @Param('id') id: string,
    @UploadedFile()
    file: {
      buffer: Buffer;
      mimetype: string;
      size: number;
      originalname?: string;
    },
  ) {
    console.log('POST: attachReceipt');
    return await this.membershipService.attachReceiptFile(id, file);
  }

  @Roles(Role.ADMIN, Role.STAFF)
  @UseGuards(RolesGuard)
  @Get(':id/refund-preview')
  public async previewRefund(@Param('id') id: string) {
    console.log('GET: previewRefund');
    return await this.membershipService.previewRefund(id);
  }

  @Roles(Role.ADMIN, Role.STAFF)
  @UseGuards(RolesGuard)
  @Post(':id/refund')
  public async refundPayment(@Param('id') id: string) {
    console.log('POST: refundPayment');
    return await this.membershipService.refundPayment(id);
  }
}
