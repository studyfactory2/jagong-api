import { Injectable } from '@nestjs/common';
import type { IncomingHttpHeaders } from 'node:http';
import {
  CheckoutInput,
  ConfirmPaymentInput,
  ConsultationCheckoutInput,
  GetPaymentsInput,
  ManualPaymentInput,
  ManualAmountPaymentInput,
  ManualRefundInput,
  ReplaceConsultationCheckoutInput,
} from '../../libs/dto/membership/membership.input';
import { ConsultationCheckoutService } from './services/consultation-checkout.service';
import { MemberMembershipService } from './services/member-membership.service';
import { MembershipAdminService } from './services/membership-admin.service';
import { MembershipExpirationService } from './services/membership-expiration.service';
import { PaymentConfirmationService } from './services/payment-confirmation.service';
import { MembershipTimelineService } from './services/membership-timeline.service';
import { MembershipPeriodPreviewService } from './services/membership-period-preview.service';
import { MembershipPeriodPreviewInput } from '../../libs/dto/membership/membership-period-preview.input';
import { MembershipPeriodApplyInput } from '../../libs/dto/membership/membership-period-apply.input';
import { MembershipPeriodApplyService } from './services/membership-period-apply.service';
import { MembershipPaidFirstPreviewService } from './services/membership-paid-first-preview.service';
import { MembershipPaidFirstPreviewInput } from '../../libs/dto/membership/membership-paid-first-preview.input';
import { MembershipReviewPreviewInput } from '../../libs/dto/membership/membership-review-preview.input';
import { MembershipReviewPreviewService } from './services/membership-review-preview.service';
import { MembershipReviewApplyInput } from '../../libs/dto/membership/membership-review-apply.input';
import { MembershipReviewApplyService } from './services/membership-review-apply.service';

type UploadFile = { buffer: Buffer; mimetype: string; size: number };

@Injectable()
export class MembershipService {
  constructor(
    private readonly memberMembership: MemberMembershipService,
    private readonly consultationCheckout: ConsultationCheckoutService,
    private readonly membershipAdmin: MembershipAdminService,
    private readonly membershipExpiration: MembershipExpirationService,
    private readonly paymentConfirmation: PaymentConfirmationService,
    private readonly membershipTimeline: MembershipTimelineService,
    private readonly membershipPeriodPreview: MembershipPeriodPreviewService,
    private readonly membershipPeriodApply: MembershipPeriodApplyService,
    private readonly membershipPaidFirstPreview: MembershipPaidFirstPreviewService,
    private readonly membershipReviewPreview: MembershipReviewPreviewService,
    private readonly membershipReviewApply: MembershipReviewApplyService,
  ) {}

  public async getPlans() {
    return await this.memberMembership.getPlans();
  }

  public async getMyMembership(userId: string) {
    return await this.memberMembership.getMyMembership(userId);
  }

  public async getMyPayments(userId: string) {
    return await this.memberMembership.getMyPayments(userId);
  }

  public async checkout(userId: string, input: CheckoutInput) {
    return await this.memberMembership.checkout(userId, input);
  }

  public async confirmPayment(userId: string, input: ConfirmPaymentInput) {
    return await this.memberMembership.confirmPayment(userId, input);
  }

  public async getPublicCheckout(paymentId: string, clientKey = 'unknown') {
    return await this.consultationCheckout.getPublicCheckout(
      paymentId,
      clientKey,
    );
  }

  public async confirmPublicPayment(
    input: ConfirmPaymentInput,
    clientKey = 'unknown',
  ) {
    return await this.consultationCheckout.confirmPublicPayment(
      input,
      clientKey,
    );
  }

  public async handlePortOneWebhook(
    rawBody: string,
    headers: IncomingHttpHeaders,
  ) {
    return await this.paymentConfirmation.handlePortOneWebhook(
      rawBody,
      headers,
    );
  }

  public async createConsultationCheckout(
    adminId: string,
    consultationId: string,
    input: ConsultationCheckoutInput,
  ) {
    return await this.consultationCheckout.createConsultationCheckout(
      adminId,
      consultationId,
      input,
    );
  }

  public async replaceConsultationCheckout(
    adminId: string,
    consultationId: string,
    input: ReplaceConsultationCheckoutInput,
  ) {
    return await this.consultationCheckout.replaceConsultationCheckout(
      adminId,
      consultationId,
      input,
    );
  }

  public async getPayments(input: GetPaymentsInput) {
    return await this.membershipAdmin.getPayments(input);
  }

  public async getMemberTimeline(userId: string) {
    return await this.membershipTimeline.getMemberTimeline(userId);
  }

  public async previewPaidFirst(
    userId: string,
    input: MembershipPaidFirstPreviewInput,
  ) {
    return await this.membershipPaidFirstPreview.preview(userId, input);
  }

  public async previewPeriod(
    adminId: string,
    paymentId: string,
    input: MembershipPeriodPreviewInput,
  ) {
    return await this.membershipPeriodPreview.preview(
      adminId,
      paymentId,
      input,
    );
  }

  public async previewReview(
    adminId: string,
    paymentId: string,
    input: MembershipReviewPreviewInput,
  ) {
    return await this.membershipReviewPreview.preview(
      adminId,
      paymentId,
      input,
    );
  }

  public async applyPeriod(
    adminId: string,
    paymentId: string,
    input: MembershipPeriodApplyInput,
  ) {
    return await this.membershipPeriodApply.apply(adminId, paymentId, input);
  }

  public async applyReview(
    adminId: string,
    paymentId: string,
    input: MembershipReviewApplyInput,
  ) {
    return await this.membershipReviewApply.apply(adminId, paymentId, input);
  }

  public async recordManualPayment(
    confirmedById: string,
    input: ManualPaymentInput,
  ) {
    return await this.membershipAdmin.recordManualPayment(confirmedById, input);
  }

  public async recordManualAmountPayment(
    confirmedById: string,
    input: ManualAmountPaymentInput,
  ) {
    return await this.membershipAdmin.recordManualAmountPayment(
      confirmedById,
      input,
    );
  }

  public async attachReceiptFile(paymentId: string, file?: UploadFile) {
    return await this.membershipAdmin.attachReceiptFile(paymentId, file);
  }

  public async previewRefund(paymentId: string) {
    return await this.membershipAdmin.previewRefund(paymentId);
  }

  public async recordManualRefund(
    refundedById: string,
    paymentId: string,
    input: ManualRefundInput,
  ) {
    return await this.membershipAdmin.recordManualRefund(
      refundedById,
      paymentId,
      input,
    );
  }

  public async notifyExpiring() {
    return await this.membershipExpiration.notifyExpiring();
  }
}
