import {
  BadRequestException,
  Injectable,
  InternalServerErrorException,
} from '@nestjs/common';

type ConfirmParams = {
  phone: string;
  name: string;
  date: string;
  time: string;
  method: string;
  link?: string;
};

type AlimtalkResult = {
  ok: boolean;
  stub?: boolean;
};

type SolapiConfig = {
  apiKey?: string;
  apiSecret?: string;
  pfId?: string;
  sender?: string;
  templatePhone?: string;
  templateVideo?: string;
};

@Injectable()
export class AlimtalkService {
  public assertConsultationConfirmReady(params: ConfirmParams): void {
    this.buildConfirmMessage(params);
  }

  public async sendConsultationConfirm(
    params: ConfirmParams,
  ): Promise<AlimtalkResult> {
    console.log('send consultation confirm alimtalk');

    const { to, templateId, variables, config } =
      this.buildConfirmMessage(params);

    if (this.hasMissingConfig(config, templateId)) {
      console.log('[Alimtalk STUB] confirm ->', {
        to,
        templateId: templateId ?? '(none)',
        variables,
      });
      return { ok: true, stub: true };
    }

    try {
      const pkg: string = 'solapi';
      const mod = (await import(pkg)) as {
        SolapiMessageService: new (
          key: string,
          secret: string,
        ) => {
          send: (message: unknown) => Promise<unknown>;
        };
      };

      const messageService = new mod.SolapiMessageService(
        config.apiKey as string,
        config.apiSecret as string,
      );
      await messageService.send({
        to,
        from: config.sender,
        type: 'ATA',
        text: this.confirmText(params),
        kakaoOptions: {
          pfId: config.pfId,
          templateId,
          variables,
          disableSms: true,
        },
      });

      console.log('[Alimtalk] confirm sent ->', to);
      return { ok: true };
    } catch (err) {
      console.error('[Alimtalk] send failed', this.errorSummary(err));
      return { ok: false };
    }
  }

  private buildConfirmMessage(params: ConfirmParams): {
    to: string;
    templateId?: string;
    variables: Record<string, string>;
    config: SolapiConfig;
  } {
    const config = this.getConfig();
    const isVideo = params.method === '화상상담' || !!params.link?.trim();
    const templateId = isVideo ? config.templateVideo : config.templatePhone;
    const to = this.normalizePhone(params.phone);

    if (!to) {
      throw new BadRequestException('알림톡을 보낼 연락처가 없습니다.');
    }

    if (isVideo && !params.link?.trim()) {
      throw new BadRequestException(
        '화상상담 알림톡에는 상담 링크가 필요합니다.',
      );
    }

    const variables: Record<string, string> = {
      '#{이름}': params.name,
      '#{날짜}': params.date,
      '#{시간}': params.time,
      '#{상담방식}': params.method,
    };

    if (isVideo) {
      variables['#{링크}'] = params.link as string;
    }

    if (this.hasMissingConfig(config, templateId)) {
      this.assertStubAllowed();
    }

    return { to, templateId, variables, config };
  }

  private getConfig(): SolapiConfig {
    return {
      apiKey: process.env.SOLAPI_API_KEY,
      apiSecret: process.env.SOLAPI_API_SECRET,
      pfId: process.env.SOLAPI_PF_ID,
      sender: process.env.SOLAPI_SENDER,
      templatePhone: process.env.SOLAPI_TEMPLATE_CONFIRM_PHONE,
      templateVideo: process.env.SOLAPI_TEMPLATE_CONFIRM_VIDEO,
    };
  }

  private hasMissingConfig(config: SolapiConfig, templateId?: string): boolean {
    return Boolean(
      !config.apiKey ||
      !config.apiSecret ||
      !config.pfId ||
      !config.sender ||
      !templateId,
    );
  }

  private assertStubAllowed(): void {
    if (process.env.NODE_ENV === 'production') {
      throw new InternalServerErrorException(
        '알림톡 설정이 완료되지 않았습니다. Solapi 환경변수를 확인해주세요.',
      );
    }
  }

  private normalizePhone(phone: string): string {
    return phone.replace(/\D/g, '');
  }

  private confirmText(params: ConfirmParams): string {
    const lines = [
      `${params.name}님, 상담 예약이 확정되었습니다.`,
      `상담일: ${params.date}`,
      `상담시간: ${params.time}`,
      `상담방식: ${params.method}`,
    ];

    if (params.link?.trim()) {
      lines.push(`상담링크: ${params.link.trim()}`);
    }

    return lines.join('\n');
  }

  private errorSummary(err: unknown): unknown {
    if (err instanceof Error) {
      return {
        name: err.name,
        message: err.message,
        stack: err.stack,
        failedMessageList: (err as { failedMessageList?: unknown })
          .failedMessageList,
      };
    }

    return err;
  }
}
