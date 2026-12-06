import { BadRequestException, Body, Controller, Get, HttpCode, Inject, Param, Patch, Post, Query, Req } from '@nestjs/common';
import type { ConversationRecord, MessageRecord } from '@azidtalk/shared-types';
import type { AuthenticatedRequest } from '../auth/auth.guard.js';
import { type InboxActor, MessagingService } from './messaging.service.js';
import { listConversationsQuerySchema, patchConversationSchema, sendMessageSchema } from './messaging.schemas.js';

/**
 * Sprint 10 inbox (agents and supervisors). Every route needs a bearer token (the global guard). Visibility follows
 * assignment: supervisors see the whole tenant; agents see unassigned conversations and their own.
 */
@Controller('inbox')
export class InboxController {
  constructor(@Inject(MessagingService) private readonly messaging: MessagingService) {}

  @Get('conversations')
  listConversations(@Req() req: AuthenticatedRequest, @Query() query: Record<string, unknown>): Promise<ConversationRecord[]> {
    const parsed = listConversationsQuerySchema.safeParse(query);
    if (!parsed.success) throw new BadRequestException({ error: 'bad_request' });
    return this.messaging.listConversations(actorOf(req), { status: parsed.data.status });
  }

  @Get('conversations/:id/messages')
  listMessages(@Req() req: AuthenticatedRequest, @Param('id') id: string): Promise<MessageRecord[]> {
    return this.messaging.listMessages(actorOf(req), id);
  }

  /** Queued: returns 202 with the message as QUEUED. The provider result arrives on the row afterwards. */
  @Post('conversations/:id/messages')
  @HttpCode(202)
  sendMessage(@Req() req: AuthenticatedRequest, @Param('id') id: string, @Body() body: unknown): Promise<MessageRecord> {
    const parsed = sendMessageSchema.safeParse(body);
    if (!parsed.success) throw new BadRequestException({ error: 'bad_request' });
    return this.messaging.sendMessage(actorOf(req), id, parsed.data);
  }

  @Patch('conversations/:id')
  updateConversation(@Req() req: AuthenticatedRequest, @Param('id') id: string, @Body() body: unknown): Promise<ConversationRecord> {
    const parsed = patchConversationSchema.safeParse(body);
    if (!parsed.success) throw new BadRequestException({ error: 'bad_request' });
    return this.messaging.updateConversation(actorOf(req), id, parsed.data);
  }
}

function actorOf(req: AuthenticatedRequest): InboxActor {
  const user = req.user!;
  return { sub: user.sub, tenantId: user.tenantId, role: user.role };
}
