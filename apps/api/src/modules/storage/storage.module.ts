import { Module } from '@nestjs/common';
import { FsRecordingBridgeService } from './fs-recording-bridge.service.js';
import { S3StorageService } from './s3-storage.service.js';

@Module({
  providers: [S3StorageService, FsRecordingBridgeService],
  exports: [S3StorageService, FsRecordingBridgeService],
})
export class StorageModule {}
