// The only public surface of harness/ (invariant 9: nothing else imports Pi).
export type { ConversationHarness, InputPlacement, RunState } from './open.ts';
export type { ProjectedView } from './projection.ts';
export { approvalTextForYou } from './projection.ts';
export { ConversationBroken, HarnessPool, conversationFile, type RunEvent } from './pool.ts';
export { COMPACTION_ROOM_CAP, compactionRoomCapOf } from './compaction.ts';
export { memoryExtraReserve } from './memory-reserve.ts';
export { createMemoryTool, MEMORY_TOOL_NAME } from './memory-tool.ts';
export { validateToolHandOffs } from './tool-bridge.ts';
export { createScriptedModels } from './scripted-model.ts';
export {
  addOpenRouter,
  isNoEndpointsError,
  NO_PRIVATE_HOST,
  OPENROUTER_MODEL,
  OPENROUTER_ROUTING,
  OpenRouterModels,
} from './models.ts';
export {
  fetchOpenRouterModels,
  keyProblemMessage,
  modelInfoOf,
  OPENROUTER_KEY_PAGE,
  openRouterModelId,
  problemOfStatus,
  runKeyTest,
  testOpenRouterKey,
  MODEL_LIST_TTL_MS,
  type OpenRouterModel,
} from './openrouter.ts';
export {
  shareNote,
  describeInstructionsChange,
  renderInstructions,
  type InstructionsInput,
} from './instructions.ts';
