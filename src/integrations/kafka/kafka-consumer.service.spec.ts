import * as fs from 'fs';
import * as path from 'path';
import { EachMessagePayload, Kafka } from 'kafkajs';
import {
  KafkaConsumerService,
  CONSUMED_TOPICS,
  REQUIRED_CONSUMED_TOPICS,
  OPTIONAL_CONSUMED_TOPICS,
} from './kafka-consumer.service';
import { KafkaEventDispatcher } from './kafka-event-dispatcher.service';
import { TOPIC_INVENTORY_EVENTS, TOPIC_RATING_EVENTS, TOPIC_SHOP_EVENTS } from './kafka.constants';

describe('KafkaConsumerService', () => {
  let dispatch: jest.Mock;
  let service: KafkaConsumerService;

  const message = (value: string | null): EachMessagePayload =>
    ({
      topic: 'shop.events.v1',
      partition: 0,
      message: { value: value === null ? null : Buffer.from(value), offset: '7' },
    }) as unknown as EachMessagePayload;

  beforeEach(() => {
    dispatch = jest.fn().mockResolvedValue({ success: true });
    service = new KafkaConsumerService({ dispatch } as unknown as KafkaEventDispatcher);
  });

  describe('Topic & Contract Specifications', () => {
    it('consumes shop events from shop.events.v1 (Auth User contract)', () => {
      expect(CONSUMED_TOPICS).toContain('shop.events.v1');
    });

    it('retains existing consumed topics alongside shop.events.v1, classifying required vs optional', () => {
      expect(REQUIRED_CONSUMED_TOPICS).toEqual([TOPIC_SHOP_EVENTS]);
      expect(OPTIONAL_CONSUMED_TOPICS).toEqual([TOPIC_INVENTORY_EVENTS, TOPIC_RATING_EVENTS]);
      expect(CONSUMED_TOPICS).toContain(TOPIC_SHOP_EVENTS);
      expect(CONSUMED_TOPICS).toContain(TOPIC_INVENTORY_EVENTS);
      expect(CONSUMED_TOPICS).toContain(TOPIC_RATING_EVENTS);
      expect(CONSUMED_TOPICS.length).toBe(3);
    });

    it('verifies docker-compose.yml contains shop.events.v1 with proper parameters and ordering', () => {
      const composePath = path.resolve(__dirname, '../../../docker-compose.yml');
      const composeContent = fs.readFileSync(composePath, 'utf8');

      // Verify kafka-init creates shop.events.v1
      expect(composeContent).toContain('--topic shop.events.v1');
      expect(composeContent).toContain(
        '--create --if-not-exists --topic shop.events.v1 --partitions 3 --replication-factor 1',
      );

      // Verify app depends on kafka-init completing successfully
      expect(composeContent).toContain('kafka-init:');
      expect(composeContent).toContain('condition: service_completed_successfully');
    });
  });

  describe('Message Processing', () => {
    it('dispatches a valid event envelope', async () => {
      const envelope = {
        event_id: 'e-1',
        event_type: 'shop.kyc.approved',
        occurred_at: '2026-10-19T15:46:00Z',
        aggregate_type: 'SHOP',
        aggregate_id: 'shop-1',
        payload: { shop_id: 'shop-1' },
      };
      await service.handleMessage(message(JSON.stringify(envelope)));
      expect(dispatch).toHaveBeenCalledWith(envelope);
    });

    it('skips non-JSON, empty and incomplete messages without throwing', async () => {
      await service.handleMessage(message('not json'));
      await service.handleMessage(message(null));
      await service.handleMessage(message(JSON.stringify({ event_type: 'shop.created' })));
      expect(dispatch).not.toHaveBeenCalled();
    });

    it('does not start a consumer in test env', async () => {
      process.env.KAFKA_BROKERS = 'localhost:9092';
      await expect(service.onApplicationBootstrap()).resolves.toBeUndefined();
      delete process.env.KAFKA_BROKERS;
    });

    it('propagates bootstrap error when consumer startup fails in non-test env', async () => {
      const originalNodeEnv = process.env.NODE_ENV;
      process.env.NODE_ENV = 'development';
      process.env.KAFKA_BROKERS = 'localhost:9092';

      jest
        .spyOn(service, 'startConsumerWithRetry')
        .mockRejectedValueOnce(new Error('Failed to connect to Kafka broker after 5 attempts'));

      try {
        await expect(service.onApplicationBootstrap()).rejects.toThrow(
          'Failed to connect to Kafka broker after 5 attempts',
        );
      } finally {
        process.env.NODE_ENV = originalNodeEnv;
        delete process.env.KAFKA_BROKERS;
      }
    });
  });

  describe('Consumer Lifecycle & Resilience', () => {
    let mockAdmin: {
      connect: jest.Mock;
      listTopics: jest.Mock;
      disconnect: jest.Mock;
    };
    let mockConsumer: {
      connect: jest.Mock;
      subscribe: jest.Mock;
      run: jest.Mock;
      disconnect: jest.Mock;
    };
    let mockKafka: Kafka;

    beforeEach(() => {
      mockAdmin = {
        connect: jest.fn().mockResolvedValue(undefined),
        listTopics: jest
          .fn()
          .mockResolvedValue([TOPIC_SHOP_EVENTS, TOPIC_INVENTORY_EVENTS, TOPIC_RATING_EVENTS]),
        disconnect: jest.fn().mockResolvedValue(undefined),
      };

      mockConsumer = {
        connect: jest.fn().mockResolvedValue(undefined),
        subscribe: jest.fn().mockResolvedValue(undefined),
        run: jest.fn().mockResolvedValue(undefined),
        disconnect: jest.fn().mockResolvedValue(undefined),
      };

      mockKafka = {
        admin: jest.fn().mockReturnValue(mockAdmin),
        consumer: jest.fn().mockReturnValue(mockConsumer),
      } as unknown as Kafka;
    });

    // Requirement E.9: Trường hợp thành công: tất cả topic đang tồn tại được subscribe đúng
    it('subscribes to all existing topics on clean bootstrap', async () => {
      await service.startConsumerWithRetry(mockKafka, 3, 10);

      expect(mockAdmin.connect).toHaveBeenCalledTimes(1);
      expect(mockAdmin.listTopics).toHaveBeenCalledTimes(1);
      expect(mockAdmin.disconnect).toHaveBeenCalledTimes(1);

      expect(mockConsumer.connect).toHaveBeenCalledTimes(1);
      expect(mockConsumer.subscribe).toHaveBeenCalledWith({
        topics: [TOPIC_SHOP_EVENTS, TOPIC_INVENTORY_EVENTS, TOPIC_RATING_EVENTS],
        fromBeginning: true,
      });
      expect(mockConsumer.run).toHaveBeenCalledTimes(1);
      expect((service as any).consumer).toBeDefined();
    });

    // Recovery on retry
    it('retries topic discovery when topic is missing at first attempt and recovers', async () => {
      // First attempt: shop.events.v1 is missing
      // Second attempt: shop.events.v1 is now created and present
      mockAdmin.listTopics
        .mockResolvedValueOnce([TOPIC_INVENTORY_EVENTS, TOPIC_RATING_EVENTS])
        .mockResolvedValueOnce([TOPIC_SHOP_EVENTS, TOPIC_INVENTORY_EVENTS, TOPIC_RATING_EVENTS]);

      await service.startConsumerWithRetry(mockKafka, 3, 5);

      expect(mockAdmin.listTopics).toHaveBeenCalledTimes(2);
      expect(mockConsumer.subscribe).toHaveBeenCalledWith({
        topics: [TOPIC_SHOP_EVENTS, TOPIC_INVENTORY_EVENTS, TOPIC_RATING_EVENTS],
        fromBeginning: true,
      });
      expect(mockConsumer.run).toHaveBeenCalledTimes(1);
    });

    it('retries connection when broker is temporarily not ready, then succeeds', async () => {
      // First attempt: connection error
      // Second attempt: broker is ready
      mockAdmin.connect
        .mockRejectedValueOnce(new Error('Connection refused: broker not ready'))
        .mockResolvedValueOnce(undefined);

      await service.startConsumerWithRetry(mockKafka, 3, 5);

      expect(mockAdmin.connect).toHaveBeenCalledTimes(2);
      expect(mockConsumer.connect).toHaveBeenCalledTimes(1);
      expect(mockConsumer.subscribe).toHaveBeenCalledWith({
        topics: [TOPIC_SHOP_EVENTS, TOPIC_INVENTORY_EVENTS, TOPIC_RATING_EVENTS],
        fromBeginning: true,
      });
    });

    // Requirement E.1: Thiếu shop.events.v1 sau maxAttempts: không tạo consumer và báo lỗi
    it('fails startup when shop.events.v1 is missing after maxAttempts without creating consumer', async () => {
      mockAdmin.listTopics.mockResolvedValue([TOPIC_INVENTORY_EVENTS, TOPIC_RATING_EVENTS]);

      await expect(service.startConsumerWithRetry(mockKafka, 3, 5)).rejects.toThrow(
        'Kafka required topics not found after 3 attempts: shop.events.v1',
      );

      expect(mockAdmin.listTopics).toHaveBeenCalledTimes(3);
      expect(mockConsumer.connect).not.toHaveBeenCalled();
      expect((service as any).consumer).toBeUndefined();
    });

    // Requirement E.2: Thiếu optional topic sau maxAttempts: consumer vẫn subscribe các topic còn tồn tại
    it('subscribes to existing topics when optional topics are missing after maxAttempts', async () => {
      mockAdmin.listTopics.mockResolvedValue([TOPIC_SHOP_EVENTS]);

      await service.startConsumerWithRetry(mockKafka, 3, 5);

      expect(mockAdmin.listTopics).toHaveBeenCalledTimes(3);
      expect(mockConsumer.connect).toHaveBeenCalledTimes(1);
      expect(mockConsumer.subscribe).toHaveBeenCalledWith({
        topics: [TOPIC_SHOP_EVENTS],
        fromBeginning: true,
      });
      expect(mockConsumer.run).toHaveBeenCalledTimes(1);
      expect((service as any).consumer).toBeDefined();
    });

    // Requirement E.3: Broker không kết nối được: bootstrap báo lỗi
    it('fails startup when broker cannot connect after maxAttempts', async () => {
      mockAdmin.connect.mockRejectedValue(new Error('Connection refused'));

      await expect(service.startConsumerWithRetry(mockKafka, 3, 5)).rejects.toThrow(
        'Kafka consumer failed to start after 3 attempts: Connection refused',
      );
      expect(mockAdmin.connect).toHaveBeenCalledTimes(3);
      expect(mockConsumer.connect).not.toHaveBeenCalled();
      expect((service as any).consumer).toBeUndefined();
    });

    // Requirement E.4: Admin listTopics thất bại: admin vẫn được cleanup
    it('cleans up admin when listTopics fails', async () => {
      mockAdmin.listTopics.mockRejectedValue(new Error('Cluster authorization failed'));

      await expect(service.startConsumerWithRetry(mockKafka, 3, 5)).rejects.toThrow(
        /Kafka consumer failed to start after 3 attempts: Cluster authorization failed/,
      );

      expect(mockAdmin.connect).toHaveBeenCalledTimes(3);
      expect(mockAdmin.disconnect).toHaveBeenCalledTimes(3);
      expect(mockConsumer.connect).not.toHaveBeenCalled();
      expect((service as any).consumer).toBeUndefined();
    });

    // Requirement E.5: Admin connect thất bại: cleanup không che lỗi gốc
    it('preserves original connect error when admin cleanup fails', async () => {
      mockAdmin.connect.mockRejectedValue(new Error('Broker unreachable on port 9092'));
      mockAdmin.disconnect.mockRejectedValue(new Error('Disconnect cleanup failed'));

      await expect(service.startConsumerWithRetry(mockKafka, 2, 5)).rejects.toThrow(
        'Kafka consumer failed to start after 2 attempts: Broker unreachable on port 9092',
      );

      expect(mockAdmin.connect).toHaveBeenCalledTimes(2);
      expect(mockAdmin.disconnect).toHaveBeenCalledTimes(2);
      expect(mockConsumer.connect).not.toHaveBeenCalled();
      expect((service as any).consumer).toBeUndefined();
    });

    // Requirement E.6: Consumer subscribe thất bại: consumer được disconnect
    it('disconnects consumer and clears reference when consumer subscribe fails', async () => {
      mockConsumer.subscribe.mockRejectedValue(
        new Error('Subscription failed: invalid topic authorization'),
      );

      await expect(service.startConsumerWithRetry(mockKafka, 1, 5)).rejects.toThrow(
        'Subscription failed: invalid topic authorization',
      );

      expect(mockConsumer.connect).toHaveBeenCalledTimes(1);
      expect(mockConsumer.subscribe).toHaveBeenCalledTimes(1);
      expect(mockConsumer.disconnect).toHaveBeenCalledTimes(1);
      expect((service as any).consumer).toBeUndefined();
    });

    // Requirement E.7: Consumer run thất bại: cleanup được thực hiện
    it('performs cleanup and clears reference when consumer run fails', async () => {
      mockConsumer.run.mockRejectedValue(new Error('Run crashed on partition assignment'));

      await expect(service.startConsumerWithRetry(mockKafka, 1, 5)).rejects.toThrow(
        'Run crashed on partition assignment',
      );

      expect(mockConsumer.connect).toHaveBeenCalledTimes(1);
      expect(mockConsumer.run).toHaveBeenCalledTimes(1);
      expect(mockConsumer.disconnect).toHaveBeenCalledTimes(1);
      expect((service as any).consumer).toBeUndefined();
    });

    // Requirement E.8 & D: Shutdown trong backoff: không tạo consumer
    it('stops gracefully without starting consumer if destroyed during backoff', async () => {
      mockAdmin.listTopics.mockImplementation(async () => {
        // Destroy service while waiting
        await service.onModuleDestroy();
        return [TOPIC_INVENTORY_EVENTS];
      });

      await service.startConsumerWithRetry(mockKafka, 3, 5);

      expect(mockConsumer.connect).not.toHaveBeenCalled();
      expect((service as any).consumer).toBeUndefined();
    });

    // Requirement D: Shutdown trước khi consumer được tạo
    it('does not start consumer if service was destroyed before startup', async () => {
      await service.onModuleDestroy();
      await service.startConsumerWithRetry(mockKafka, 3, 5);

      expect(mockAdmin.connect).not.toHaveBeenCalled();
      expect(mockConsumer.connect).not.toHaveBeenCalled();
      expect((service as any).consumer).toBeUndefined();
    });

    // Requirement D: Shutdown sau khi consumer đã kết nối
    it('disconnects consumer and clears reference on graceful shutdown (onModuleDestroy)', async () => {
      await service.startConsumerWithRetry(mockKafka, 1, 5);
      expect((service as any).consumer).toBeDefined();

      await service.onModuleDestroy();
      expect(mockConsumer.disconnect).toHaveBeenCalledTimes(1);
      expect((service as any).consumer).toBeUndefined();
    });

    // Requirement D: Handle disconnect error on onModuleDestroy
    it('handles consumer disconnect error gracefully during onModuleDestroy without throwing', async () => {
      await service.startConsumerWithRetry(mockKafka, 1, 5);
      mockConsumer.disconnect.mockRejectedValueOnce(new Error('Broker disconnect timeout'));

      await expect(service.onModuleDestroy()).resolves.toBeUndefined();
      expect((service as any).consumer).toBeUndefined();
    });
  });
});
