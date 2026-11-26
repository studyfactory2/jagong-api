import { Injectable } from '@nestjs/common';
import type { IncomingHttpHeaders } from 'http';
import {
  CamTokenInput,
  GetSessionsInput,
  UpdateWorkroomModeInput,
  WarnStudentInput,
} from '../../libs/dto/cam-session/cam-session.input';
import {
  CamRoomMemberDto,
  CamSessionDto,
  CamTokenDto,
  CamWarningDto,
  WorkroomModeDto,
} from '../../libs/dto/cam-session/cam-session';
import type { JwtPayload } from '../../libs/dto/user/user';
import { CamAlertService } from './services/cam-alert.service';
import { CamQueryService } from './services/cam-query.service';
import { LiveKitCameraBindingService } from './services/livekit-camera-binding.service';
import { LiveKitTokenService } from './services/livekit-token.service';
import { LiveKitWebhookService } from './services/livekit-webhook.service';
import { LiveKitStudyResumeService } from './services/livekit-study-resume.service';
import { MemberAccessRevocationService } from './services/member-access-revocation.service';
import { LiveKitPreviewAccessService } from './services/livekit-preview-access.service';
import { LiveKitWorkroomModeService } from './services/livekit-workroom-mode.service';

@Injectable()
export class CamSessionService {
  constructor(
    private readonly webhook: LiveKitWebhookService,
    private readonly cameraBindings: LiveKitCameraBindingService,
    private readonly queries: CamQueryService,
    private readonly alerts: CamAlertService,
    private readonly tokens: LiveKitTokenService,
    private readonly studyResume: LiveKitStudyResumeService,
    private readonly memberAccessRevocation: MemberAccessRevocationService,
    private readonly previewAccess: LiveKitPreviewAccessService,
    private readonly workroomModes: LiveKitWorkroomModeService,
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

  public async resumeStudyWithVerifiedCamera(userId: string) {
    return await this.studyResume.resumeStudy(userId);
  }

  public async leave(userId: string, participantSid?: string, _slot?: number) {
    return await this.cameraBindings.leave(userId, participantSid, _slot);
  }

  public async getRoomMembers(userId: string): Promise<CamRoomMemberDto[]> {
    return await this.queries.getRoomMembers(userId);
  }

  public async getCameraRoster(authUser: JwtPayload, branchId?: string) {
    return await this.queries.getCameraRoster(authUser, branchId);
  }

  public async issueCamToken(
    userId: string,
    input: CamTokenInput = {},
  ): Promise<CamTokenDto> {
    return await this.tokens.issueCamToken(userId, input);
  }

  public async updateWorkroomMode(
    userId: string,
    input: UpdateWorkroomModeInput,
  ): Promise<WorkroomModeDto> {
    return await this.workroomModes.updateWorkroomMode(userId, input);
  }

  public async getSessions(
    input: GetSessionsInput,
    authUser: JwtPayload,
  ): Promise<CamSessionDto[]> {
    return await this.queries.getSessions(input, authUser);
  }

  public async warnStudent(
    authUser: JwtPayload,
    input: WarnStudentInput,
  ): Promise<CamWarningDto> {
    return await this.alerts.warnStudent(authUser, input);
  }

  public async revokeMemberAccess(userId: string): Promise<void> {
    await Promise.all([
      this.memberAccessRevocation.revokeMemberAccess(userId),
      this.previewAccess.reconcileUserPreviewAccess(userId),
    ]);
  }

  public async reconcileUserPreviewAccess(userId: string): Promise<void> {
    await this.previewAccess.reconcileUserPreviewAccess(userId);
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
