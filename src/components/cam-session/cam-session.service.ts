import { Injectable } from '@nestjs/common';
import type { IncomingHttpHeaders } from 'http';
import {
  AlertInput,
  CamTokenInput,
  GetActiveAlertsInput,
  GetSessionsInput,
  WarnStudentInput,
} from '../../libs/dto/cam-session/cam-session.input';
import {
  ActiveCamAlertDto,
  CamAlertDto,
  CamRoomMemberDto,
  CamSessionDto,
  CamTokenDto,
  CamWarningDto,
} from '../../libs/dto/cam-session/cam-session';
import type { JwtPayload } from '../../libs/dto/user/user';
import { CamAlertService } from './services/cam-alert.service';
import { CamQueryService } from './services/cam-query.service';
import { LiveKitCameraBindingService } from './services/livekit-camera-binding.service';
import { LiveKitTokenService } from './services/livekit-token.service';
import { LiveKitWebhookService } from './services/livekit-webhook.service';

@Injectable()
export class CamSessionService {
  constructor(
    private readonly webhook: LiveKitWebhookService,
    private readonly cameraBindings: LiveKitCameraBindingService,
    private readonly queries: CamQueryService,
    private readonly alerts: CamAlertService,
    private readonly tokens: LiveKitTokenService,
  ) {}

  public async handleLiveKitWebhook(
    rawBody: string,
    headers: IncomingHttpHeaders,
  ) {
    return await this.webhook.handleLiveKitWebhook(rawBody, headers);
  }

  public async join(userId: string, _slot?: number) {
    return await this.queries.join(userId, _slot);
  }

  public async syncAttendance(
    userId: string,
    slot?: number,
  ): Promise<CamSessionDto> {
    return await this.cameraBindings.syncAttendance(userId, slot);
  }

  public async leave(userId: string, participantSid?: string, _slot?: number) {
    return await this.cameraBindings.leave(userId, participantSid, _slot);
  }

  public async logAlert(
    userId: string,
    input: AlertInput,
  ): Promise<CamAlertDto> {
    return await this.alerts.logAlert(userId, input);
  }

  public async resolveMyAlert(
    userId: string,
    alertType?: string,
  ): Promise<CamAlertDto> {
    return await this.alerts.resolveMyAlert(userId, alertType);
  }

  public async getRoomMembers(userId: string): Promise<CamRoomMemberDto[]> {
    return await this.queries.getRoomMembers(userId);
  }

  public async issueCamToken(
    userId: string,
    input: CamTokenInput = {},
  ): Promise<CamTokenDto> {
    return await this.tokens.issueCamToken(userId, input);
  }

  public async getSessions(
    input: GetSessionsInput,
    authUser: JwtPayload,
  ): Promise<CamSessionDto[]> {
    return await this.queries.getSessions(input, authUser);
  }

  public async getActiveAlerts(
    input: GetActiveAlertsInput,
    authUser: JwtPayload,
  ): Promise<ActiveCamAlertDto[]> {
    return await this.alerts.getActiveAlerts(input, authUser);
  }

  public async acknowledgeAlert(
    authUser: JwtPayload,
    id: string,
  ): Promise<CamAlertDto> {
    return await this.alerts.acknowledgeAlert(authUser, id);
  }

  public async warnStudent(
    authUser: JwtPayload,
    input: WarnStudentInput,
  ): Promise<CamWarningDto> {
    return await this.alerts.warnStudent(authUser, input);
  }

  public async pauseReconciledCameraBinding(input: {
    sessionId: string;
    expectedLeftAt: Date | null;
    expectedBindingAt: Date | null;
    userId: string;
    branchId: string | null;
    roomSid: string;
    participantSid: string;
    trackSid: string;
    occurredAt: Date;
  }): Promise<boolean> {
    return await this.cameraBindings.pauseReconciledCameraBinding(input);
  }

  public async deactivateIneligibleReconciledCameraBinding(input: {
    sessionId: string;
    expectedLeftAt: Date | null;
    expectedBindingAt: Date | null;
    expectedTrackSid: string | null;
    userId: string;
    branchId: string | null;
    roomSid: string;
    participantSid: string;
    occurredAt: Date;
  }): Promise<{ leftAt: Date; bindingAt: Date } | null> {
    return await this.cameraBindings.deactivateIneligibleReconciledCameraBinding(
      input,
    );
  }

  public async clearIneligibleReconciledParticipantBinding(input: {
    sessionId: string;
    expectedLeftAt: Date;
    expectedBindingAt: Date;
    userId: string;
    roomSid: string;
    participantSid: string;
    occurredAt: Date;
  }): Promise<boolean> {
    return await this.cameraBindings.clearIneligibleReconciledParticipantBinding(
      input,
    );
  }

  public async resolveReconciledCameraAlerts(input: {
    sessionId: string;
    userId: string;
    userName: string;
    branchId: string | null;
    roomSid: string;
    participantSid: string;
    trackSid: string;
    expectedBindingAt: Date | null;
    returnedAt: Date;
  }): Promise<boolean> {
    return await this.cameraBindings.resolveReconciledCameraAlerts(input);
  }

  public async restoreReconciledCameraBinding(input: {
    sessionId: string;
    expectedLeftAt: Date | null;
    expectedBindingAt: Date | null;
    userId: string;
    branchId: string | null;
    roomSid: string;
    participantSid: string;
    trackSid: string;
    occurredAt: Date;
  }): Promise<Date | null> {
    return await this.cameraBindings.restoreReconciledCameraBinding(input);
  }

  public async adoptReconciledCameraTrack(input: {
    sessionId: string;
    expectedLeftAt: Date | null;
    expectedBindingAt: Date | null;
    userId: string;
    branchId: string | null;
    roomSid: string;
    participantSid: string;
    trackSid: string;
    occurredAt: Date;
  }): Promise<Date | null> {
    return await this.cameraBindings.adoptReconciledCameraTrack(input);
  }

  public async switchReconciledCameraTrack(input: {
    sessionId: string;
    expectedLeftAt: Date | null;
    expectedBindingAt: Date | null;
    userId: string;
    branchId: string | null;
    roomSid: string;
    participantSid: string;
    previousTrackSid: string;
    nextTrackSid: string;
    occurredAt: Date;
  }): Promise<Date | null> {
    return await this.cameraBindings.switchReconciledCameraTrack(input);
  }

  public async switchReconciledParticipantBinding(input: {
    sessionId: string;
    expectedLeftAt: Date | null;
    expectedBindingAt: Date | null;
    userId: string;
    branchId: string | null;
    roomSid: string;
    previousParticipantSid: string;
    nextParticipantSid: string;
    previousTrackSid: string | null;
    nextTrackSid: string;
    occurredAt: Date;
  }): Promise<Date | null> {
    return await this.cameraBindings.switchReconciledParticipantBinding(input);
  }
}
