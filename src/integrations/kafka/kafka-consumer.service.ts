import { Injectable, Logger, OnApplicationBootstrap, OnModuleDestroy } from '@nestjs/common';
import { Consumer, EachMessagePayload, Kafka, logLevel } from 'kafkajs';
import { KafkaEventDispatcher } from './kafka-event-dispatcher.service';
import { KafkaEventEnvelope } from './kafka-event.interface';
import {
  EVENT_INVENTORY_STOCK_SNAPSHOT_UPDATED,
  TOPIC_INVENTORY_EVENTS,
  TOPIC_RATING_EVENTS,
  TOPIC_SHOP_EVENTS,
} from './kafka.constants';

/** Topic mà Product Catalog consume để dựng projection (shop snapshot, stock, rating summary). */
export const CONSUMED_TOPICS = [TOPIC_SHOP_EVENTS, TOPIC_INVENTORY_EVENTS, TOPIC_RATING_EVENTS];

export interface KafkaConsumerStatus {
  enabled: boolean;
  connected: boolean;
  subscribedTopics: string[];
  missingTopics: string[];
}

/**
 * Đọc event từ Kafka và chuyển cho KafkaEventDispatcher (các projection consumer đã đăng ký handler theo event_type).
 * Tự động retry với backoff nếu broker chưa sẵn sàng hoặc topic (đặc biệt shop.events.v1) chưa tồn tại lúc khởi động.
 */
@Injectable()
export class KafkaConsumerService implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger(KafkaConsumerService.name);
  private consumer?: Consumer;
  private kafka?: Kafka;
  private enabled = false;
  private connected = false;
  private subscribedTopics: string[] = [];
  private missingTopics: string[] = [];
  private retryTimer?: ReturnType<typeof setTimeout>;
  private destroyed = false;
  private retryAttempt = 0;

  constructor(private readonly dispatcher: KafkaEventDispatcher) {}

  getStatus(): KafkaConsumerStatus {
    return {
      enabled: this.enabled,
      connected: this.connected,
      subscribedTopics: [...this.subscribedTopics],
      missingTopics: [...this.missingTopics],
    };
  }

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
      this.enabled = false;
      this.logger.log(
        'Kafka consumer disabled (no KAFKA_BROKERS, KAFKA_CONSUMER_ENABLED=false or test env)',
      );
      return;
    }

    this.enabled = true;
    this.kafka = new Kafka({
      clientId: process.env.KAFKA_CLIENT_ID || 'product-catalog-service',
      brokers,
      logLevel: logLevel.WARN,
    });

    await this.connectAndSubscribe();
  }

  private async connectAndSubscribe(): Promise<void> {
    if (this.destroyed || !this.kafka) {
      return;
    }

    try {
      const admin = this.kafka.admin();
      await admin.connect();
      const existing = new Set(await admin.listTopics());
      await admin.disconnect();

      const topics = CONSUMED_TOPICS.filter((t) => existing.has(t));
      const missing = CONSUMED_TOPICS.filter((t) => !existing.has(t));
      this.missingTopics = missing;

      if (missing.length) {
        this.logger.warn(
          `Kafka topics not found yet: ${missing.join(', ')} — will retry subscription`,
        );
      }

      const needsResubscribe =
        topics.length > 0 &&
        (topics.length !== this.subscribedTopics.length ||
          topics.some((t) => !this.subscribedTopics.includes(t)));

      if (needsResubscribe) {
        if (this.consumer) {
          await this.consumer.disconnect().catch(() => undefined);
          this.consumer = undefined;
          this.connected = false;
        }
        this.consumer = this.kafka.consumer({
          groupId: process.env.KAFKA_GROUP_ID || 'product-catalog-service',
        });
        await this.consumer.connect();
        await this.consumer.subscribe({ topics, fromBeginning: true });
        await this.consumer.run({ eachMessage: (payload) => this.handleMessage(payload) });
        this.subscribedTopics = topics;
        this.connected = true;
        this.retryAttempt = 0;
        this.logger.log(`Kafka consumer started: ${topics.join(', ')}`);
      }

      if (missing.length > 0) {
        this.scheduleRetry();
      }
    } catch (error: unknown) {
      this.connected = false;
      const msg = error instanceof Error ? error.message : String(error);
      this.logger.error(`Kafka consumer failed to start: ${msg}`);
      this.scheduleRetry();
    }
  }

  private scheduleRetry(): void {
    if (this.destroyed || this.retryTimer) {
      return;
    }
    const baseDelayMs = parseInt(process.env.KAFKA_CONSUMER_RETRY_MS || '5000', 10);
    const delayMs = Math.min(baseDelayMs * Math.pow(2, this.retryAttempt), 30000);
    this.retryAttempt++;
    this.retryTimer = setTimeout(() => {
      this.retryTimer = undefined;
      void this.connectAndSubscribe();
    }, delayMs);
    if (typeof this.retryTimer.unref === 'function') {
      this.retryTimer.unref();
    }
  }

  async handleMessage({ topic, partition, message }: EachMessagePayload): Promise<void> {
    const raw = message.value?.toString();
    if (!raw) {
      return;
    }
    let event: KafkaEventEnvelope;
    try {
      const parsed: unknown = JSON.parse(raw);
      const header = (name: string): string | undefined => {
        const value = message.headers?.[name];
        const first = Array.isArray(value) ? value[0] : value;
        return first?.toString();
      };
      // Inventory publishes the snapshot as the value and event metadata as headers.
      if (
        topic === TOPIC_INVENTORY_EVENTS &&
        header('event_type') === EVENT_INVENTORY_STOCK_SNAPSHOT_UPDATED &&
        header('event_id') &&
        parsed !== null &&
        typeof parsed === 'object' &&
        !Array.isArray(parsed) &&
        !('event_type' in parsed)
      ) {
        const payload = parsed as Record<string, unknown>;
        event = {
          event_id: header('event_id')!,
          event_type: EVENT_INVENTORY_STOCK_SNAPSHOT_UPDATED,
          occurred_at: typeof payload.as_of === 'string' ? payload.as_of : '',
          aggregate_type: 'INVENTORY_ITEM',
          aggregate_id: typeof payload.sku_id === 'string' ? payload.sku_id : '',
          payload,
        };
      } else {
        event = parsed as KafkaEventEnvelope;
      }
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
    this.destroyed = true;
    if (this.retryTimer) {
      clearTimeout(this.retryTimer);
      this.retryTimer = undefined;
    }
    this.connected = false;
    await this.consumer?.disconnect();
  }
}
