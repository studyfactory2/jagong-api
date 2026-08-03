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
