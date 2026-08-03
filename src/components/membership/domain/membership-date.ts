import { BadRequestException } from '@nestjs/common';
import { parseSeoulDateOnly } from '../../../libs/seoul-time';

export function parseMembershipDateOnly(
  value: string,
  fieldName = '시작일',
): Date {
  const date = parseSeoulDateOnly(value);
  if (!date) {
    throw new BadRequestException(`${fieldName} 형식이 올바르지 않습니다.`);
  }

  return date;
}
