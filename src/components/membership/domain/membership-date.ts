import { BadRequestException } from '@nestjs/common';
import { parseSeoulDateOnly } from '../../../libs/seoul-time';

export function parseMembershipDateOnly(value: string): Date {
  const date = parseSeoulDateOnly(value);
  if (!date) {
    throw new BadRequestException('시작일 형식이 올바르지 않습니다.');
  }

  return date;
}
