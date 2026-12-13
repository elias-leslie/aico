// context.db: memories, prompts, roles with their launch rows, context budgets,
// project permissions and the models the launch policy names; route() answers
// `models route`; deliver() builds each session's context.

export { routeFacts, usageSignature } from '@aico/usage'
export {
  type AuditCheckKind,
  type AuditFinding,
  type AuditOptions,
  type AuditSeverity,
  auditContext,
  DEFAULT_STALE_REFS,
  formatAuditReport,
  type NeverCutBudgetReport,
  type PromptAuditReport,
  type StaleRefRule,
} from './audit'
export { CONTEXT_COMMANDS, type ContextCliIo, runContextCli } from './cli'
export {
  bindContextSession,
  budgetHint,
  COST,
  type CostDelivery,
  estimatedTokens,
  type InventoryItem,
  observeDelivery,
  recentDeliveries,
  recordContextFill,
  tokenBudget,
  type UseEvent,
  unusedItems,
} from './cost'
export { contextDbPath, contextSignature, type Database, openContext } from './db'
export {
  type Activity,
  DELIVERY,
  type DeliverRequest,
  type Delivery,
  deliver,
  deliveryTools,
  readToolUsage,
  recordDelivery,
  type Section,
  type Source,
  setDeliveryTool,
  toolId,
} from './deliver'
export { ContextEditError, contextCatalog, editPrompt, editRole } from './editor'
export { type LaunchPolicy, loadPolicy } from './launch'
export {
  addMemory,
  deleteMemory,
  type Found,
  getMemories,
  importMemories,
  listMemories,
  type Memory,
  searchMemories,
} from './memory'
export {
  Catalog,
  type CatalogModel,
  type CatalogOptions,
  DISCOVERED_MODELS_FILENAME,
  type DiscoveredModelEntry,
  type DiscoveredModelInput,
  type DiscoveredModelsFile,
  discoveredModelsPath,
  isModelNew,
  MODELS,
  type Model,
  mergeDiscoveredModels,
  NEW_MODEL_BADGE_DAYS,
  NEW_MODEL_BADGE_MS,
  readDiscoveredModels,
  readModelListings,
  writeDiscoveredModels,
} from './models'
export { getPrompt, listPrompts, type Prompt } from './prompts'
export {
  applyReplica,
  exportReplica,
  readReplicaState,
  replicaHash,
  replicaStatePath,
  schemaVersion,
} from './replica'
export { type Facts, modelUsage, type RoutePayload, route, type Usage } from './route'
