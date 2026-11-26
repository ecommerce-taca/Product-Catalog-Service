import { Test, TestingModule } from '@nestjs/testing';
import { Reflector } from '@nestjs/core';
import { ExecutionContext, ForbiddenException, UnauthorizedException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { ShopReconciliationController } from '../../src/projections/reconciliation/shop-reconciliation.controller';
import { ShopReconciliationService } from '../../src/projections/reconciliation/shop-reconciliation.service';
import {
  BatchReconciliationResult,
  ShopReconciliationResult,
} from '../../src/projections/reconciliation/dto/reconciliation.dto';
import { ROLES_KEY } from '../../src/common/decorators/roles.decorator';
import { ActorContextGuard } from '../../src/common/guards/actor-context.guard';

describe('ShopReconciliationController', () => {
  let controller: ShopReconciliationController;
  let service: jest.Mocked<ShopReconciliationService>;
  let reflector: Reflector;

  beforeEach(async () => {
    service = {
      reconcileShop: jest.fn(),
      reconcileBatch: jest.fn(),
      reconcilePendingSnapshots: jest.fn(),
    } as any;

    const module: TestingModule = await Test.createTestingModule({
      controllers: [ShopReconciliationController],
      providers: [
        {
          provide: ShopReconciliationService,
          useValue: service,
        },
      ],
    }).compile();

    controller = module.get<ShopReconciliationController>(ShopReconciliationController);
    reflector = module.get<Reflector>(Reflector);
  });

  describe('Delegation to Service', () => {
    it('should delegate single shop reconciliation to service', async () => {
      const mockResult: ShopReconciliationResult = {
        shopId: 'shop-1',
        outcome: 'UPDATED',
        details: 'Updated from User Service',
      };
      service.reconcileShop.mockResolvedValueOnce(mockResult);

      const res = await controller.reconcileSingleShop('shop-1');

      expect(service.reconcileShop).toHaveBeenCalledWith('shop-1');
      expect(res).toEqual(mockResult);
    });

    it('should delegate batch reconciliation to service', async () => {
      const mockBatchResult: BatchReconciliationResult = {
        source: 'EXPLICIT_LIST',
        totalRequested: 2,
        processed: 2,
        updated: 1,
        unchanged: 1,
        notFound: 0,
        insufficientAuthoritativeData: 0,
        failed: 0,
        results: [],
      };
      service.reconcileBatch.mockResolvedValueOnce(mockBatchResult);

      const res = await controller.reconcileBatch({ shop_ids: ['shop-1', 'shop-2'] });

      expect(service.reconcileBatch).toHaveBeenCalledWith(['shop-1', 'shop-2']);
      expect(res).toEqual(mockBatchResult);
    });

    it('should delegate pending reconciliation to service with optional limit', async () => {
      const mockBatchResult: BatchReconciliationResult = {
        source: 'PENDING_SNAPSHOTS',
        totalRequested: 1,
        processed: 1,
        updated: 1,
        unchanged: 0,
        notFound: 0,
        insufficientAuthoritativeData: 0,
        failed: 0,
        results: [],
      };
      service.reconcilePendingSnapshots.mockResolvedValueOnce(mockBatchResult);

      const res = await controller.reconcilePending({ limit: 25 });

      expect(service.reconcilePendingSnapshots).toHaveBeenCalledWith({ limit: 25 });
      expect(res).toEqual(mockBatchResult);
    });
  });

  describe('P1 — Admin Security & Zero-Trust Verification', () => {
    const PROXY_SECRET = 'test-proxy-secret-abc';
    let guard: ActorContextGuard;
    let configService: ConfigService;

    beforeEach(() => {
      configService = {
        get: jest.fn((key: string) => {
          if (key === 'ACTOR_CONTEXT_PROXY_SECRET') return PROXY_SECRET;
          return undefined;
        }),
      } as any;
      guard = new ActorContextGuard(reflector, configService);
    });

    const createMockContext = (headers: Record<string, string>): ExecutionContext =>
      ({
        getHandler: () => controller.reconcileSingleShop,
        getClass: () => ShopReconciliationController,
        switchToHttp: () => ({
          getRequest: () => ({
            headers,
          }),
        }),
      }) as any;

    it('should declare @Roles("CATALOG_ADMIN", "SUPER_ADMIN") on controller class', () => {
      const roles = reflector.get<string[]>(ROLES_KEY, ShopReconciliationController);
      expect(roles).toEqual(['CATALOG_ADMIN', 'SUPER_ADMIN']);
    });

    it('should reject direct untrusted requests without proxy secret (401 UNAUTHORIZED)', () => {
      const context = createMockContext({
        'x-user-id': 'admin-1',
        'x-user-roles': 'SUPER_ADMIN',
      });

      expect(() => guard.canActivate(context)).toThrow(UnauthorizedException);
    });

    it('should reject unauthenticated requests even with proxy secret (401 UNAUTHORIZED)', () => {
      const context = createMockContext({
        'x-taca-local-proxy-secret': PROXY_SECRET,
      });

      expect(() => guard.canActivate(context)).toThrow(UnauthorizedException);
    });

    it('should reject BUYER role with 403 PRODUCT_FORBIDDEN', () => {
      const context = createMockContext({
        'x-taca-local-proxy-secret': PROXY_SECRET,
        'x-user-id': 'buyer-1',
        'x-user-roles': 'BUYER',
      });

      expect(() => guard.canActivate(context)).toThrow(ForbiddenException);
    });

    it('should reject SELLER role with 403 PRODUCT_FORBIDDEN', () => {
      const context = createMockContext({
        'x-taca-local-proxy-secret': PROXY_SECRET,
        'x-user-id': 'seller-1',
        'x-user-roles': 'SELLER',
      });

      expect(() => guard.canActivate(context)).toThrow(ForbiddenException);
    });

    it('should allow CATALOG_ADMIN with trusted proxy secret', () => {
      const context = createMockContext({
        'x-taca-local-proxy-secret': PROXY_SECRET,
        'x-user-id': 'admin-user-1',
        'x-user-roles': 'CATALOG_ADMIN',
      });

      expect(guard.canActivate(context)).toBe(true);
    });

    it('should allow SUPER_ADMIN with trusted proxy secret', () => {
      const context = createMockContext({
        'x-taca-local-proxy-secret': PROXY_SECRET,
        'x-user-id': 'super-admin-user',
        'x-user-roles': 'SUPER_ADMIN',
      });

      expect(guard.canActivate(context)).toBe(true);
    });
  });
});
