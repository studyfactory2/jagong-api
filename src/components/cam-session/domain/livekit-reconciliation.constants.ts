export const LIVEKIT_RECONCILIATION_ALERT_PREFIX = 'LIVEKIT_CAMERA_MISSING:';

export const LIVEKIT_RECONCILIATION_PUBLIC_ALERT_TYPE = 'CAMERA_OFF';

export function liveKitReconciliationAlertType(trackSid: string): string {
  return `${LIVEKIT_RECONCILIATION_ALERT_PREFIX}${trackSid}`;
}

export function isLiveKitReconciliationAlert(alertType: string): boolean {
  return alertType.startsWith(LIVEKIT_RECONCILIATION_ALERT_PREFIX);
}
