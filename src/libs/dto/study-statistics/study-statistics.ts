export class StudyStatisticsWindowDto {
  startsAt: Date;
  endsAtExclusive: Date;
}

export class StudyDurationTotalDto extends StudyStatisticsWindowDto {
  studySeconds: number;
}

export class StudyStatisticsDto {
  generatedAt: Date;
  today: StudyDurationTotalDto;
  currentWeek: StudyDurationTotalDto;
  currentMonth: StudyDurationTotalDto;
}

export class StudyLeaderboardMemberDto {
  rank: number;
  userId: string;
  name: string;
  studySeconds: number;
  isMe: boolean;
}

export class StudyLeaderboardDto {
  generatedAt: Date;
  window: StudyStatisticsWindowDto;
  members: StudyLeaderboardMemberDto[];
}

export class OvernightVoluntaryStudyBlockDto {
  startsAt: Date;
  endsAtExclusive: Date;
  studySeconds: number;
}

export class OvernightVoluntaryStudyReportDto {
  generatedAt: Date;
  date: string;
  userId: string;
  name: string;
  window: StudyStatisticsWindowDto;
  countedThroughAt: Date;
  studySeconds: number;
  studyBlockCount: number;
  longestContinuousStudySeconds: number;
  firstStudyStartedAt: Date | null;
  lastStudyEndedAtExclusive: Date | null;
  blocks: OvernightVoluntaryStudyBlockDto[];
}
