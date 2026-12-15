// Owner notices: the contract (contracts/notice.schema.json), the notice log
// and outbox in notify.db, the FCM phone sender, and Needs you through Tether
// asks. aico-web accepts notices and runs the outbox.

export {
  CHANNELS,
  desktopCard,
  desktopOff,
  headedToPhone,
  NO_CHOICES,
  type NoticeChannel,
  type NoticeChoices,
  silencedEverywhere,
} from './choices'
export {
  b64u,
  channelOf,
  type Device,
  encrypt,
  type FcmConfig,
  FcmSender,
  itemPlaintext,
  type PhoneSender,
  readAccessToken,
  readDevices,
  type SendResult,
} from './fcm'
export {
  type AnsweredAsk,
  type AskPort,
  type AskRequest,
  alertIds,
  isRoutineOminull,
  NeedsYou,
  NOT_ME,
  THAT_WAS_ME,
  type VerdictPort,
} from './needs-you'
export {
  ACTIONS,
  asksOwner,
  asksVerdict,
  KINDS,
  type Notice,
  NoticeError,
  parseNotice,
  SEVERITIES,
} from './notice'
export { Notifier, type NotifierOptions } from './notifier'
export { backoff, Outbox } from './outbox'
export { INTERRUPTS, type Interrupt, PHONE_REASONS, popsUp } from './phone'
export { LAUNCH_SITE, siteType } from './sites'
export {
  type Accepted,
  ANY_PHONE,
  eventId,
  NOTIFY_SCHEMA_VERSION,
  NotifyStore,
  type NotifySyncParts,
  notifyDbPath,
  type StoredNotice,
  SYNC_SETTLE_MS,
  type Via,
} from './store'
export { describeType, NOTICE_TYPES, type NoticeType, typeOf, validTypeId } from './types'
