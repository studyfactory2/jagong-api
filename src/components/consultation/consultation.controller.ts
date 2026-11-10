import {
  Controller,
  Post,
  Get,
  Body,
  Param,
  ParseUUIDPipe,
  Query,
  UseGuards,
} from '@nestjs/common';
import { ConsultationService } from './consultation.service';
import { RolesGuard } from '../auth/guards/roles.guard';
import { Roles } from '../auth/decorators/roles.decorator';
import { AuthUser } from '../auth/decorators/auth-user.decorator';
import type { JwtPayload } from '../../libs/dto/user/user';
import { Role } from '@prisma/client';
import {
  CreateConsultationFeedbackInput,
  CreateConsultationInput,
  GetConsultationsInput,
  UpdateConsultationInput,
} from '../../libs/dto/consultation/consultation.input';
import { PolicyConsentContext } from '../policy/decorators/consent-context.decorator';
import type { ConsentContext } from '../../libs/dto/policy/policy';

@Controller('consultations')
export class ConsultationController {
  constructor(private readonly consultationService: ConsultationService) {}

  // ════════════ PUBLIC — anyone can book a consultation ════════════
  @Post()
  public async createConsultation(
    @Body() input: CreateConsultationInput,
    @PolicyConsentContext() consentContext: ConsentContext,
  ) {
    console.log('POST: createConsultation');
    return await this.consultationService.createConsultation(
      input,
      consentContext,
    );
  }

  @Get('availability')
  public async getAvailability(@Query('date') date: string) {
    console.log('GET: getAvailability');
    return await this.consultationService.getAvailability(date);
  }

  @Post(':id/feedback')
  public async createFeedback(
    @Param('id') id: string,
    @Body() input: CreateConsultationFeedbackInput,
  ) {
    console.log('POST: createFeedback');
    return await this.consultationService.createFeedback(id, input);
  }

  // ════════════ ADMIN / STAFF ════════════
  @Roles(Role.ADMIN)
  @UseGuards(RolesGuard)
  @Get()
  public async getConsultations(@Query() input: GetConsultationsInput) {
    console.log('GET: getConsultations');
    return await this.consultationService.getConsultations(input);
  }

  @Roles(Role.ADMIN)
  @UseGuards(RolesGuard)
  @Get('feedbacks')
  public async getFeedbacks() {
    console.log('GET: getFeedbacks');
    return await this.consultationService.getFeedbacks();
  }

  @Roles(Role.ADMIN)
  @UseGuards(RolesGuard)
  @Post(':id/read')
  public async markConsultationRead(
    @AuthUser() authUser: JwtPayload,
    @Param('id', new ParseUUIDPipe({ version: '4' })) id: string,
  ) {
    console.log('POST: markConsultationRead');
    return await this.consultationService.markConsultationRead(id, authUser);
  }

  @Roles(Role.ADMIN)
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
