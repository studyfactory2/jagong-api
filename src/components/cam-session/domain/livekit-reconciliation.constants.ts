export const LIVEKIT_RECONCILIATION_ALERT_PREFIX = 'LIVEKIT_CAMERA_MISSING:';

export function liveKitReconciliationAlertType(trackSid: string): string {
  return `${LIVEKIT_RECONCILIATION_ALERT_PREFIX}${trackSid}`;
}
