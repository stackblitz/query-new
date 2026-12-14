import {
  executeCommentOnPaper,
  executeCreatePaper,
  executeEditPaper,
  executeInsertPaperBlock,
  executeListPapers,
  executeReadPaper,
  paperTools,
} from '../tools/paper';
import { executeSaveChatAsPaper } from '../tools/paper-from-chat';
import { builtinHealth } from './health';
import { ASSISTANT_AUTHOR } from '@/lib/paper/assistant';
import { unknownTool, type Connector, type ToolResult } from './types';

function asResult(value: { error: string } | object): ToolResult {
  return 'error' in value && typeof value.error === 'string' ? { type: 'error', error: value.error } : { type: 'data', data: value };
}

// Papers (src/lib/paper): read, create and propose edits to collaborative
// documents. A paper's own chat gets every tool and acts on its paper by
// default (ctx.paperId); plain chat and Slack get read_paper and edit_paper,
// for a paper the user names, and the web chat save_chat_as_paper, for its own
// session (CHAT_PAPER_TOOLS, surfaces.ts).
export const paperConnector: Connector = {
  type: 'paper',
  tools: paperTools,
  concurrencySafe: ['list_papers', 'read_paper'],
  promptSection: () => undefined,
  async execute(name, input, { userId, actingUserId, orgId, paperId, sessionId, runId, appUrl, connectionId, connections }) {
    // actingUserId: the admin impersonating userId, so the paper tools' audit rows name them.
    const ctx = { userId, actingUserId, orgId, paperId, sessionId, runId, appUrl, connectionId, connections, mode: 'suggest' as const, author: ASSISTANT_AUTHOR };
    switch (name) {
      case 'list_papers':
        return asResult(await executeListPapers(input, ctx));
      case 'read_paper':
        return asResult(await executeReadPaper(input, ctx));
      case 'create_paper':
        return asResult(await executeCreatePaper(input, ctx));
      case 'edit_paper':
        return asResult(await executeEditPaper(input, ctx));
      case 'insert_paper_block':
        return asResult(await executeInsertPaperBlock(input, ctx));
      case 'comment_on_paper':
        return asResult(await executeCommentOnPaper(input, ctx));
      case 'save_chat_as_paper':
        return asResult(await executeSaveChatAsPaper(input, ctx));
      default:
        return unknownTool(name);
    }
  },
  health: builtinHealth,
};
