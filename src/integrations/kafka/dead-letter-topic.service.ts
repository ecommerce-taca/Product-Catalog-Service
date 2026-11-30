import { Injectable, Logger, OnModuleDestroy } from '@nestjs/common';
import { Kafka, Producer, logLevel } from 'kafkajs';
import { v7 as uuidv7 } from 'uuid';
import { DeadLetterEvent, KafkaEventEnvelope } from './kafka-event.interface';
import { TOPIC_DLQ } from './kafka.constants';

@Injectable()
export class DeadLetterTopicService implements OnModuleDestroy {
  private readonly logger = new Logger(DeadLetterTopicService.name);
  private readonly dlqEvents: DeadLetterEvent[] = [];
  private producer?: Producer;

  private async getProducer(): Promise<Producer | null> {
    if (process.env.NODE_ENV === 'test') {
      return null;
    }
    const brokers = (process.env.KAFKA_BROKERS || '')
      .split(',')
      .map((b) => b.trim())
      .filter(Boolean);
    if (!brokers.length) {
      return null;
    }
    if (!this.producer) {
      const kafka = new Kafka({
        clientId: `${process.env.KAFKA_CLIENT_ID || 'product-catalog-service'}-dlq`,
        brokers,
        logLevel: logLevel.WARN,
      });
      this.producer = kafka.producer();
      await this.producer.connect();
    }
    return this.producer;
  }

  async sendToDlt<T = unknown>(
    event: KafkaEventEnvelope<T>,
    error: Error,
    attempts: number,
  ): Promise<DeadLetterEvent<T>> {
    const dltRecord: DeadLetterEvent<T> = {
      dlt_id: uuidv7(),
      topic: TOPIC_DLQ,
      original_event: event,
      error_message: error.message || 'Unknown processing error',
      error_stack: error.stack,
      attempts,
      failed_at: new Date(),
    };

    this.dlqEvents.push(dltRecord as DeadLetterEvent);

    try {
      const producer = await this.getProducer();
      if (producer) {
        await producer.send({
          topic: TOPIC_DLQ,
          messages: [
            {
              key: event.aggregate_id || event.event_id,
              value: JSON.stringify(dltRecord),
              headers: {
                event_id: event.event_id,
                event_type: event.event_type,
                dlt_id: dltRecord.dlt_id,
              },
            },
          ],
        });
      }
    } catch (produceErr: unknown) {
      const msg = produceErr instanceof Error ? produceErr.message : String(produceErr);
      this.logger.error(`[DLT] Failed to publish to Kafka topic=${TOPIC_DLQ}: ${msg}`);
    }

    this.logger.error(
      `[DLT] Message forwarded to Dead Letter Topic: topic=${TOPIC_DLQ} event_id=${event.event_id} event_type=${event.event_type} attempts=${attempts} error=${error.message}`,
      error.stack,
    );

    return dltRecord;
  }

  getDeadLetterEvents(): DeadLetterEvent[] {
    return [...this.dlqEvents];
  }

  clear(): void {
    this.dlqEvents.length = 0;
  }

  async onModuleDestroy(): Promise<void> {
    await this.producer?.disconnect().catch(() => undefined);
  }
}
