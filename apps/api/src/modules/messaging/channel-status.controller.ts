import { Controller, Get } from '@nestjs/common';
import { UserRole } from '@azidtalk/shared-types';
import { Roles } from '../auth/roles.decorator.js';
import { type ChannelStatus, channelStatus } from './channel-status.js';

/** Messaging channel readiness for administrators. Server-side settings only; nothing is entered in the browser. */
@Controller('messaging/channels')
export class ChannelStatusController {
  @Get()
  @Roles(UserRole.ADMIN)
  status(): ChannelStatus {
    return channelStatus(process.env);
  }
}
