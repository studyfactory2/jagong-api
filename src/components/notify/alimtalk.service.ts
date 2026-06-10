import { Injectable } from '@nestjs/common';

type ConfirmParams = {
  phone: string;
  name: string;
  date: string;
  time: string;
  method: string;
};

@Injectable()
export class AlimtalkService {
  // 예약 확정 알림톡 발송. 자격증공장 템플릿(#{이름}/#{날짜}/#{시간}/#{상담방식}).
  public async sendConsultationConfirm(params: ConfirmParams) {
    const { phone, name, date, time, method } = params;

    const apiKey = process.env.SOLAPI_API_KEY;
    const apiSecret = process.env.SOLAPI_API_SECRET;
    const pfId = process.env.SOLAPI_PF_ID;
    const templateId = process.env.SOLAPI_TEMPLATE_CONFIRM;
    const from = process.env.SOLAPI_SENDER;

    const variables = {
      '#{이름}': name,
      '#{날짜}': date,
      '#{시간}': time,
      '#{상담방식}': method,
    };

    // ── STUB MODE: 키가 아직 없으면 로그만 찍고 통과 ──
    if (!apiKey || !apiSecret || !pfId || !templateId) {
      console.log('[Alimtalk STUB] would send 예약확정 →', phone, variables);
      return { stub: true };
    }

    // ── REAL SEND: 키가 들어오면 동작 (먼저 `npm i solapi`) ──
    try {
      // 변수 specifier(: string)라 TS가 모듈을 정적으로 찾지 않음
      // → solapi 미설치 상태에서도 빌드 OK, 런타임에만 로드.
      const moduleName: string = 'solapi';
      const solapi = (await import(moduleName)) as {
        SolapiMessageService: new (
          apiKey: string,
          apiSecret: string,
        ) => { send: (message: unknown) => Promise<unknown> };
      };
      const service = new solapi.SolapiMessageService(apiKey, apiSecret);
      const res = await service.send({
        to: phone,
        from,
        kakaoOptions: { pfId, templateId, variables },
      });
      console.log('[Alimtalk] sent 예약확정 →', phone);
      return res;
    } catch (err) {
      // 발송 실패가 예약 확정 자체를 막으면 안 됨 → 로그만 남기고 통과
      console.error('[Alimtalk] send failed', err);
      return { error: true };
    }
  }
}
