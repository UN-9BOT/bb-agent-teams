/** Preserve the durable notification key format already written to the outbox. */
export function notificationOperationKey(eventId:string):string {
  return 'notification:' + eventId;
}
