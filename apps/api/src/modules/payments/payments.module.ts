import { Module } from '@nestjs/common';
import { DatabaseModule } from '@app/database';
import { receiptStoreProvider } from './blob-store.provider.js';
import { ocrEngineProvider } from './ocr.provider.js';
import { PaymentsController } from './payments.controller.js';
import { PaymentsApiService } from './payments.service.js';

@Module({
  imports: [DatabaseModule],
  controllers: [PaymentsController],
  providers: [PaymentsApiService, receiptStoreProvider, ocrEngineProvider],
  exports: [PaymentsApiService],
})
export class PaymentsModule {}
