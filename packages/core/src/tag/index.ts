// Pragnatics' own tag, server side (docs/script-tracker.md).
export {
  type CollectorOptions,
  DROP_REASONS,
  type DropReason,
  ENGAGEMENT_EVENT,
  loadTagSite,
  loadTagSites,
  MAX_WAITING,
  pageParts,
  referrerParts,
  TAG_CLICK_IDS,
  type TagClient,
  TagCollector,
  type TagSite,
  VISIT_GAP_MS,
} from "./collector.ts";
export {
  checkTagSettings,
  filtersBots,
  newSiteId,
  SALT_COLUMN,
  SITE_ID,
  TAG_SALT_PERIODS,
  TAG_SETTINGS,
  type TagConfig,
  type TagSaltPeriod,
  tagConfig,
} from "./config.ts";
export { detectClient, deviceOf, isBotAgent, type TagClientInfo } from "./detect.ts";
export {
  GEO_CREDITS,
  GEO_FILE,
  GEO_INFO,
  GEO_SOURCES,
  type GeoCredit,
  type GeoFileInfo,
  GeoLookup,
  type GeoPlace,
  type GeoSettings,
  type GeoSource,
  type GeoStatus,
  openGeoDatabase,
  placeOf,
  readGeoSettings,
} from "./geo.ts";
export {
  isEngageHit,
  parseTagHit,
  TAG_LIMITS,
  type TagHit,
  TagHitInvalid,
  type TagHitType,
  type TagPropValue,
  tagHitSite,
} from "./hit.ts";
export { limitedLog, shortError, sqlState } from "./log-limit.ts";
export { deleteExpiredSalts, periodSalt, saltPeriodKey, visitorHash } from "./visitor.ts";
