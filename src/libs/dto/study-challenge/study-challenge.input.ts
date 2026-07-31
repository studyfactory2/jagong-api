import { Equals, IsBoolean, IsString, MaxLength } from 'class-validator';

export class JoinStudyChallengeInput {
  @IsBoolean()
  @Equals(true, { message: '공부 도전 규칙에 동의해야 참여할 수 있습니다.' })
  acceptedRules: boolean;

  @IsString()
  @MaxLength(40)
  rulesVersion: string;
}
