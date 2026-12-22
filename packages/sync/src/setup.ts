// Adding connectors to a project and changing a project's key, shared by the
// CLI (connector add-* and set-*) and the API (POST /api/projects/:project/
// connectors, …/check and …/:connector/key). Every add and key change checks
// the key live with the service first; a connector already in Pragnatics is linked
// only after that check with this project's own key. Keys are stored encrypted in connector_credentials and never
// appear in a message, an answer or the audit log.

export {
  AD_KEY_FIELDS,
  adCurrency,
  adSecret,
  isAdKey,
  OWNER_CURRENCY_TYPES,
} from "./setup/ad-networks.ts";
export { addConnector } from "./setup/add.ts";
export type { PageRulesSuggestion } from "./setup/check.ts";
export { checkSetup, suggestPageRules } from "./setup/check.ts";
export type { AddressLookup, AdReport, SetupClients } from "./setup/clients.ts";
export { serviceClients } from "./setup/clients.ts";
export type { AddInput, AddOptions, AdKey, CheckInput, KeyInput } from "./setup/input.ts";
export { ga4PropertyId, repoName, umamiWebsiteId } from "./setup/input.ts";
export type { ConnectorItem } from "./setup/list.ts";
export { listConnectors } from "./setup/list.ts";
export {
  canReadTraffic,
  checkBingSite,
  checkGa4Property,
  checkGscSite,
  checkUmami,
  ga4Help,
  githubAccess,
} from "./setup/live-checks.ts";
export {
  assertNameFree,
  CONNECTOR_NAME_MAX,
  connectorName,
  defaultName,
  lockConnectorNames,
} from "./setup/names.ts";
export type { AddResult } from "./setup/place.ts";
export type { SetupType } from "./setup/problems.ts";
export {
  AlreadyInProject,
  NameTaken,
  PageRulesDiffer,
  SETUP_TYPES,
  SetupProblem,
} from "./setup/problems.ts";
export { projectConnector, setConnectorKey } from "./setup/set-key.ts";
export {
  assertPublicUmami,
  assertUmamiVersion,
  checkUmamiAddress,
  DEFAULT_PROPERTIES_DAYS,
  localHost,
  umamiPropertiesDays,
  umamiUrl,
  withScheme,
} from "./setup/umami.ts";
