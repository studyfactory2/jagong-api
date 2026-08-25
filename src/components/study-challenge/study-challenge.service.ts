import { Injectable } from '@nestjs/common';
import {
  AdminEnrollStudyChallengeInput,
  JoinStudyChallengeInput,
} from '../../libs/dto/study-challenge/study-challenge.input';
import { StudyChallengeEnrollmentService } from './services/study-challenge-enrollment.service';
import { StudyChallengeMemberQueryService } from './services/study-challenge-member-query.service';

@Injectable()
export class StudyChallengeService {
  constructor(
    private readonly memberQuery: StudyChallengeMemberQueryService,
    private readonly enrollment: StudyChallengeEnrollmentService,
  ) {}

  public async getMyChallengeStatus(userId: string) {
    return await this.memberQuery.getStatus(userId);
  }

  public async joinChallenge(userId: string, input: JoinStudyChallengeInput) {
    return await this.enrollment.joinChallenge(userId, input);
  }

  public async enrollChallengeForAdmin(
    adminUserId: string,
    userId: string,
    input: AdminEnrollStudyChallengeInput,
  ) {
    return await this.enrollment.enrollChallengeForAdmin(
      adminUserId,
      userId,
      input,
    );
  }
}
