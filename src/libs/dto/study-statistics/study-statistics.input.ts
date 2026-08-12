import { IsString, Matches } from 'class-validator';

export class GetMonthlyStudyReportInput {
  @IsString()
  @Matches(/^\d{4}-(0[1-9]|1[0-2])$/, {
    message: '월은 YYYY-MM 형식이어야 합니다.',
  })
  month: string;
}

export class GetOvernightVoluntaryStudyInput {
  @IsString()
  @Matches(/^\d{4}-\d{2}-\d{2}$/, {
    message: '날짜는 YYYY-MM-DD 형식이어야 합니다.',
  })
  date: string;
}
