import {
  Body,
  BadRequestException,
  Controller,
  Get,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
  Req,
  UploadedFile,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { GoneException } from '@nestjs/common';
import type { Request } from 'express';
import { MembershipService } from './membership.service';
import { MembershipPeriodPreviewInput } from '../../libs/dto/membership/membership-period-preview.input';
import { MembershipPeriodApplyInput } from '../../libs/dto/membership/membership-period-apply.input';
import { MembershipPaidFirstPreviewInput } from '../../libs/dto/membership/membership-paid-first-preview.input';
import { MembershipReviewPreviewInput } from '../../libs/dto/membership/membership-review-preview.input';
import { MembershipReviewApplyInput } from '../../libs/dto/membership/membership-review-apply.input';
import { FreeTrialService } from './services/free-trial.service';
import { AuthGuard } from '../auth/guards/auth.guard';
import { RolesGuard } from '../auth/guards/roles.guard';
import { AuthUser } from '../auth/decorators/auth-user.decorator';
import { Roles } from '../auth/decorators/roles.decorator';
import { Role } from '@prisma/client';
import {
  MemberTransferInput,
  TransferInput,
  ApproveTransferInput,
  ConsultationCheckoutInput,
  ReplaceConsultationCheckoutInput,
  ManualPaymentInput,
  ManualAmountPaymentInput,
  ManualRefundInput,
  GrantFreeTrialInput,
  GetPaymentsInput,
} from '../../libs/dto/membership/membership.input';

@Controller('memberships')
export class MembershipController {
  constructor(
    private readonly membershipService: MembershipService,
    private readonly freeTrialService: FreeTrialService,
  ) {}

  private clientKey(request: Request): string {
    const forwardedFor = request.headers['x-forwarded-for'];
    const value = Array.isArray(forwardedFor)
      ? forwardedFor[0]
      : forwardedFor?.split(',')[0];
    return value?.trim() || request.ip || 'unknown';
  }

  // ════════════ MEMBER ════════════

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

  // Reject every PG channel (including TEST) before any lookup or grant.
  @Post(['checkout', 'confirm', 'public/confirm', 'webhooks/portone'])
  rejectGateway(): never {
    throw new GoneException(
      '온라인 결제가 종료되었습니다. 계좌이체를 이용해주세요.',
    );
  }

  @Roles(Role.MEMBER)
  @UseGuards(RolesGuard)
  @Post('transfers')
  requestTransfer(
    @AuthUser('userId') userId: string,
    @Body() input: MemberTransferInput,
  ) {
    return this.membershipService.requestTransfer(userId, input);
  }

  // ════════════ PUBLIC CHECKOUT (상담 중 결제 링크) ════════════

  @Get('public/:id')
  public async getPublicCheckout(
    @Param('id') id: string,
    @Req() request: Request,
  ) {
    console.log('GET: getPublicCheckout');
    return await this.membershipService.getPublicCheckout(
      id,
      this.clientKey(request),
    );
  }

  @Post('public/consultations/:id/transfer')
  requestImmediateTransfer(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() input: MemberTransferInput,
    @Req() request: Request,
  ) {
    return this.membershipService.requestImmediateTransfer(
      id,
      input,
      this.clientKey(request),
    );
  }

  @Post('public/:id/transfer')
  requestPublicTransfer(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() input: TransferInput,
    @Req() request: Request,
  ) {
    return this.membershipService.requestPublicTransfer(
      id,
      input,
      this.clientKey(request),
    );
  }

  @Roles(Role.ADMIN)
  @UseGuards(RolesGuard)
  @Post('transfers/:id/cancel')
  cancelTransfer(
    @AuthUser('userId') adminId: string,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    return this.membershipService.cancelTransfer(adminId, id);
  }

  @Roles(Role.ADMIN)
  @UseGuards(RolesGuard)
  @Post('transfers/:id/approve')
  approveTransfer(
    @AuthUser('userId') adminId: string,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() input: ApproveTransferInput,
  ) {
    return this.membershipService.approveTransfer(adminId, id, input);
  }

  // ════════════ ADMIN / STAFF ════════════

  @Roles(Role.ADMIN)
  @UseGuards(RolesGuard)
  @Get('members/:userId/timeline')
  public async getMemberTimeline(
    @Param(
      'userId',
      new ParseUUIDPipe({
        version: '4',
        exceptionFactory: () =>
          new BadRequestException('회원 ID 형식이 올바르지 않습니다.'),
      }),
    )
    userId: string,
  ) {
    console.log('GET: getMemberTimeline');
    return await this.membershipService.getMemberTimeline(userId);
  }

  @Roles(Role.ADMIN)
  @UseGuards(RolesGuard)
  @Post('members/:userId/paid-first-preview')
  public async previewPaidFirst(
    @Param(
      'userId',
      new ParseUUIDPipe({
        version: '4',
        exceptionFactory: () =>
          new BadRequestException('회원 ID 형식이 올바르지 않습니다.'),
      }),
    )
    userId: string,
    @Body() input: MembershipPaidFirstPreviewInput,
  ) {
    console.log('POST: previewPaidFirst');
    return await this.membershipService.previewPaidFirst(userId, input);
  }

  @Roles(Role.ADMIN)
  @UseGuards(RolesGuard)
  @Post(':id/period-preview')
  public async previewPeriod(
    @AuthUser('userId') adminId: string,
    @Param(
      'id',
      new ParseUUIDPipe({
        version: '4',
        exceptionFactory: () =>
          new BadRequestException('결제 ID 형식이 올바르지 않습니다.'),
      }),
    )
    paymentId: string,
    @Body() input: MembershipPeriodPreviewInput,
  ) {
    console.log('POST: previewPeriod');
    return await this.membershipService.previewPeriod(
      adminId,
      paymentId,
      input,
    );
  }

  @Roles(Role.ADMIN)
  @UseGuards(RolesGuard)
  @Post(':id/review-preview')
  public async previewReview(
    @AuthUser('userId') adminId: string,
    @Param(
      'id',
      new ParseUUIDPipe({
        version: '4',
        exceptionFactory: () =>
          new BadRequestException('결제 ID 형식이 올바르지 않습니다.'),
      }),
    )
    paymentId: string,
    @Body() input: MembershipReviewPreviewInput,
  ) {
    return await this.membershipService.previewReview(
      adminId,
      paymentId,
      input,
    );
  }

  @Roles(Role.ADMIN)
  @UseGuards(RolesGuard)
  @Post(':id/period-apply')
  public async applyPeriod(
    @AuthUser('userId') adminId: string,
    @Param(
      'id',
      new ParseUUIDPipe({
        version: '4',
        exceptionFactory: () =>
          new BadRequestException('결제 ID 형식이 올바르지 않습니다.'),
      }),
    )
    paymentId: string,
    @Body() input: MembershipPeriodApplyInput,
  ) {
    console.log('POST: applyPeriod');
    return await this.membershipService.applyPeriod(adminId, paymentId, input);
  }

  @Roles(Role.ADMIN)
  @UseGuards(RolesGuard)
  @Post(':id/review-apply')
  public async applyReview(
    @AuthUser('userId') adminId: string,
    @Param(
      'id',
      new ParseUUIDPipe({
        version: '4',
        exceptionFactory: () =>
          new BadRequestException('결제 ID 형식이 올바르지 않습니다.'),
      }),
    )
    paymentId: string,
    @Body() input: MembershipReviewApplyInput,
  ) {
    return await this.membershipService.applyReview(adminId, paymentId, input);
  }

  @Roles(Role.ADMIN)
  @UseGuards(RolesGuard)
  @Post('consultations/:id/checkout')
  public async createConsultationCheckout(
    @AuthUser('userId') adminId: string,
    @Param('id') id: string,
    @Body() input: ConsultationCheckoutInput,
  ) {
    console.log('POST: createConsultationCheckout');
    return await this.membershipService.createConsultationCheckout(
      adminId,
      id,
      input,
    );
  }

  @Roles(Role.ADMIN)
  @UseGuards(RolesGuard)
  @Post('consultations/:id/checkout/replace')
  public async replaceConsultationCheckout(
    @AuthUser('userId') adminId: string,
    @Param('id') id: string,
    @Body() input: ReplaceConsultationCheckoutInput,
  ) {
    console.log('POST: replaceConsultationCheckout');
    return await this.membershipService.replaceConsultationCheckout(
      adminId,
      id,
      input,
    );
  }

  @Roles(Role.ADMIN)
  @UseGuards(RolesGuard)
  @Get()
  public async getPayments(@Query() input: GetPaymentsInput) {
    console.log('GET: getPayments');
    return await this.membershipService.getPayments(input);
  }

  @Roles(Role.ADMIN)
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

  @Roles(Role.ADMIN)
  @UseGuards(RolesGuard)
  @Post('manual-amount')
  public async recordManualAmountPayment(
    @AuthUser('userId') confirmedById: string,
    @Body() input: ManualAmountPaymentInput,
  ) {
    console.log('POST: recordManualAmountPayment');
    return await this.membershipService.recordManualAmountPayment(
      confirmedById,
      input,
    );
  }

  @Roles(Role.ADMIN)
  @UseGuards(RolesGuard)
  @Post('free-trials')
  public async grantFreeTrial(
    @AuthUser('userId') grantedById: string,
    @Body() input: GrantFreeTrialInput,
  ) {
    console.log('POST: grantFreeTrial');
    return await this.freeTrialService.grantFreeTrial(grantedById, input);
  }

  // 영수증 사진 업로드 (multipart, field name: file)
  @Roles(Role.ADMIN)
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

  @Roles(Role.ADMIN)
  @UseGuards(RolesGuard)
  @Get(':id/refund-preview')
  public async previewRefund(@Param('id') id: string) {
    console.log('GET: previewRefund');
    return await this.membershipService.previewRefund(id);
  }

  @Roles(Role.ADMIN)
  @UseGuards(RolesGuard)
  @Post(':id/refund')
  public async recordManualRefund(
    @AuthUser('userId') refundedById: string,
    @Param('id') id: string,
    @Body() input: ManualRefundInput,
  ) {
    console.log('POST: recordManualRefund');
    return await this.membershipService.recordManualRefund(
      refundedById,
      id,
      input,
    );
  }
}
