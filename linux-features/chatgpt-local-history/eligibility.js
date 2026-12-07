"use strict";
const m=require("./archive-model.js");
// Единая проверка допустимости полного снимка в main.
function assertEligible(payload, selection, {checkStreaming=true}={}) {
  if (!m.record(payload) || payload.conversation_id !== selection.conversationId ||
      payload.is_temporary_chat === true || payload.is_temporary === true ||
      payload.is_ephemeral === true || payload.history_off === true ||
      payload.is_do_not_remember === true ||
      ["tpp", "flora"].includes(payload.conversation_origin) ||
      (payload.context_scopes != null && (!Array.isArray(payload.context_scopes) ||
        payload.context_scopes.some(scope => scope !== "GLOBAL"))) ||
      (payload.owner?.user_id != null && payload.owner.user_id !== selection.userId)) m.fail("INELIGIBLE_CHAT");
  const projectId = typeof payload.gizmo_id === "string" && payload.gizmo_id.startsWith("g-p-") ? payload.gizmo_id : null;
  if (projectId !== selection.projectId) m.fail("PROJECT_MISMATCH");
  if (checkStreaming && payload.is_read_only !== true && ([3, 5, 6, 7].includes(payload.async_status) ||
      Object.values(payload.mapping ?? {}).some(node => node?.message?.status === "in_progress"))) m.fail("STREAMING_OR_UNKNOWN");
}

module.exports={assertEligible};
