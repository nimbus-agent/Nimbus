// Which loader reads each config section, for `config explain`.

import { loadMultimodalConfig } from "../multimodal/multimodal-config.ts";
import { sourceMappingFor } from "../sources/source-mapping.ts";
import { loadAccessReviewConfig } from "./access-review-toml.ts";
import { loadNimbusAnomalyFromConfigDir } from "./anomaly-toml.ts";
import { loadAwsSecurityConfig } from "./aws-security-toml.ts";
import { loadAzureDevopsConfig } from "./azure-devops-toml.ts";
import { loadNimbusBriefingFromConfigDir } from "./briefing-toml.ts";
import { loadNimbusClipsFromConfigDir } from "./clips-toml.ts";
import { loadNimbusDepsFromConfigDir } from "./deps-toml.ts";
import { loadNimbusFilesystemRootsFromConfigDir } from "./filesystem-toml.ts";
import { loadNimbusCostFromConfigDir, loadNimbusFinopsFromConfigDir } from "./finops-toml.ts";
import { loadNimbusFlagsFromConfigDir } from "./flags-toml.ts";
import { loadNimbusFleetFromConfigDir } from "./fleet-toml.ts";
import { loadNimbusIacDriftFromConfigDir } from "./iac-drift-toml.ts";
import { loadNimbusIacFromConfigDir } from "./iac-toml.ts";
import { loadNimbusIncidentPredictFromConfigDir } from "./incident-predict-toml.ts";
import { loadNimbusIncidentScribeFromConfigDir } from "./incident-scribe-toml.ts";
import { loadNimbusIncidentFromConfigDir } from "./incident-toml.ts";
import { loadNimbusIndexFromConfigDir } from "./index-toml.ts";
import { loadNimbusMcpSinkFromConfigDir } from "./mcp-sink-toml.ts";
import { loadNimbusMemoryFromConfigDir } from "./memory-toml.ts";
import { loadNimbusMondayFromConfigDir } from "./monday-toml.ts";
import { loadNimbusMonitoringFromConfigDir } from "./monitoring-toml.ts";
import {
  loadNimbusAgentsFromConfigDir,
  loadNimbusAuditFromConfigDir,
  loadNimbusAutomationFromConfigDir,
  loadNimbusBriefsFromConfigDir,
  loadNimbusChatopsFromConfigDir,
  loadNimbusCodeExecutionFromConfigDir,
  loadNimbusComputerUseFromConfigDir,
  loadNimbusConnectorsFromConfigDir,
  loadNimbusDecisionsFromConfigDir,
  loadNimbusDoraFromConfigDir,
  loadNimbusEmbeddingFromConfigDir,
  loadNimbusExtensionsFromConfigDir,
  loadNimbusFederationFromConfigDir,
  loadNimbusGithubFromConfigDir,
  loadNimbusGlossaryFromConfigDir,
  loadNimbusGuardFromConfigDir,
  loadNimbusIdentityFromConfigDir,
  loadNimbusLanFromConfigDir,
  loadNimbusLlmFromConfigDir,
  loadNimbusNegotiateFromConfigDir,
  loadNimbusOwnershipFromConfigDir,
  loadNimbusPagerdutyFromConfigDir,
  loadNimbusPersonaFromConfigDir,
  loadNimbusPreflightFromConfigDir,
  loadNimbusPremortemFromConfigDir,
  loadNimbusQuorumFromConfigDir,
  loadNimbusScimFromConfigDir,
  loadNimbusSecurityFromConfigDir,
  loadNimbusServiceConfigsFromConfigDir,
  loadNimbusShareHttpSink,
  loadNimbusTimeFromConfigDir,
  loadNimbusToolGenerationFromConfigDir,
  loadNimbusTribalFromConfigDir,
  loadNimbusUpdaterFromConfigDir,
  loadNimbusUserFromConfigDir,
  loadNimbusVoiceFromConfigDir,
} from "./nimbus-toml.ts";
import { loadNimbusDiscordFromConfigDir } from "./nimbus-toml-discord.ts";
import { loadGlossaryManualFromConfigDir } from "./nimbus-toml-glossary-terms.ts";
import { loadNimbusWorkdayFromConfigDir } from "./nimbus-toml-workday.ts";
import { loadNimbusNotificationsFromConfigDir } from "./notifications-toml.ts";
import { loadNimbusOncallPushFromConfigDir } from "./oncall-push-toml.ts";
import { loadNimbusOpenapiFromConfigDir } from "./openapi-section.ts";
import { loadNimbusOrchestrationFromConfigDir } from "./orchestration-toml.ts";
import { loadPostureTargetsFromConfigDir } from "./posture-toml.ts";
import { loadNimbusPreflightRiskFromConfigDir } from "./preflight-risk-toml.ts";
import { loadNimbusSessionFromConfigDir } from "./session-toml.ts";
import { loadNimbusStandingFromConfigDir } from "./standing-toml.ts";
import { loadSupplyChainConfig } from "./supply-chain-toml.ts";
import { loadNimbusTelemetryFromConfigDir } from "./telemetry-toml.ts";
import { loadNimbusTrivyFromConfigDir } from "./trivy-toml.ts";
import { loadNimbusWatcherChatopsFromConfigDir } from "./watcher-chatops-toml.ts";

/** Each section id (as `sectionFallback` keys it) mapped to its loader; every id a fallback sink uses is here. */
export const SECTION_LOADERS: Readonly<Record<string, (configDir: string) => unknown>> = {
  agents: loadNimbusAgentsFromConfigDir,
  audit: loadNimbusAuditFromConfigDir,
  automation: loadNimbusAutomationFromConfigDir,
  briefing: loadNimbusBriefingFromConfigDir,
  briefs: loadNimbusBriefsFromConfigDir,
  chatops: loadNimbusChatopsFromConfigDir,
  clips: loadNimbusClipsFromConfigDir,
  "ci.service": loadNimbusServiceConfigsFromConfigDir,
  code_execution: loadNimbusCodeExecutionFromConfigDir,
  computer_use: loadNimbusComputerUseFromConfigDir,
  connectors: loadNimbusConnectorsFromConfigDir,
  cost: loadNimbusCostFromConfigDir,
  "connectors.discord": loadNimbusDiscordFromConfigDir,
  "connectors.workday": loadNimbusWorkdayFromConfigDir,
  decisions: loadNimbusDecisionsFromConfigDir,
  deps: loadNimbusDepsFromConfigDir,
  embedding: loadNimbusEmbeddingFromConfigDir,
  extensions: loadNimbusExtensionsFromConfigDir,
  federation: loadNimbusFederationFromConfigDir,
  finops: loadNimbusFinopsFromConfigDir,
  "federation.preflight": loadNimbusPreflightFromConfigDir,
  "filesystem.roots": loadNimbusFilesystemRootsFromConfigDir,
  flags: loadNimbusFlagsFromConfigDir,
  fleet: loadNimbusFleetFromConfigDir,
  github: loadNimbusGithubFromConfigDir,
  guard: loadNimbusGuardFromConfigDir,
  glossary: loadNimbusGlossaryFromConfigDir,
  "glossary.terms": loadGlossaryManualFromConfigDir,
  "hitl.quorum": loadNimbusQuorumFromConfigDir,
  identity: loadNimbusIdentityFromConfigDir,
  incident: loadNimbusIncidentFromConfigDir,
  "incident.expect": loadNimbusIncidentPredictFromConfigDir,
  "incident.scribe": loadNimbusIncidentScribeFromConfigDir,
  monitoring: loadNimbusMonitoringFromConfigDir,
  index: loadNimbusIndexFromConfigDir,
  lan: loadNimbusLanFromConfigDir,
  llm: loadNimbusLlmFromConfigDir,
  mcp_sink: loadNimbusMcpSinkFromConfigDir,
  memory: loadNimbusMemoryFromConfigDir,
  monday: loadNimbusMondayFromConfigDir,
  "metrics.dora": loadNimbusDoraFromConfigDir,
  multimodal: loadMultimodalConfig,
  negotiate: loadNimbusNegotiateFromConfigDir,
  notifications: (configDir) => loadNimbusNotificationsFromConfigDir(configDir),
  "oncall.push": loadNimbusOncallPushFromConfigDir,
  orchestration: loadNimbusOrchestrationFromConfigDir,
  openapi: loadNimbusOpenapiFromConfigDir,
  ownership: loadNimbusOwnershipFromConfigDir,
  pagerduty: loadNimbusPagerdutyFromConfigDir,
  persona: (configDir) => loadNimbusPersonaFromConfigDir(configDir),
  posture: loadPostureTargetsFromConfigDir,
  "preflight.risk": loadNimbusPreflightRiskFromConfigDir,
  premortem: loadNimbusPremortemFromConfigDir,
  scim: loadNimbusScimFromConfigDir,
  security: loadNimbusSecurityFromConfigDir,
  sources: (configDir) => sourceMappingFor(configDir),
  session: loadNimbusSessionFromConfigDir,
  standing: loadNimbusStandingFromConfigDir,
  "share.http_sink": loadNimbusShareHttpSink,
  telemetry: loadNimbusTelemetryFromConfigDir,
  time: loadNimbusTimeFromConfigDir,
  tool_generation: loadNimbusToolGenerationFromConfigDir,
  tribal: loadNimbusTribalFromConfigDir,
  trivy: loadNimbusTrivyFromConfigDir,
  updater: loadNimbusUpdaterFromConfigDir,
  user: loadNimbusUserFromConfigDir,
  supply_chain: loadSupplyChainConfig,
  access_review: loadAccessReviewConfig,
  aws_security: loadAwsSecurityConfig,
  azure_devops: loadAzureDevopsConfig,
  voice: loadNimbusVoiceFromConfigDir,
  iac: loadNimbusIacFromConfigDir,
  "iac.drift": loadNimbusIacDriftFromConfigDir,
  "watcher.anomaly": loadNimbusAnomalyFromConfigDir,
  "watcher.chatops": loadNimbusWatcherChatopsFromConfigDir,
};
