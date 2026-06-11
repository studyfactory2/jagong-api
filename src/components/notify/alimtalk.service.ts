import { Injectable } from '@nestjs/common';

type ConfirmParams = {
  phone: string;
  name: string;
  date: string;
  time: string;
  method: string;
  link?: string;
};

@Injectable()
export class AlimtalkService {
  public async sendConsultationConfirm(params: ConfirmParams) {
    console.log('send consultation confirm alimtalk');

    const apiKey = process.env.SOLAPI_API_KEY;
    const apiSecret = process.env.SOLAPI_API_SECRET;
    const pfId = process.env.SOLAPI_PF_ID;
    const sender = process.env.SOLAPI_SENDER;
    const templatePhone = process.env.SOLAPI_TEMPLATE_CONFIRM_PHONE;
    const templateVideo = process.env.SOLAPI_TEMPLATE_CONFIRM_VIDEO;

    const isVideo = !!params.link;
    const templateId = isVideo ? templateVideo : templatePhone;
    const variables: Record<string, string> = {
      '#{이름}': params.name,
      '#{날짜}': params.date,
      '#{시간}': params.time,
      '#{상담방식}': params.method,
    };

    if (isVideo) {
      variables['#{링크}'] = params.link;
    }

    if (!apiKey || !apiSecret || !pfId || !sender || !templateId) {
      console.log('[Alimtalk STUB] confirm ->', {
        to: params.phone,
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

      const messageService = new mod.SolapiMessageService(apiKey, apiSecret);
      await messageService.send({
        to: params.phone,
        from: sender,
        kakaoOptions: {
          pfId,
          templateId,
          variables,
        },
      });

      console.log('[Alimtalk] confirm sent ->', params.phone);
      return { ok: true };
    } catch (err) {
      console.error('[Alimtalk] send failed', err);
      return { ok: false };
    }
  }
}
