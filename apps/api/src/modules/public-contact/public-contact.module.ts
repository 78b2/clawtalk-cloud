import { Module } from '@nestjs/common';
import { PublicContactController } from './public-contact.controller.js';
import { PublicContactService } from './public-contact.service.js';

/** The public quote form (marketing site). Outside tenant scope: it writes one global row per request. */
@Module({
  controllers: [PublicContactController],
  providers: [PublicContactService],
})
export class PublicContactModule {}
