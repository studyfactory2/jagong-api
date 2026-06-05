export class TimetableDto {
  id: string;
  slot: number;
  label: string;
  startTime: string;
  endTime: string;
  duration: number;
  isBreak: boolean;
  messages: string[];
  createdAt: Date;
  updatedAt: Date;
}
