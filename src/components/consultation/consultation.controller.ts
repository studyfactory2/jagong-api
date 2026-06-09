import {
  Controller,
  Post,
  Get,
  Body,
  Param,
  Query,
  UseGuards,
} from '@nestjs/common';
import { ConsultationService } from './consultation.service';
import { RolesGuard } from '../auth/guards/roles.guard';
import { Roles } from '../auth/decorators/roles.decorator';
import { Role } from '@prisma/client';
import {
  CreateConsultationInput,
  UpdateConsultationInput,
  GetConsultationsInput,
} from '../../libs/dto/consultation/consultation.input';

@Controller('consultations')
export class ConsultationController {
  constructor(private readonly consultationService: ConsultationService) {}

  // ════════════ PUBLIC — anyone can book a consultation ════════════
  @Post()
  public async createConsultation(@Body() input: CreateConsultationInput) {
    console.log('POST: createConsultation');
    return await this.consultationService.createConsultation(input);
  }

  @Get('availability')
  public async getAvailability(@Query('date') date: string) {
    console.log('GET: getAvailability');
    return await this.consultationService.getAvailability(date);
  }

  // ════════════ ADMIN / STAFF ════════════
  @Roles(Role.ADMIN, Role.STAFF)
  @UseGuards(RolesGuard)
  @Get()
  public async getConsultations(@Query() input: GetConsultationsInput) {
    console.log('GET: getConsultations');
    return await this.consultationService.getConsultations(input);
  }

  @Roles(Role.ADMIN, Role.STAFF)
  @UseGuards(RolesGuard)
  @Post('update/:id')
  public async updateConsultation(
    @Param('id') id: string,
    @Body() input: UpdateConsultationInput,
  ) {
    console.log('POST: updateConsultation');
    return await this.consultationService.updateConsultation(id, input);
  }
}
