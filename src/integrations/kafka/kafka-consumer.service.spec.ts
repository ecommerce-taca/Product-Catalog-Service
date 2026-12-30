import { EachMessagePayload } from 'kafkajs';
import { KafkaConsumerService, CONSUMED_TOPICS } from './kafka-consumer.service';
import { KafkaEventDispatcher } from './kafka-event-dispatcher.service';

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

  it('consumes shop events from shop.events.v1 (Auth User contract)', () => {
    expect(CONSUMED_TOPICS).toContain('shop.events.v1');
  });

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

  it('dispatches Inventory snapshots with metadata in Kafka headers', async () => {
    const payload = {
      sku_id: '01900000-0000-7000-8000-000000000001',
      product_id: '01900000-0000-7000-8000-000000000002',
      available_qty: 12,
      source_version: 3,
      as_of: '2026-12-30T08:00:00Z',
    };
    const input = message(JSON.stringify(payload));
    input.topic = 'inventory.events.v1';
    input.message.headers = {
      event_id: Buffer.from('event-1'),
      event_type: Buffer.from('inventory.stock_snapshot.updated'),
    };
    await service.handleMessage(input);
    expect(dispatch).toHaveBeenCalledWith({
      event_id: 'event-1',
      event_type: 'inventory.stock_snapshot.updated',
      aggregate_type: 'INVENTORY_ITEM',
      aggregate_id: payload.sku_id,
      occurred_at: payload.as_of,
      payload,
    });
  });

  it('preserves an inventory envelope even when headers are present', async () => {
    const envelope = {
      event_id: 'event-2',
      event_type: 'inventory.stock_snapshot.updated',
      occurred_at: '2026-12-30T08:00:00Z',
      aggregate_type: 'INVENTORY_ITEM',
      aggregate_id: 'sku-1',
      payload: { sku_id: 'sku-1' },
    };
    const input = message(JSON.stringify(envelope));
    input.topic = 'inventory.events.v1';
    input.message.headers = {
      event_id: Buffer.from('event-2'),
      event_type: Buffer.from(envelope.event_type),
    };
    await service.handleMessage(input);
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
});
