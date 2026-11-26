import { Injectable, Logger, OnApplicationBootstrap, OnModuleDestroy } from '@nestjs/common';
import { Admin, Consumer, EachMessagePayload, Kafka, logLevel } from 'kafkajs';
import { KafkaEventDispatcher } from './kafka-event-dispatcher.service';
import { KafkaEventEnvelope } from './kafka-event.interface';
import { TOPIC_INVENTORY_EVENTS, TOPIC_RATING_EVENTS, TOPIC_SHOP_EVENTS } from './kafka.constants';

/** Required topics: Thiếu required topic sau maxAttempts sẽ fail-fast, không khởi động consumer */
export const REQUIRED_CONSUMED_TOPICS = [TOPIC_SHOP_EVENTS];

/** Optional topics: Có thể bỏ qua sau bounded retry kèm warning nếu broker chưa có */
export const OPTIONAL_CONSUMED_TOPICS = [TOPIC_INVENTORY_EVENTS, TOPIC_RATING_EVENTS];

/** Topic mà Product Catalog consume để dựng projection (shop snapshot, stock, rating summary). */
export const CONSUMED_TOPICS = [...REQUIRED_CONSUMED_TOPICS, ...OPTIONAL_CONSUMED_TOPICS];

/**
 * Đọc event từ Kafka và chuyển cho KafkaEventDispatcher (các projection consumer đã đăng ký handler theo event_type).
 * Retry/DLT do dispatcher đảm nhiệm; message không parse được bị bỏ qua có log để không chặn partition.
 */
@Injectable()
export class KafkaConsumerService implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger(KafkaConsumerService.name);
  private consumer?: Consumer;
  private isDestroyed = false;

  constructor(private readonly dispatcher: KafkaEventDispatcher) {}

  async onApplicationBootstrap(): Promise<void> {
    const brokers = (process.env.KAFKA_BROKERS || '')
      .split(',')
      .map((b) => b.trim())
      .filter(Boolean);
    if (
      !brokers.length ||
      process.env.KAFKA_CONSUMER_ENABLED === 'false' ||
      process.env.NODE_ENV === 'test'
    ) {
      this.logger.log(
        'Kafka consumer disabled (no KAFKA_BROKERS, KAFKA_CONSUMER_ENABLED=false or test env)',
      );
      return;
    }

    const kafka = new Kafka({
      clientId: process.env.KAFKA_CLIENT_ID || 'product-catalog-service',
      brokers,
      logLevel: logLevel.WARN,
    });

    await this.startConsumerWithRetry(kafka);
  }

  async startConsumerWithRetry(
    kafka: Kafka,
    maxAttempts = 5,
    initialBackoffMs = 1000,
  ): Promise<void> {
    let topicsToSubscribe: string[] = [];

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      if (this.isDestroyed) {
        return;
      }

      let admin: Admin | undefined;
      let existingList: string[] | undefined;

      try {
        admin = kafka.admin();
        await admin.connect();
        existingList = await admin.listTopics();
      } catch (error: unknown) {
        const msg = error instanceof Error ? error.message : String(error);
        if (attempt < maxAttempts) {
          const backoff = initialBackoffMs * attempt;
          this.logger.warn(
            `Kafka broker not ready (attempt ${attempt}/${maxAttempts}): ${msg}. Retrying in ${backoff}ms...`,
          );
          if (this.isDestroyed) {
            return;
          }
          await this.sleep(backoff);
          if (this.isDestroyed) {
            return;
          }
          continue;
        } else {
          const failMsg = `Kafka consumer failed to start after ${maxAttempts} attempts: ${msg}`;
          this.logger.error(failMsg);
          throw new Error(failMsg);
        }
      } finally {
        if (admin) {
          try {
            await admin.disconnect();
          } catch (cleanupError: unknown) {
            const cleanupMsg =
              cleanupError instanceof Error ? cleanupError.message : String(cleanupError);
            this.logger.warn(`Failed to disconnect Kafka admin: ${cleanupMsg}`);
          }
        }
      }

      if (!existingList) {
        continue;
      }

      const existing = new Set(existingList);
      const missingRequired = REQUIRED_CONSUMED_TOPICS.filter((t) => !existing.has(t));
      const missingOptional = OPTIONAL_CONSUMED_TOPICS.filter((t) => !existing.has(t));

      // 1. Nếu thiếu required topic, tiếp tục retry theo bounded backoff; hết retry thì fail-fast
      if (missingRequired.length > 0) {
        if (attempt < maxAttempts) {
          const backoff = initialBackoffMs * attempt;
          this.logger.warn(
            `Kafka topics not found (attempt ${attempt}/${maxAttempts}): ${missingRequired.join(', ')}. Retrying in ${backoff}ms...`,
          );
          if (this.isDestroyed) {
            return;
          }
          await this.sleep(backoff);
          if (this.isDestroyed) {
            return;
          }
          continue;
        }

        const failMsg = `Kafka required topics not found after ${maxAttempts} attempts: ${missingRequired.join(', ')}`;
        this.logger.error(failMsg);
        throw new Error(failMsg);
      }

      // 2. Nếu thiếu optional topic và còn lần thử, tiếp tục retry để chờ topic được tạo
      if (missingOptional.length > 0) {
        if (attempt < maxAttempts) {
          const backoff = initialBackoffMs * attempt;
          this.logger.warn(
            `Kafka topics not found (attempt ${attempt}/${maxAttempts}): ${missingOptional.join(', ')}. Retrying in ${backoff}ms...`,
          );
          if (this.isDestroyed) {
            return;
          }
          await this.sleep(backoff);
          if (this.isDestroyed) {
            return;
          }
          continue;
        }

        // Hết số lần thử nhưng chỉ thiếu optional topic: bỏ qua có warning rõ ràng
        this.logger.warn(
          `Kafka optional topics not found after ${maxAttempts} attempts, skipped: ${missingOptional.join(', ')}`,
        );
      }

      topicsToSubscribe = CONSUMED_TOPICS.filter((t) => existing.has(t));
      break;
    }

    if (this.isDestroyed || !topicsToSubscribe.length) {
      return;
    }

    try {
      this.consumer = kafka.consumer({
        groupId: process.env.KAFKA_GROUP_ID || 'product-catalog-service',
      });
      await this.consumer.connect();
      // Group mới đọc từ đầu để dựng lại projection; group đã có offset tiếp tục từ offset đã commit
      await this.consumer.subscribe({ topics: topicsToSubscribe, fromBeginning: true });
      await this.consumer.run({ eachMessage: (payload) => this.handleMessage(payload) });
      this.logger.log(`Kafka consumer started: ${topicsToSubscribe.join(', ')}`);
    } catch (error: unknown) {
      const msg = error instanceof Error ? error.message : String(error);
      this.logger.error(`Kafka consumer failed to start: ${msg}`);
      if (this.consumer) {
        try {
          await this.consumer.disconnect();
        } catch (cleanupError: unknown) {
          const cleanupMsg =
            cleanupError instanceof Error ? cleanupError.message : String(cleanupError);
          this.logger.warn(`Failed to disconnect Kafka consumer during cleanup: ${cleanupMsg}`);
        } finally {
          this.consumer = undefined;
        }
      }
      throw error;
    }
  }

  protected sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  async handleMessage({ topic, partition, message }: EachMessagePayload): Promise<void> {
    const raw = message.value?.toString();
    if (!raw) {
      return;
    }
    let event: KafkaEventEnvelope;
    try {
      event = JSON.parse(raw) as KafkaEventEnvelope;
    } catch {
      this.logger.warn(
        `Skip non-JSON message topic=${topic} partition=${partition} offset=${message.offset}`,
      );
      return;
    }
    if (!event?.event_id || !event?.event_type) {
      this.logger.warn(
        `Skip message without event_id/event_type topic=${topic} offset=${message.offset}`,
      );
      return;
    }
    await this.dispatcher.dispatch(event);
  }

  async onModuleDestroy(): Promise<void> {
    this.isDestroyed = true;
    if (this.consumer) {
      try {
        await this.consumer.disconnect();
      } catch (error: unknown) {
        const msg = error instanceof Error ? error.message : String(error);
        this.logger.warn(`Failed to disconnect Kafka consumer on module destroy: ${msg}`);
      } finally {
        this.consumer = undefined;
      }
    }
  }
}
