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

export class AdminCameraWeeklyStudyMemberDto {
  userId: string;
  studySeconds: number;
  todayStudySeconds: number;
  currentWeekStudySeconds: number;
  previousWeekStudySeconds: number;
}

export class AdminCameraWeeklyStudyDto {
  generatedAt: Date;
  window: StudyStatisticsWindowDto;
  windows: {
    today: StudyStatisticsWindowDto;
    currentWeek: StudyStatisticsWindowDto;
    previousWeek: StudyStatisticsWindowDto;
  };
  members: AdminCameraWeeklyStudyMemberDto[];
}

export class MonthlyStudyDayDto {
  date: string;
  studySeconds: number;
}

export class MonthlyStudyWeekDto {
  startsOn: string;
  endsOnInclusive: string;
  studySeconds: number;
}

export class MonthlyStudyReportDto {
  generatedAt: Date;
  countedThroughAt: Date;
  month: string;
  window: StudyStatisticsWindowDto;
  days: MonthlyStudyDayDto[];
  weeks: MonthlyStudyWeekDto[];
  monthStudySeconds: number;
}

export class WeeklyStudyHistoryWeekDto extends StudyDurationTotalDto {
  startsOn: string;
  endsOnInclusive: string;
  countedThroughAt: Date;
  isCurrentWeek: boolean;
}

export class WeeklyStudyHistoryDto {
  userId: string;
  generatedAt: Date;
  timeZone: 'Asia/Seoul';
  readOnly: true;
  historyStartsOn: string;
  limit: number;
  hasMore: boolean;
  nextBefore: string | null;
  weeks: WeeklyStudyHistoryWeekDto[];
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
